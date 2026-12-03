import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {readFile} from "node:fs/promises";
import test, {after} from "node:test";

// Node 20 exposes fetch through a lazy getter. Replace it with a mockable method
// and forbid real network traffic from this test suite.
const originalFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
Object.defineProperty(globalThis, "fetch", {configurable: true, writable: true,
  value: () => { throw new Error("Unmocked network request"); }});
after(() => Object.defineProperty(globalThis, "fetch", originalFetch));

const source = await readFile(new URL("./index.js", import.meta.url));
const worker = (await import("data:text/javascript;base64," + source.toString("base64"))).default;
const origin = "https://dhosseiny.github.io";
const root = Buffer.from(Array.from({length: 32}, (_, i) => i));
const env = {WIRELOG_GATE_KEY: root.toString("base64url"), WIRELOG_GITHUB_CLIENT_ID: "wirelog-client",
  WIRELOG_GITHUB_CLIENT_SECRET: "server-only-test-secret"};
const build = "0123456789abcdef0123456789abcdef";
const login = {build, code: "one-time-code", verifier: "v".repeat(43)};
const repoId = 1481971959;
let ip = 0;

function request(data = login, headers = {}) {
  return new Request("https://gate.example/unlock", {method: "POST",
    headers: {Origin: origin, "Content-Type": "application/json", "CF-Connecting-IP": "case-" + ++ip, ...headers},
    body: JSON.stringify(data)});
}

function upstream(t, list, tokenResult = {token_type: "bearer", access_token: "github-user-test", expires_in: 28800}) {
  return t.mock.method(globalThis, "fetch", async (input, options) => {
    assert.equal(options.redirect, "manual");
    if (input === "https://github.com/login/oauth/access_token") {
      assert.equal(options.method, "POST");
      assert.deepEqual(Object.fromEntries(options.body), {client_id: env.WIRELOG_GITHUB_CLIENT_ID,
        client_secret: env.WIRELOG_GITHUB_CLIENT_SECRET, code: login.code, code_verifier: login.verifier,
        redirect_uri: origin + "/wirelog/"});
      return Response.json(tokenResult);
    }
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, "https://api.github.com/user/repos");
    assert.equal(url.searchParams.get("visibility"), "public");
    assert.equal(url.searchParams.get("affiliation"), "owner,collaborator,organization_member");
    assert.equal(options.headers.Authorization, "Bearer github-user-test");
    return list(url);
  });
}

test("login redirects to GitHub with state, a fixed callback and S256 PKCE", async () => {
  const url = new URL("https://gate.example/login");
  const challenge = "x".repeat(43), state = "s".repeat(43);
  assert.equal((await worker.fetch(new Request(url), env)).status, 400);
  url.search = new URLSearchParams({state, code_challenge: challenge, redirect_uri: "https://unrelated.example"});
  const result = await worker.fetch(new Request(url), env);
  assert.equal(result.status, 302);
  const target = new URL(result.headers.get("Location"));
  assert.equal(target.origin + target.pathname, "https://github.com/login/oauth/authorize");
  assert.deepEqual(Object.fromEntries(target.searchParams), {client_id: env.WIRELOG_GITHUB_CLIENT_ID,
    redirect_uri: origin + "/wirelog/", state, code_challenge: challenge, code_challenge_method: "S256"});
  assert.equal(result.headers.get("Cache-Control"), "no-store");
});

