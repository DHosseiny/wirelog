import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {readFile} from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./index.js", import.meta.url));
const worker = (await import("data:text/javascript;base64," + source.toString("base64"))).default;
const origin = "https://dhosseiny.github.io";
const root = Buffer.from(Array.from({length: 32}, (_, i) => i));
const env = {WIRELOG_PASSWORD: "test only & +", WIRELOG_GATE_KEY: root.toString("base64url")};
const build = "0123456789abcdef0123456789abcdef";
const valid = {password: env.WIRELOG_PASSWORD, build};
let ip = 0;

function request(data, options = {}) {
  const headers = {Origin: origin, "Content-Type": "application/json", "CF-Connecting-IP": "test-" + ++ip,
    ...options.headers};
  const method = options.method ?? "POST";
  return new Request("https://gate.example" + (options.path ?? "/unlock"), {method, headers,
    body: method === "POST" ? (options.body ?? JSON.stringify(data)) : null});
}

test("the password and matching build return only the derived key", async () => {
  const result = await worker.fetch(request(valid), env);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(result.headers.get("Access-Control-Allow-Credentials"), null);
  const expected = createHmac("sha256", root).update("wirelog-pages-v1:" + build).digest("base64url");
  assert.deepEqual(await result.json(), {key: expected});
  const other = await worker.fetch(request({...valid, build: "f".repeat(32)}), env);
  assert.notEqual((await other.json()).key, expected);
});

test("incorrect passwords, malformed requests and oversized bodies produce no key", async () => {
  for (const [req, status] of [
    [request({...valid, password: "wrong"}), 401],
    [request({...valid, build: "not-a-build"}), 400],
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
});

test("only the panel origin may make a cross-origin request", async () => {
  for (const site of ["", "https://dhosseiny.github.io.other.example"]) {
    const denied = await worker.fetch(request(valid, {headers: {Origin: site}}), env);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
  }
  const preflight = await worker.fetch(request(null, {method: "OPTIONS", headers: {
    "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type",
  }}), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Headers"), "Content-Type");
});

test("missing and malformed secrets fail closed", async () => {
  for (const config of [{}, {...env, WIRELOG_PASSWORD: ""}, {...env, WIRELOG_GATE_KEY: "!".repeat(43)},
    {...env, WIRELOG_GATE_KEY: "A".repeat(42) + "B"}]) {
    assert.equal((await worker.fetch(request(valid), config)).status, 503);
  }
});

test("bursts from the same client get throttled before a key can be returned", async () => {
  const options = {headers: {"CF-Connecting-IP": "throttle-test"}};
  for (let i = 0; i < 10; i++) {
    assert.equal((await worker.fetch(request({...valid, password: "wrong"}, options), env)).status, 401);
  }
  const res = await worker.fetch(request(valid, options), env);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("Retry-After")) >= 1);
});
