const PANEL_ORIGIN = "https://dhosseiny.github.io";
const MAX_BODY_BYTES = 2048;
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
  if (typeof env.WIRELOG_PASSWORD !== "string" || !env.WIRELOG_PASSWORD ||
      typeof text !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(text)) return null;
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
    if (typeof data?.password !== "string" || !data.password ||
        typeof data.build !== "string" || !/^[0-9a-f]{32}$/.test(data.build)) return {status: 400};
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

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/unlock") return reply(404, {error: "Not found."});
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
    if (!secret) return reply(503, {error: "Password service unavailable."}, cors);
    const key = await crypto.subtle.importKey("raw", secret, {name: "HMAC", hash: "SHA-256"},
      false, ["sign", "verify"]);
    // Domain separation keeps the password comparison independent of build key derivation.
    const passwordBytes = value => encoder.encode("wirelog-password-v1:" + value);
    const expected = await crypto.subtle.sign("HMAC", key, passwordBytes(env.WIRELOG_PASSWORD));
    const matches = await crypto.subtle.verify("HMAC", key, expected, passwordBytes(attempt.data.password));
    if (!matches) return reply(401, {error: "Incorrect password."}, cors);
    const derived = await crypto.subtle.sign("HMAC", key, encoder.encode("wirelog-pages-v1:" + attempt.data.build));
    return reply(200, {key: base64url(derived)}, cors);
  },
};
