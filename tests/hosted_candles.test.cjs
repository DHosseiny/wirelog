const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = file => readFileSync(join(__dirname, "../news_panel/static", file), "utf8");
const config = {repository: "owner/wirelog", sources: [], google: {}, date_range: true, signal_exchanges: ["Upbit"]};
const query = new URLSearchParams({coin: "BTC", at: "2026-03-20T09:05:11", interval: "10s", sourceMode: "single"});
const fastPoll = (fn, delay) => setTimeout(fn, delay === 5000 ? 0 : delay);

async function connected(mock, timer = fastPoll) {
  let token = "ephemeral-test-value";
  const context = {
    window: {wirelogAccess: {credential: () => token, disconnect: () => { token = ""; }}},
    URL, location: {origin: "https://owner.github.io"}, AbortController, AbortSignal, setTimeout: timer, clearTimeout,
    fetch: async (url, options) => {
      if (url === "./wirelog.json") return Response.json(config);
      assert.equal(new URL(url).origin, "https://api.github.com");
      assert.equal(options.headers.Authorization, "Bearer ephemeral-test-value");
      assert.equal(options.redirect, "error");
      if (url.includes("/contents/")) assert.equal(new URL(url).search, "?ref=archive");
      assert.ok(options.signal);
      return mock(new URL(url).pathname, options);
    },
  };
  vm.runInNewContext(script("hosted.js"), context);
  const app = context.window.wirelogHosted;
  await app.initialize();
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
  for (const action of ["caller", "initial 404", "navigation", "disconnect", "timeout"]) {
    let started, polls = 0;
    const polling = new Promise(resolve => { started = resolve; });
    const caller = new AbortController();
    const timer = (fn, delay) => {
      if (delay === 5000) started();
      return setTimeout(fn, action === "timeout" && delay === 600000 ? 10 : delay);
    };
    const app = await connected(path => {
      if (path.endsWith("dispatches")) return Response.json({workflow_run_id: 538});
      assert.ok(path.endsWith("actions/runs/538"));
      polls++;
      return action === "initial 404" ? Response.json({}, {status: 404}) : Response.json({status: "queued"});
    }, timer);
    const result = app.candles(query, caller.signal);
    await Promise.race([polling, result]);
    if (action === "caller" || action === "initial 404") caller.abort();
    if (action === "navigation") app.cancelCandles();
    if (action === "disconnect") app.disconnect();
    await assert.rejects(result, action === "timeout" ? /Timed out/ : {name: "AbortError"});
    assert.equal(polls, 1);
  }
});

test("the signals tab dispatches once and reads the requested rows after initial run status 404s", async () => {
  const rows = [{ticker: "XYZ", exchange: "Upbit"}];
  let dispatches = 0, polls = 0;
  const app = await connected((path, options) => {
    if (path.endsWith("signals.yml/dispatches")) {
      dispatches++;
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), {ref: "main", inputs: {request: '{"count":37,"exchange":"Upbit","action":"Delisting","ticker_count":"multi"}'}});
      return Response.json({workflow_run_id: 902});
    }
    if (path.endsWith("actions/runs/902")) {
      assert.equal(options.method, "GET");
      polls++;
      if (polls <= 2 || polls === 4) return Response.json({message: "Not Found"}, {status: 404});
      return Response.json(polls === 3 ? {status: "queued"} : {status: "completed", conclusion: "success"});
    }
    assert.equal(path, "/repos/owner/wirelog/contents/signals/902.json");
    return Response.json({rows});
  });
  const lookup = app.request("/api/signals?count=37&exchange=Upbit&action=Delisting&ticker_count=multi");
  app.cancelCandles();
  const result = await lookup;
  assert.deepEqual(result.rows, rows);
  assert.equal(result.runId, "902");
  assert.equal(dispatches, 1);
  assert.equal(polls, 5);
});

