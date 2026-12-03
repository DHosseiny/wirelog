const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = file => readFileSync(join(__dirname, "../news_panel/static", file), "utf8");
const config = {repository: "owner/wirelog", sources: [], google: {}, date_range: true};
const query = new URLSearchParams({coin: "BTC", at: "2026-03-20T09:05:11", interval: "10s", sourceMode: "single"});
const fastPoll = (fn, delay) => setTimeout(fn, delay === 5000 ? 0 : delay);

async function connected(mock, timer = fastPoll) {
  const context = {
    window: {}, AbortController, AbortSignal, setTimeout: timer, clearTimeout,
    fetch: async (url, options) => {
      if (url === "./wirelog.json") return Response.json(config);
      assert.equal(new URL(url).origin, "https://api.github.com");
      assert.equal(options.headers.Authorization, "Bearer ephemeral-test-value");
      assert.equal(options.redirect, "error");
      if (url.endsWith("/actions/workflows/collect.yml")) return Response.json({});
      if (url.includes("/contents/")) assert.equal(new URL(url).search, "?ref=archive");
      assert.ok(options.signal);
      return mock(new URL(url).pathname, options);
    },
  };
  vm.runInNewContext(script("hosted.js"), context);
  const app = context.window.wirelogHosted;
  await app.initialize(); await app.connect("ephemeral-test-value");
  return app;
}

test("the candle iframe dispatches once, waits for its run and reads its result from the archive branch", async () => {
  const paths = [], chart = {coin: "BTC", candles: [], references: []};
  let polls = 0;
  const app = await connected((path, options) => {
    paths.push(path);
    if (path.endsWith("candles.yml/dispatches")) {
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), {ref: "main", inputs: {request: JSON.stringify(Object.fromEntries(query))}});
      return Response.json({workflow_run_id: 538});
    }
    if (path.endsWith("actions/runs/538")) {
      polls++;
      return Response.json(polls === 1 ? {status: "queued"} : {status: "completed", conclusion: "success"});
    }
    assert.equal(path, "/repos/owner/wirelog/contents/candles/538.json");
    assert.equal(options.headers.Accept, "application/vnd.github.raw+json");
    return Response.json(chart);
  });
  assert.deepEqual(await app.candles(query, new AbortController().signal), chart);
  assert.equal(paths.length, 4);
});

test("shows provider errors, unsuccessful conclusions and missing results", async () => {
  for (const [result, conclusion, expected] of [
    [{error: "Unknown ticker"}, "failure", /Unknown ticker/], [null, "cancelled", /cancelled/],
    [null, "success", /without a chart/],
  ]) {
    const app = await connected(path => {
      if (path.endsWith("dispatches")) return Response.json({workflow_run_id: 538});
      if (path.includes("/actions/runs/")) return Response.json({status: "completed", conclusion});
      return Response.json(result, {status: result ? 200 : 404});
    });
    await assert.rejects(app.candles(query), expected);
  }
});

test("caller, navigation, disconnect and queue timeout cancel pending lookups", async () => {
  for (const action of ["caller", "navigation", "disconnect", "timeout"]) {
    let started, polls = 0;
    const polling = new Promise(resolve => { started = resolve; });
    const caller = new AbortController();
    const timer = (fn, delay) => setTimeout(fn, action === "timeout" && delay === 600000 ? 10 : delay);
    const app = await connected(path => {
      if (path.endsWith("dispatches")) return Response.json({workflow_run_id: 538});
      assert.ok(path.endsWith("actions/runs/538"));
      polls++; started(); return Response.json({status: "queued"});
    }, timer);
    const result = app.candles(query, caller.signal);
    await polling;
    if (action === "caller") caller.abort();
    if (action === "navigation") app.cancelCandles();
    if (action === "disconnect") app.disconnect();
    await assert.rejects(result, action === "timeout" ? /Timed out/ : {name: "AbortError"});
    assert.equal(polls, 1);
  }
});

test("opens GitHub access for a disconnected candle route and returns to a same-origin frame", async () => {
  const handlers = {}, main = {}, field = {value: "test"}, button = {}, nav = {dataset: {nav: "candles"}};
  nav.setAttribute = (name, value) => { nav[name] = value; };
  nav.removeAttribute = name => { delete nav[name]; };
  const dot = {classList: {toggle() {}}, parentElement: {}};
  const location = {hash: "#candles", replace(hash) { this.hash = hash; }};
  let connected = false, navigations = 0;
  const adapter = {initialize: async () => config, connected: () => connected,
    connect: async () => { connected = true; }, cancelCandles() { navigations++; }};
  const document = {querySelector: () => main, querySelectorAll: () => [nav],
    addEventListener(type, fn) { handlers[type] = fn; },
    getElementById: id => id === "github-token" ? field : dot, body: {classList: {toggle() {}}}};
  vm.runInNewContext(script("app.js"), {document, location, URL, URLSearchParams, clearTimeout,
    window: {wirelogHosted: adapter, scrollTo() {}, addEventListener(type, fn) { handlers[type] = fn; }}});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(location.hash, "#google?next=candles");
  handlers.hashchange();
  await handlers.submit({preventDefault() {}, target: {id: "github-access", querySelector: () => button}});
  assert.equal(location.hash, "candles"); // The browser prepends "#" when assigning location.hash.
  location.hash = "#candles"; handlers.hashchange();
  assert.match(main.innerHTML, /<iframe[^>]+src="\.\/candles\/"/);
  assert.equal(nav["aria-current"], "page");
  assert.equal(document.title, "Candle viewer · Wirelog");
  assert.equal(navigations, 3);
});
