const PANEL_ORIGIN = "https://dhosseiny.github.io";
const CALLBACK = PANEL_ORIGIN + "/wirelog/";
const WIRELOG_REPOSITORY_ID = 1481971959;
const MAX_BODY_BYTES = 4096;
const encoder = new TextEncoder();

function reply(status, message, headers = {}) {
  const responseHeaders = {
    "Cache-Control": "no-store",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  };
  if (message === null) return new Response(null, {status, headers: responseHeaders});
  return Response.json(message, {status, headers: responseHeaders});
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function rootKey(env) {
  const text = env.WIRELOG_GATE_KEY;
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(text)) return null;
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=");
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  return bytes.length === 32 && base64url(bytes) === text ? bytes : null;
}

async function readAttempt(request) {
  if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) {
    return {status: 413};
  }
  if (!request.body) return {status: 400};
  const reader = request.body.getReader();
  const body = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      if (length + value.byteLength > body.length) {
        await reader.cancel();
        return {status: 413};
      }
      body.set(value, length);
      length += value.byteLength;
    }
    const data = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(body.subarray(0, length)));
    if (typeof data?.build !== "string" || !/^[0-9a-f]{32}$/.test(data.build)) return {status: 400};
    const login = Object.keys(data).length === 3 && typeof data.code === "string" && /^[\w-]{1,256}$/.test(data.code)
      && typeof data.verifier === "string" && /^[\w-]{43}$/.test(data.verifier);
    const restore = Object.keys(data).length === 2 && typeof data.session === "string" && /^[\w-]{40,3500}$/.test(data.session);
    if (!login && !restore) return {status: 400};
    return {data};
  } catch {
    return {status: 400};
  } finally {
    reader.releaseLock();
  }
}

// Bound both the number of attempts and the number of tracked addresses per isolate.
// The trusted edge supplies CF-Connecting-IP. Missing addresses share a bucket.
function attemptLimiter() {
  let start = 0, total = 0;
  const addresses = new Map();
  return address => {
    const time = Date.now();
    if (time >= start + 60_000) {
      start = time;
      total = 0;
      addresses.clear();
    }
    const count = addresses.get(address) || 0;
    if (count >= 10 || total >= 100) return Math.max(1, Math.ceil((start + 60_000 - time) / 1000));
    addresses.set(address, count + 1);
    total++;
    return 0;
  };
}
const throttle = attemptLimiter();

async function githubError(response, cors) {
  if (response.status === 401) return reply(401, {error: "Your GitHub session expired. Sign in again."}, cors);
  if (response.status === 403 || response.status === 429) {
    const body = await response.json().catch(() => ({}));
    const retryAfter = response.headers.get("Retry-After");
    const exhausted = response.headers.get("X-RateLimit-Remaining") === "0";
    if (response.status === 429 || retryAfter || exhausted || /rate limit/i.test(body?.message || "")) {
      const reset = Number(response.headers.get("X-RateLimit-Reset")) - Math.floor(Date.now() / 1000);
      const seconds = Number(retryAfter) > 0 ? Math.ceil(Number(retryAfter)) : exhausted && reset > 0 ? reset : 60;
      return reply(429, {error: "GitHub's request limit was reached. Try again later."},
        {...cors, "Retry-After": String(seconds)});
    }
    return reply(403, {error: "GitHub denied access to Wirelog."}, cors);
  }
  return reply(503, {error: "GitHub is temporarily unavailable."}, cors);
}

async function repositoryAccess(authorization, cors) {
  // /user/repos lists explicitly granted memberships. The public /repos endpoint is also
  // readable by non-members and cannot verify membership in a public project.
  const url = new URL("https://api.github.com/user/repos");
  url.search = new URLSearchParams({visibility: "public", affiliation: "owner,collaborator,organization_member",
    per_page: "100", sort: "pushed", direction: "desc"});
  const headers = {Authorization: authorization, Accept: "application/vnd.github+json", "Cache-Control": "no-store",
    "User-Agent": "Wirelog-gate", "X-GitHub-Api-Version": "2026-03-10"};
  try {
    const signal = AbortSignal.timeout(25_000);
    for (let page = 1; ; page++) {
      url.searchParams.set("page", String(page));
      const response = await fetch(url.href, {headers, signal, redirect: "manual"});
      if (!response.ok) return await githubError(response, cors);
      const repos = await response.json();
      if (!Array.isArray(repos)) return reply(503, {error: "GitHub returned an unexpected response."}, cors);
      if (repos.some(repo => repo?.id === WIRELOG_REPOSITORY_ID)) return null;
      // Reconstruct the URL ourselves; credentials are never sent to a Link header's target.
      if (!/;\s*rel="next"/.test(response.headers.get("Link") || "")) break;
    }
  } catch {
    return reply(503, {error: "GitHub is temporarily unavailable."}, cors);
  }
  return reply(403, {error: "This account needs collaborator access to Wirelog."}, cors);
}

