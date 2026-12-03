const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {webcrypto} = require("node:crypto");

const source = readFileSync(path.join(__dirname, "../news_panel/locked/wirelog-entry.js"), "utf8");
const home = "https://owner.github.io/wirelog/";
const gate = "https://gate.example";
const build = "ab".repeat(16);

// Model just the gate shell. The browser smoke test also exercises a real
// service worker, independent tabs, and the embedded candle viewer.
async function tab(fetch, entry = "index.html", parentWindow, search = "") {
  const events = {}, workerEvents = {}, formEvents = {};
  const button = {disabled: true}, field = {value: ""}, error = {hidden: true};
  const form = {
    querySelector: () => button,
    addEventListener(name, fn) { formEvents[name] = fn; },
  };
  const location = new URL(home + (entry === "index.html" ? "#job/123" : "candles/" + search));
  let reloaded = 0, replaced = "";
  location.reload = () => { reloaded++; };
  location.replace = url => { replaced = url; };
  const initial = {replaceWith(el) { document.documentElement = el; }};
  const workerURL = home + "wirelog-worker.js?access=github";
  const document = {
    currentScript: {src: home + "wirelog-entry.js", dataset: {entry, gate, build}},
    documentElement: initial, adoptNode: el => el,
    getElementById: id => ({credential: field, unlock: form, error})[id],
  };
  const window = {location, addEventListener(name, fn) { events[name] = fn; }};
  window.parent = parentWindow || window;
  window.top = window.parent;
  const imported = {querySelectorAll: () => [], documentElement: {}};
  let cleansed = 0;
  const context = {
    URL, document, window, location, fetch, crypto: webcrypto, AbortController,
    DOMParser: class { parseFromString() { return imported; } },
    atob, Uint8Array, TextDecoder, TextEncoder, setTimeout, clearTimeout,
    sessionStorage: {removeItem(name) { assert.equal(name, "wirelog.unlock:/wirelog/"); cleansed++; }},
    navigator: {serviceWorker: {
      controller: {scriptURL: workerURL}, ready: Promise.resolve(), register: async () => {},
      addEventListener(name, fn) { workerEvents[name] = fn; },
    }},
  };
  await vm.runInNewContext(source, context);
  return {
    button, error, window, events, document, initial, imported, form,
    get reloaded() { return reloaded; }, get replaced() { return replaced; },
    get cleansed() { return cleansed; },
    async submit(token) { field.value = token; await formEvents.submit({preventDefault() {}}); assert.equal(field.value, ""); },
    get workerSession() {
      let value;
      workerEvents.message({source: {scriptURL: workerURL}, data: "wirelog-github-session",
        ports: [{postMessage(v) { value = v; }}]});
      return value;
    },
  };
}

test("fresh and rejected sessions show only the GitHub connection form", async () => {
  const seen = [];
  const ui = await tab(async (url, opts) => {
    seen.push(url);
    assert.equal(opts.headers.Authorization, "Bearer test-token");
    assert.deepEqual(JSON.parse(opts.body), {build});
    assert.equal(opts.redirect, "error");
    return new Response(null, {status: 403});
  });
  assert.equal(ui.cleansed, 1);
  assert.equal(ui.window.wirelogAccess, undefined);
  assert.equal(ui.button.disabled, false);
  assert.equal(ui.workerSession, null);
  await ui.submit("test-token");
  assert.deepEqual(seen, [gate + "/unlock"]);
  assert.match(ui.error.textContent, /does not have access/);
  assert.equal(ui.document.documentElement, ui.initial);
  assert.equal(ui.window.wirelogAccess, undefined);
  assert.equal(ui.workerSession, null);
});

test("one verified credential unlocks the hosted adapter and disconnect locks immediately", async () => {
  const secret = webcrypto.getRandomValues(new Uint8Array(32));
  const key = await webcrypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const encrypted = await webcrypto.subtle.encrypt({name: "AES-GCM", iv,
    additionalData: new TextEncoder().encode("index.html")}, key, new TextEncoder().encode("<html></html>"));
  let gateCalls = 0;
  const ui = await tab(async (url, opts) => {
    if (url === gate + "/unlock") {
      gateCalls++;
      return Response.json({key: Buffer.from(secret).toString("base64url")});
    }
    assert.equal(url.href, home + "locked/" + build + "/index.html.bin");
    assert.equal(opts.headers, undefined);
    return new Response(Buffer.concat([iv, Buffer.from(encrypted)]));
  });
  await ui.submit("test-token");
  assert.equal(ui.document.documentElement, ui.imported.documentElement);
  assert.equal(ui.window.wirelogAccess.credential(), "test-token");
  assert.equal(gateCalls, 1);
  assert.deepEqual(Object.keys(ui.workerSession).sort(), ["build", "key"]);
  assert.equal(ui.workerSession.key.extractable, false);
  ui.window.wirelogAccess.disconnect();
  assert.equal(ui.window.wirelogAccess.credential(), "");
  assert.equal(ui.workerSession, null);
  assert.equal(ui.reloaded, 1);
  assert.equal(ui.document.documentElement.hidden, true);
});

test("direct candles returns to the main tab and an unrelated embedding cannot prompt for a token", async () => {
  const neverFetch = () => { throw new Error("An unauthenticated navigation tried to fetch an asset."); };
  const direct = await tab(neverFetch, "candles/index.html");
  assert.equal(direct.replaced, home + "#candles");
  const query = "?coin=DNA&at=2026-11-08T23%3A00%3A17&interval=10s";
  const linked = await tab(neverFetch, "candles/index.html", undefined, query);
  assert.equal(linked.replaced, home + "#candles" + query);
  const unrelated = await tab(neverFetch, "candles/index.html", {location: new URL("https://elsewhere.example/")});
  assert.equal(unrelated.form.hidden, true);
  assert.match(unrelated.error.textContent, /its own tab/);
});

test("back-forward cache restores a fresh connection screen", async () => {
  const ui = await tab(() => { throw new Error("Unexpected request."); });
  ui.events.pagehide({persisted: true});
  assert.equal(ui.document.documentElement.hidden, true);
  assert.equal(ui.workerSession, null);
  ui.events.pageshow({persisted: true});
  assert.equal(ui.reloaded, 1);
});
