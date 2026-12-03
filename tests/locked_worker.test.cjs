const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {webcrypto} = require("node:crypto");
const {MessageChannel} = require("node:worker_threads");

const source = readFileSync(path.join(__dirname, "../news_panel/locked/wirelog-worker.js"), "utf8");
const origin = "https://owner.github.io/wirelog/";

function worker(clients, upstream) {
  const handlers = {};
  const self = {
    registration: {scope: origin}, clients: {get: async id => clients[id]},
    addEventListener(name, callback) { handlers[name] = callback; },
  };
  vm.runInNewContext(source, {
    self, crypto: webcrypto, MessageChannel, URL, Response, TextEncoder, Uint8Array,
    setTimeout, clearTimeout, fetch: upstream,
  });
  return (url, clientId, mode = "cors") => {
    let response;
    handlers.fetch({request: {url, method: "GET", mode}, clientId, respondWith(promise) { response = promise; }});
    return response;
  };
}

test("the worker decrypts only for the document that holds an active session", async () => {
  const build = "ab".repeat(16);
  const key = await webcrypto.subtle.generateKey({name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const asset = "static/app.js";
  const code = "window.privateChart = true;";
  const encrypted = await webcrypto.subtle.encrypt({name: "AES-GCM", iv,
    additionalData: new TextEncoder().encode(asset)}, key, new TextEncoder().encode(code));
  const clients = {open: {url: origin, postMessage(request, ports) {
    assert.equal(request, "wirelog-session");
    ports[0].postMessage({build, key, expires: Date.now() + 10000});
    ports[0].close();
  }}};
  const request = worker(clients, async url => {
    assert.equal(url.href, origin + "locked/" + build + "/" + asset + ".bin");
    return new Response(Buffer.concat([iv, Buffer.from(encrypted)]));
  });
  const open = await request(origin + asset, "open");
  assert.equal(open.status, 200);
  assert.equal(await open.text(), code);
  assert.equal(open.headers.get("content-type"), "text/javascript");
  assert.match(open.headers.get("cache-control"), /no-store/);
  assert.equal((await request(origin + asset, "other")).status, 401);
  assert.equal(request(origin + "candles/", "open", "navigate"), undefined);
  assert.equal(request("https://api.github.com/repos/owner/wirelog", "open"), undefined);
  assert.equal(request("https://owner.github.io/other/candles.js", "open"), undefined);
});