test("only status 404s receive extra polls, bounded to six consecutive waits", async () => {
  for (const [phase, status] of [["dispatch", 404], ["poll", 404], ["poll", 500]]) {
    let dispatches = 0, polls = 0, waits = 0;
    const app = await connected(path => {
      if (path.endsWith("signals.yml/dispatches")) {
        dispatches++;
        if (phase !== "dispatch") return Response.json({workflow_run_id: 902});
      } else {
        assert.ok(path.endsWith("actions/runs/902"));
        polls++;
      }
      return Response.json({message: "Test failure"}, {status});
    }, (fn, delay) => {
      if (delay === 5000) assert.ok(++waits <= 6, "run visibility retries must stop");
      return fastPoll(fn, delay);
    });
    await assert.rejects(app.request("/api/signals"), new RegExp(`GitHub returned ${status}`));
    assert.equal(dispatches, 1);
    assert.equal(waits, phase === "poll" && status === 404 ? 6 : 0);
    assert.equal(polls, phase === "dispatch" ? 0 : waits + 1);
  }
});

test("signals lookup rejects invalid counts before dispatch and surfaces archived feed errors", async () => {
  const app = await connected((path, options) => {
    if (path.endsWith("signals.yml/dispatches")) {
      assert.deepEqual(JSON.parse(options.body), {ref: "main", inputs: {request: '{"count":20}'}});
      return Response.json({workflow_run_id: 902});
    }
    if (path.endsWith("actions/runs/902")) return Response.json({status: "completed", conclusion: "success"});
    assert.equal(path, "/repos/owner/wirelog/contents/signals/902.json");
    return Response.json({error: "Telegram is unavailable."});
  });
  for (const invalid of ["0", "-2", "1.5", "nan"]) {
    await assert.rejects(app.request(`/api/signals?count=${invalid}`), /positive whole number/);
  }
  await assert.rejects(app.request("/api/signals?exchange=Unknown"), /supported exchange/);
  await assert.rejects(app.request("/api/signals?action=Unknown"), /supported signal type/);
  await assert.rejects(app.request("/api/signals?ticker_count=unknown"), /supported ticker count/);
  await assert.rejects(app.request("/api/signals"), /Telegram is unavailable/);
});

test("the gate opens the candle route directly and disconnect relocks the panel", async () => {
  const handlers = {}, main = {}, nav = {dataset: {nav: "candles"}};
  nav.setAttribute = (name, value) => { nav[name] = value; };
  nav.removeAttribute = name => { delete nav[name]; };
  const dot = {classList: {toggle() {}}, parentElement: {}};
  const location = {hash: "#candles", origin: "https://owner.github.io"};
  let token = "ephemeral-test-value";
  const document = {querySelector: () => main, querySelectorAll: () => [nav],
    addEventListener(type, fn) { handlers[type] = fn; },
    getElementById: () => dot, body: {classList: {toggle() {}}}};
  const window = {wirelogAccess: {credential: () => token, disconnect: () => { token = ""; }},
    scrollTo() {}, addEventListener(type, fn) { handlers[type] = fn; }};
  const context = vm.createContext({document, window, location, URL, URLSearchParams, clearTimeout,
    fetch: async url => { assert.equal(url, "./wirelog.json"); return Response.json(config); }});
  vm.runInContext(script("hosted.js"), context);
  vm.runInContext(script("app.js"), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(location.hash, "#candles");
  assert.match(main.innerHTML, /<iframe[^>]+src="\.\/candles\/"/);
  assert.equal(nav["aria-current"], "page");
  assert.equal(document.title, "Candle viewer · Wirelog");
  location.hash = "#google";
  handlers.hashchange();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(main.innerHTML, /data-action="github-disconnect"/);
  const disconnect = {dataset: {action: "github-disconnect"}};
  await handlers.click({target: {closest: selector => selector === "button" ? disconnect : null}});
  assert.equal(token, "");
  await assert.rejects(window.wirelogHosted.request("/api/jobs"), /Sign in with GitHub/);
});
