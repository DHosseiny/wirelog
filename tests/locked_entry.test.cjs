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
const storageKey = "wirelog.session:/wirelog/:" + gate;

// Model just the gate shell. The browser smoke test also exercises a real
// service worker, independent tabs, and the embedded candle viewer.
async function tab(fetch, {entry = "index.html", parentWindow, storage = new Map(), query = ""} = {}) {
  const events = {}, workerEvents = {}, formEvents = {};
  const button = {disabled: true}, error = {hidden: true}, restoring = {hidden: true};
  const retry = {hidden: true, addEventListener(name, fn) { this[name] = fn; }};
  const form = {
    hidden: true,
    querySelector: () => button,
    addEventListener(name, fn) { formEvents[name] = fn; },
  };
  const location = new URL(home + (entry === "index.html" ? query + "#job/123" : "candles/" + query));
  let reloaded = 0, replaced = "";
  location.assign = url => { replaced = url; };
  location.reload = () => { reloaded++; };
  location.replace = url => { replaced = url; };
  const initial = {replaceWith(el) { document.documentElement = el; }};
  const workerURL = home + "wirelog-worker.js?access=github";
  const document = {
    currentScript: {src: home + "wirelog-entry.js", dataset: {entry, gate, build}},
    documentElement: initial, adoptNode: el => el,
    getElementById: id => ({unlock: form, error, restoring, "retry-connection": retry})[id],
  };
  const window = {location, addEventListener(name, fn) { events[name] = fn; }};
  window.parent = parentWindow || window;
  window.top = window.parent;
  const imported = {querySelectorAll: () => [], documentElement: {}};
  const context = {
    URL, document, window, location, history: {replaceState(_state, _title, url) { location.href = new URL(url, home).href; }}, fetch, crypto: webcrypto, AbortController,
    DOMParser: class { parseFromString() { return imported; } },
    atob, btoa, Uint8Array, TextDecoder, TextEncoder, setTimeout, clearTimeout,
    sessionStorage: {
      getItem: name => storage.get(name) ?? null,
      setItem: (name, value) => storage.set(name, value),
      removeItem: name => storage.delete(name),
    },
    navigator: {serviceWorker: {
      controller: {scriptURL: workerURL}, ready: Promise.resolve(), register: async () => {},
      addEventListener(name, fn) { workerEvents[name] = fn; },
    }},
  };
  await vm.runInNewContext(source, context);
  return {
    button, error, window, events, document, initial, imported, form, retry,
    get reloaded() { return reloaded; }, get replaced() { return replaced; },
    async submit() { await formEvents.submit({preventDefault() {}}); },
    get workerSession() {
      let value;
      workerEvents.message({source: {scriptURL: workerURL}, data: "wirelog-github-session",
        ports: [{postMessage(v) { value = v; }}]});
      return value;
    },
  };
}

test("GitHub sign-in binds the authorization response to a tab and PKCE challenge", async () => {
  const storage = new Map([["wirelog.unlock:/wirelog/", "obsolete"]]);
  const neverFetch = () => assert.fail("Unverified callback attempted a code exchange");
  const ui = await tab(neverFetch, {storage});
  assert.equal(storage.size, 0);
  assert.equal(ui.form.hidden, false);
  await ui.submit();
  const link = new URL(ui.replaced), pending = JSON.parse(storage.get(storageKey + ":oauth"));
  assert.equal(link.origin + link.pathname, gate + "/login");
  assert.equal(link.searchParams.get("state"), pending.state);
  const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(pending.verifier));
  assert.equal(link.searchParams.get("code_challenge"), Buffer.from(digest).toString("base64url"));
  assert.ok(!link.href.includes(pending.verifier));
  const rejected = await tab(neverFetch, {storage, query: "?state=wrong&code=sample"});
  assert.match(rejected.error.textContent, /different tab/);
  assert.equal(rejected.workerSession, null);
  assert.equal(rejected.window.location.search, "");
  assert.equal(storage.size, 0);
});

