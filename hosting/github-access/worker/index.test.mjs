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
const env = {WIRELOG_GATE_KEY: root.toString("base64url")};
const authorization = "Bearer test-only-token";
const valid = {build: "0123456789abcdef0123456789abcdef"};
const repoId = 1481971959;
let ip = 0;

function request(data = valid, options = {}) {
  const headers = {Origin: origin, "Content-Type": "application/json", "CF-Connecting-IP": "test-" + ++ip,
    Authorization: authorization, ...options.headers};
  const method = options.method ?? "POST";
  return new Request("https://gate.example" + (options.path ?? "/unlock"), {method, headers,
    body: method === "POST" ? (options.body ?? JSON.stringify(data)) : null});
}

test("explicit membership, including read-only access on a later page, unlocks only the requested build", async t => {
  const call = t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, "https://api.github.com/user/repos");
    assert.equal(url.searchParams.get("visibility"), "public");
    assert.equal(url.searchParams.get("affiliation"), "owner,collaborator,organization_member");
    assert.equal(url.searchParams.get("per_page"), "100");
    assert.equal(options.headers.Authorization, authorization);
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers["Cache-Control"], "no-store");
    if (url.searchParams.get("page") === "1") {
      return Response.json([{id: 42}], {headers: {Link: '<https://unrelated.example/path>; rel="next"'}});
    }
    assert.equal(url.searchParams.get("page"), "2");
    return Response.json([{id: repoId, permissions: {pull: true, push: false}}]);
  });
  const result = await worker.fetch(request(), env);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(result.headers.get("Access-Control-Allow-Credentials"), null);
  const expected = createHmac("sha256", root).update("wirelog-pages-v1:" + valid.build).digest("base64url");
  assert.deepEqual(await result.json(), {key: expected});
  assert.equal(call.mock.callCount(), 2);
});

test("a signed-in non-collaborator and an unrelated repository with the same name are denied", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json([{id: 12, full_name: "someone/wirelog"}]));
  const res = await worker.fetch(request(), env);
  assert.equal(res.status, 403);
  assert.deepEqual(Object.keys(await res.json()), ["error"]);
});

test("invalid GitHub credentials, throttling and upstream failures fail closed without leaking tokens", async t => {
  for (const [status, message, headers, expected] of [
    [401, "Bad credentials", {}, 401],
    [403, "Resource not accessible", {}, 403],
    [403, "Forbidden", {"X-RateLimit-Remaining": "0"}, 429],
    [403, "Secondary rate limit", {}, 429],
    [429, "Rate limited", {"Retry-After": "38"}, 429],
    [500, "Internal error", {}, 503],
  ]) {
    const call = t.mock.method(globalThis, "fetch", async () => Response.json({message}, {status, headers}));
    const result = await worker.fetch(request(), env);
    assert.equal(result.status, expected);
    if (expected === 429) assert.ok(Number(result.headers.get("Retry-After")) >= 1);
    assert.deepEqual(Object.keys(await result.json()), ["error"]);
    call.mock.restore();
  }
  t.mock.method(globalThis, "fetch", async () => { throw new Error("transport failure"); });
  assert.equal((await worker.fetch(request(), env)).status, 503);
});

test("a redirect from the GitHub API is rejected without following its destination", async t => {
  const call = t.mock.method(globalThis, "fetch", async () => Response.redirect("https://example.com/elsewhere"));
  const result = await worker.fetch(request(), env);
  assert.equal(result.status, 503);
  assert.equal(call.mock.callCount(), 1);
});

test("missing credentials, malformed requests and the previous password flow are rejected locally", async t => {
  const call = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected external request"); });
  for (const [req, status] of [
    [request(valid, {headers: {Authorization: ""}}), 401],
    [request(valid, {headers: {Authorization: "Basic not-a-token"}}), 401],
    [request({...valid, password: "retired test password"}), 400],
    [request({build: "not-a-build"}), 400],
    [request(null, {body: "bad JSON"}), 400],
    [request(null), 400],
    [request(null, {body: "x".repeat(2049)}), 413],
    [request(valid, {headers: {"Content-Type": "text/plain"}}), 415],
    [request(valid, {method: "GET"}), 405],
    [request(valid, {path: "/other"}), 404],
  ]) {
    const result = await worker.fetch(req, env);
    assert.equal(result.status, status);
    assert.deepEqual(Object.keys(await result.json()), ["error"]);
  }
  assert.equal(call.mock.callCount(), 0);
});

test("only the panel origin may make a cross-origin request, including the authorization header", async () => {
  for (const site of ["", "https://dhosseiny.github.io.other.example"]) {
    const denied = await worker.fetch(request(valid, {headers: {Origin: site}}), env);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
  }
  const preflight = await worker.fetch(request(null, {method: "OPTIONS", headers: {
    "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type",
  }}), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Headers"), "Authorization, Content-Type");
});

test("missing and malformed secrets fail closed", async () => {
  for (const config of [{}, {WIRELOG_GATE_KEY: "!".repeat(43)}, {WIRELOG_GATE_KEY: "A".repeat(42) + "B"}]) {
    assert.equal((await worker.fetch(request(valid), config)).status, 503);
  }
});

test("a burst from the same client is throttled before sending its credential to GitHub", async t => {
  const call = t.mock.method(globalThis, "fetch", async () => Response.json({}, {status: 401}));
  const options = {headers: {"CF-Connecting-IP": "throttle-test"}};
  for (let i = 0; i < 10; i++) {
    assert.equal((await worker.fetch(request(valid, options), env)).status, 401);
  }
  assert.equal((await worker.fetch(request(valid, options), env)).status, 429);
  assert.equal(call.mock.callCount(), 10);
});