test("exchanges code, checks membership and restores across new builds from an authenticated session", async t => {
  const call = upstream(t, url => url.searchParams.get("page") === "1"
    ? Response.json([{id: 42}], {headers: {Link: '<https://unrelated.example/>; rel="next"'}})
    : Response.json([{id: repoId}]));
  const first = await worker.fetch(request(), env);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(first.headers.get("Cache-Control"), "no-store");
  const data = await first.json();
  assert.equal(data.key, createHmac("sha256", root).update("wirelog-pages-v1:" + build).digest("base64url"));
  assert.equal(data.token, "github-user-test");
  assert.ok(!Buffer.from(data.session, "base64url").includes(Buffer.from(data.token)));
  const otherBuild = "f".repeat(32);
  const resume = await worker.fetch(request({build: otherBuild, session: data.session}), env);
  assert.equal(resume.status, 200);
  const renewed = await resume.json();
  assert.equal(renewed.key, createHmac("sha256", root).update("wirelog-pages-v1:" + otherBuild).digest("base64url"));
  assert.equal(renewed.session, data.session);
  assert.equal(call.mock.callCount(), 5);
  const bytes = Buffer.from(data.session, "base64url");
  bytes[bytes.length - 1] ^= 0x80;
  assert.equal((await worker.fetch(request({build, session: bytes.toString("base64url")}), env)).status, 401);
  const firstTime = Date.now();
  t.mock.method(Date, "now", () => firstTime + 9 * 3600000);
  assert.equal((await worker.fetch(request({build, session: data.session}), env)).status, 401);
  assert.equal(call.mock.callCount(), 5);
});

test("a nonmember and a deleted membership cannot unlock the panel", async t => {
  let repos = [{id: repoId}];
  upstream(t, () => Response.json(repos));
  const {session} = await (await worker.fetch(request(), env)).json();
  repos = [{id: 12, full_name: "someone/wirelog"}];
  for (const attempt of [login, {build, session}]) {
    const result = await worker.fetch(request(attempt), env);
    assert.equal(result.status, 403);
    assert.deepEqual(Object.keys(await result.json()), ["error"]);
  }
});

test("the old personal token, malformed callback and wrong origin cannot sign in", async () => {
  assert.equal((await worker.fetch(request({build}, {Authorization: "Bearer legacy-personal-token"}), env)).status, 400);
  assert.equal((await worker.fetch(request({...login, verifier: "invalid"}), env)).status, 400);
  assert.equal((await worker.fetch(request({...login, session: "a".repeat(80)}), env)).status, 400);
  assert.equal((await worker.fetch(request(login, {Origin: "https://elsewhere.example"}), env)).status, 403);
  const options = new Request("https://gate.example/unlock", {method: "OPTIONS", headers: {
    Origin: origin, "Access-Control-Request-Method": "POST"}});
  assert.equal((await worker.fetch(options, env)).headers.get("Access-Control-Allow-Headers"), "Content-Type");
});

test("expired authorization codes and missing configuration fail closed", async t => {
  for (const key of Object.keys(env)) assert.equal((await worker.fetch(request(), {...env, [key]: ""})).status, 503);
  const call = upstream(t, () => assert.fail("Invalid code must not reach membership lookup"), {error: "bad_verification_code"});
  const res = await worker.fetch(request(), env);
  assert.equal(res.status, 401);
  assert.deepEqual(Object.keys(await res.json()), ["error"]);
  assert.equal(call.mock.callCount(), 1);
});

test("GitHub errors, redirects and request limits never release a session", async t => {
  for (const [status, message, headers, expected] of [[401, "Bad credentials", {}, 401],
    [403, "Denied", {}, 403], [403, "Rate limit", {"X-RateLimit-Remaining": "0"}, 429],
    [429, "Rate limited", {"Retry-After": "30"}, 429], [302, "Redirect", {}, 503], [500, "", {}, 503]]) {
    const call = upstream(t, () => Response.json({message}, {status, headers}));
    const res = await worker.fetch(request(), env);
    assert.equal(res.status, expected);
    assert.deepEqual(Object.keys(await res.json()), ["error"]);
    call.mock.restore();
  }
});

test("a burst from the same client is throttled", async t => {
  const call = upstream(t, () => assert.fail(), {error: "bad_verification_code"});
  for (let i = 0; i < 10; i++) assert.equal((await worker.fetch(request(login, {"CF-Connecting-IP": "burst"}), env)).status, 401);
  assert.equal((await worker.fetch(request(login, {"CF-Connecting-IP": "burst"}), env)).status, 429);
  assert.equal(call.mock.callCount(), 10);
});