test("refresh restores the same tab and route with fresh verification, until disconnect", async () => {
  const secret = webcrypto.getRandomValues(new Uint8Array(32));
  const key = await webcrypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const encrypted = await webcrypto.subtle.encrypt({name: "AES-GCM", iv,
    additionalData: new TextEncoder().encode("index.html")}, key, new TextEncoder().encode("<html></html>"));
  let gateCalls = 0;
  const storage = new Map();
  const fetch = async (url, opts) => {
    if (url === gate + "/unlock") {
      gateCalls++;
      assert.equal(opts.headers.Authorization, undefined);
      const body = JSON.parse(opts.body);
      if (gateCalls === 1) {
        assert.equal(body.code, "sample"); assert.match(body.verifier, /^[\w-]{43}$/);
      } else assert.deepEqual(body, {build, session: "sealed-ticket"});
      return Response.json({key: Buffer.from(secret).toString("base64url"), token: "scoped-github-token", session: "sealed-ticket"});
    }
    assert.equal(url.href, home + "locked/" + build + "/index.html.bin");
    assert.equal(opts.headers, undefined);
    return new Response(Buffer.concat([iv, Buffer.from(encrypted)]));
  };
  const login = await tab(fetch, {storage});
  await login.submit();
  const state = new URL(login.replaced).searchParams.get("state");
  const ui = await tab(fetch, {storage, query: "?code=sample&state=" + state});
  assert.equal(ui.window.location.search, "");
  assert.equal(ui.window.location.hash, "#job/123");
  assert.equal(ui.document.documentElement, ui.imported.documentElement);
  assert.equal(ui.window.wirelogAccess.credential(), "scoped-github-token");
  assert.equal(gateCalls, 1);
  assert.deepEqual(Object.keys(ui.workerSession).sort(), ["build", "key"]);
  assert.equal(ui.workerSession.key.extractable, false);
  assert.deepEqual([...storage], [[storageKey, "sealed-ticket"]]);
  ui.events.pagehide({persisted: false});
  assert.equal(ui.window.wirelogAccess.credential(), "");
  assert.equal(ui.workerSession, null);

  const refreshed = await tab(fetch, {storage});
  assert.equal(refreshed.window.wirelogAccess.credential(), "scoped-github-token");
  assert.equal(refreshed.window.location.hash, "#job/123");
  assert.equal(refreshed.document.documentElement, refreshed.imported.documentElement);
  assert.equal((await tab(fetch)).window.wirelogAccess, undefined);
  assert.equal(gateCalls, 2);

  refreshed.window.wirelogAccess.disconnect();
  assert.equal(refreshed.window.wirelogAccess.credential(), "");
  assert.equal(refreshed.workerSession, null);
  assert.equal(refreshed.reloaded, 1);
  assert.equal(refreshed.document.documentElement.hidden, true);
  assert.equal(storage.size, 0);
  assert.equal((await tab(fetch, {storage})).form.hidden, false);
  assert.equal(gateCalls, 2);
});

test("temporary verification errors allow retry with the saved token, and revoked access clears it", async () => {
  for (const denial of [401, 403]) {
    const storage = new Map([[storageKey, "saved-token"]]);
    let attempts = 0;
    const ui = await tab(async (url, opts) => {
      assert.equal(url, gate + "/unlock");
      assert.deepEqual(JSON.parse(opts.body), {build, session: "saved-token"});
      return new Response(null, {status: ++attempts === 1 ? 503 : denial});
    }, {storage});
    assert.equal(ui.retry.hidden, false);
    assert.equal(ui.workerSession, null);
    assert.equal(storage.get(storageKey), "saved-token");
    await ui.retry.click();
    assert.equal(attempts, 2);
    assert.equal(storage.size, 0);
    assert.equal(ui.retry.hidden, true);
    assert.equal(ui.form.hidden, false);
    assert.equal(ui.window.wirelogAccess, undefined);
  }
});

test("direct candles returns to the main tab and an unrelated embedding cannot offer sign-in", async () => {
  const neverFetch = () => { throw new Error("An unauthenticated navigation tried to fetch an asset."); };
  const direct = await tab(neverFetch, {entry: "candles/index.html"});
  assert.equal(direct.replaced, home + "#candles");
  const query = "?coin=DNA&at=2026-11-08T23%3A00%3A17&interval=10s";
  const linked = await tab(neverFetch, {entry: "candles/index.html", query});
  assert.equal(linked.replaced, home + "#candles" + query);
  const unrelated = await tab(neverFetch, {entry: "candles/index.html", parentWindow: {location: new URL("https://elsewhere.example/")}});
  assert.equal(unrelated.form.hidden, true);
  assert.match(unrelated.error.textContent, /its own tab/);
});

test("back-forward cache hides old content and reloads for verification", async () => {
  const ui = await tab(() => { throw new Error("Unexpected request."); });
  ui.events.pagehide({persisted: true});
  assert.equal(ui.document.documentElement.hidden, true);
  assert.equal(ui.workerSession, null);
  ui.events.pageshow({persisted: true});
  assert.equal(ui.reloaded, 1);
});