async function exchange(data, env, cors) {
  let token;
  try {
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(25_000),
      headers: {Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded"},
      body: new URLSearchParams({client_id: env.WIRELOG_GITHUB_CLIENT_ID, client_secret: env.WIRELOG_GITHUB_CLIENT_SECRET,
        code: data.code, code_verifier: data.verifier, redirect_uri: CALLBACK}),
    });
    if (!response.ok) return githubError(response, cors);
    token = await response.json();
  } catch {
    return reply(503, {error: "Could not reach GitHub. Try signing in again."}, cors);
  }
  if (token.error === "incorrect_client_credentials" || token.error === "redirect_uri_mismatch") {
    return reply(503, {error: "GitHub sign-in is unavailable."}, cors);
  }
  if (token.error || typeof token.access_token !== "string" || !token.access_token ||
      token.token_type?.toLowerCase() !== "bearer") return reply(401, {error: "This GitHub sign-in expired. Sign in again."}, cors);
  const lifetime = Math.min(Number(token.expires_in ?? 28800), 28800);
  if (!(lifetime > 0)) return reply(401, {error: "This GitHub sign-in expired."}, cors);
  return {token: token.access_token, expires: Date.now() + lifetime * 1000};
}

async function sessionCipher(key, env) {
  const purpose = "wirelog-oauth-session-v1:" + env.WIRELOG_GITHUB_CLIENT_ID;
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(purpose));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function sealSession(cipher, session) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({name: "AES-GCM", iv}, cipher, encoder.encode(JSON.stringify(session)));
  const bytes = new Uint8Array(iv.length + encrypted.byteLength);
  bytes.set(iv); bytes.set(new Uint8Array(encrypted), iv.length);
  return base64url(bytes);
}
async function openSession(cipher, value) {
  try {
    const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({name: "AES-GCM", iv: bytes.subarray(0, 12)}, cipher, bytes.subarray(12));
    const session = JSON.parse(new TextDecoder().decode(plain));
    if (typeof session.token === "string" && session.expires > Date.now()) return session;
  } catch { /* Invalid and expired sessions both require sign-in. */ }
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/login" && request.method === "GET") {
      if (!env.WIRELOG_GITHUB_CLIENT_ID || !env.WIRELOG_GITHUB_CLIENT_SECRET) return reply(503, {error: "GitHub sign-in is unavailable."});
      const state = url.searchParams.get("state"), challenge = url.searchParams.get("code_challenge");
      if (!/^[\w-]{43}$/.test(state || "") || !/^[\w-]{43}$/.test(challenge || "")) return reply(400, {error: "Start sign-in from Wirelog."});
      const authorize = new URL("https://github.com/login/oauth/authorize");
      authorize.search = new URLSearchParams({client_id: env.WIRELOG_GITHUB_CLIENT_ID, redirect_uri: CALLBACK, state,
        code_challenge: challenge, code_challenge_method: "S256"});
      return reply(302, null, {Location: authorize.href, "Referrer-Policy": "no-referrer"});
    }
    if (url.pathname !== "/unlock") return reply(404, {error: "Not found."});
    if (request.headers.get("Origin") !== PANEL_ORIGIN) return reply(403, {error: "Origin denied."});
    const cors = {"Access-Control-Allow-Origin": PANEL_ORIGIN};
    if (request.method === "OPTIONS") {
      if (request.headers.get("Access-Control-Request-Method") !== "POST") {
        return reply(405, null, {...cors, Allow: "POST, OPTIONS"});
      }
      return reply(204, null, {...cors, "Access-Control-Allow-Methods": "POST",
        "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600"});
    }
    if (request.method !== "POST") {
      return reply(405, {error: "Use POST."}, {...cors, Allow: "POST, OPTIONS"});
    }
    if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reply(415, {error: "Expected JSON."}, cors);
    }
    const retry = throttle(request.headers.get("CF-Connecting-IP") || "unknown");
    if (retry) return reply(429, {error: "Too many attempts. Try again in a minute."},
      {...cors, "Retry-After": String(retry)});
    const attempt = await readAttempt(request);
    if (attempt.status) return reply(attempt.status, {error: "Invalid unlock request."}, cors);
    const secret = rootKey(env);
    if (!secret || !env.WIRELOG_GITHUB_CLIENT_ID || !env.WIRELOG_GITHUB_CLIENT_SECRET) return reply(503, {error: "Sign-in is temporarily unavailable."}, cors);
    const key = await crypto.subtle.importKey("raw", secret, {name: "HMAC", hash: "SHA-256"},
      false, ["sign"]);
    const cipher = await sessionCipher(key, env);
    const session = attempt.data.session ? await openSession(cipher, attempt.data.session) : await exchange(attempt.data, env, cors);
    if (session instanceof Response) return session;
    if (!session) return reply(401, {error: "Your Wirelog session expired. Sign in again."}, cors);
    const denial = await repositoryAccess("Bearer " + session.token, cors);
    if (denial) return denial;
    const derived = await crypto.subtle.sign("HMAC", key, encoder.encode("wirelog-pages-v1:" + attempt.data.build));
    return reply(200, {key: base64url(derived), token: session.token, session: attempt.data.session || await sealSession(cipher, session)}, cors);
  },
};
