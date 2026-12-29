const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {gzipSync} = require("node:zlib");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../news_panel/static/hosted.js"), "utf8");
const config = {repository: "owner/panel", sources: [{id: "tree"}], signal_exchanges: ["Coinbase", "Upbit"]};
const json = (body, status = 200) => Response.json(body, {status});

function panel(mock, signedIn = true, environment = {}) {
  let token = signedIn ? "test-value" : "";
  const context = {
    window: {wirelogAccess: {credential: () => token, disconnect: () => { token = ""; }}},
    URL, AbortController, AbortSignal, Response, structuredClone, DecompressionStream, TransformStream,
    setTimeout, clearTimeout, location: {origin: "https://owner.github.io"}, ...environment,
    fetch: async (url, options) => {
      assert.equal(token, "test-value", "A locked adapter must not fetch public or authenticated resources");
      if (url === "./wirelog.json") return json(config);
      const parsed = new URL(url);
      if (parsed.origin === "https://raw.githubusercontent.com") {
        assert.ok(parsed.pathname.startsWith("/owner/panel/archive/"));
        assert.equal(options.credentials, "omit");
        assert.equal(options.referrerPolicy, "no-referrer");
        assert.equal(options.redirect, "error");
        assert.equal(options.headers, undefined);
        // Most adapter tests exercise the authenticated API fallback.
        return environment.rawFile?.(parsed.pathname.split("/archive/")[1], options) ?? json({}, 404);
      }
      assert.equal(parsed.origin, "https://api.github.com");
      assert.ok(parsed.pathname.startsWith("/repos/owner/panel/"));
      if (parsed.pathname.includes("/contents/")) assert.equal(parsed.search, "?ref=archive");
      assert.equal(options.redirect, "error");
      if (options.headers.Authorization) assert.equal(options.headers.Authorization, "Bearer test-value");
      else assert.equal(options.method, "GET");
      return mock(url, options);
    },
  };
  vm.runInNewContext(source, context);
  return context.window.wirelogHosted;
}

function pollingBrowser() {
  const saved = new Map(), delays = [];
  let now = Date.now();
  const environment = {
    Date: {now: () => now},
    localStorage: {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: key => saved.delete(key),
    },
    setTimeout(callback, ms) {
      // Advance the clock only for poll intervals. Leave the overall timeout dormant.
      if (ms < 60000) {
        delays.push(ms);
        queueMicrotask(() => { now += ms; callback(); });
      }
    },
    clearTimeout() {},
  };
  return {saved, delays, environment, advance(ms) { now += ms; }};
}

test("the locked adapter rejects both reads and writes before a fetch", async () => {
  const app = panel(() => assert.fail("Gate should have rejected the operation"), false);
  await assert.rejects(app.initialize(), /Sign in with GitHub/);
  await assert.rejects(app.request("/api/jobs"), /Sign in with GitHub/);
  await assert.rejects(app.request("/api/jobs", {target: 10}), /Sign in with GitHub/);
  await assert.rejects(app.request("/api/signals?count=1"), /Sign in with GitHub/);
  await assert.rejects(app.latestSignals(), /Sign in with GitHub/);
  await assert.rejects(app.signalChart("listing-3599"), /Sign in with GitHub/);
});

test("dispatches the Coinbase market filter and reads its separate chart from the archive", async () => {
  const {signal} = new AbortController();
  const spec = {count: 1, exchange: "Coinbase", market: "Roadmap", action: "Listing", ticker_count: "single", schema: "v4"};
  const app = panel((url, options) => {
    if (url.endsWith("signals.yml/dispatches")) {
      assert.deepEqual(JSON.parse(JSON.parse(options.body).inputs.request), spec);
      return json({workflow_run_id: 123});
    }
    if (url.endsWith("actions/runs/123")) return json({status: "completed", conclusion: "success"});
    if (url.includes("contents/signals/123.json")) return json({rows: [{chart_key: "listing-3599"}]});
    assert.ok(url.includes("contents/signal-charts/listing-3599.json"));
    assert.equal(options.signal, signal);
    assert.equal(options.headers.Accept, "application/vnd.github.raw+json");
    return json({venueLabel: "LBank Spot"});
  });
  await app.initialize();
  await assert.rejects(app.request("/api/signals?exchange=Upbit&market=Roadmap"), /supported Coinbase market/);
  await assert.rejects(app.request("/api/signals?exchange=Coinbase&market=Spot"), /supported Coinbase market/);
  const result = await app.request("/api/signals?count=1&exchange=Coinbase&market=Roadmap&action=Listing&ticker_count=single",
    undefined, "v4");
  assert.deepEqual(await app.signalChart(result.rows[0].chart_key, signal), {venueLabel: "LBank Spot"});
  for (const key of ["", "../index", "abc?ref=main", "a".repeat(121), null]) {
    await assert.rejects(app.signalChart(key, signal), /Invalid signal chart key/);
  }
});

test("hosted lookups validate and forward independent Coin Listing cursors", async () => {
  const requests = [];
  const app = panel((url, options) => {
    if (url.endsWith("signals.yml/dispatches")) {
      requests.push(JSON.parse(JSON.parse(options.body).inputs.request));
      return json({workflow_run_id: 123});
    }
    if (url.endsWith("actions/runs/123")) return json({status: "completed", conclusion: "success"});
    return json({rows: []});
  });
  await app.initialize();
  await assert.rejects(app.request("/api/signals?before_coin_listing=0"), /history cursor/);
  await assert.rejects(app.request("/api/signals?after_coin_listing=1.5"), /history cursor/);
  for (const bad of ["0", "1.5", "172800001", "-1", "NaN"]) {
    await assert.rejects(app.request("/api/signals?lbank_through_ms=" + bad), /LBank history duration/);
  }
  await app.request("/api/signals?count=193&lbank_through_ms=86400500");
  assert.deepEqual(requests.shift(), {count: 193, lbank_through_ms: 86400500});
  const retry = "/api/signals?count=950&lbank_through_ms=86400500&cached_count=822&base_run=61&lbank_retry=";
  await assert.rejects(app.request(retry + "all", undefined, "v5"), /Invalid LBank retry/);
  await assert.rejects(app.request("/api/signals?lbank_retry=only", undefined, "v5"), /Invalid LBank retry/);
  for (const mode of ["only", "refresh"]) {
    await app.request(retry + mode, undefined, "v5");
    assert.deepEqual(requests.shift(), {count: 950, lbank_through_ms: 86400500, schema: "v5",
      base_run: "61", cached_count: 822, lbank_retry: mode});
  }
  await app.request("/api/signals?count=3&before_listing=42&before_coin_listing=12380&after_coin_listing=12393");
  assert.deepEqual(requests, [{count: 3, before_listing: 42, before_coin_listing: 12380, after_coin_listing: 12393}]);
});

test("signals poll optional checkpoints, report only advances, and wait for the final table", async () => {
  const {environment, delays} = pollingBrowser();
  const previews = [], checks = [];
  const checkpoints = [404, 503, 0, 1, 1, 0, 2, 3];
  const app = panel(url => {
    if (url.endsWith("/dispatches")) return json({workflow_run_id: 42});
    if (url.endsWith("actions/runs/42")) {
      assert.ok(delays.length < 100);
      return checkpoints.length ? json({status: "in_progress"}) : json({status: "completed", conclusion: "success"});
    }
    if (url.includes("contents/signal-progress/42.json")) {
      checks.push(environment.Date.now());
      const done = checkpoints.shift();
      if (done >= 400) return json({}, done);
      return json({lbank_progress: {done, total: 3}, rows: [done]});
    }
    assert.ok(url.includes("contents/signals/42.json"));
    return json({rows: ["final"]});
  }, true, environment);
  await app.initialize();
  const result = await app.request("/api/signals?count=3", undefined, "v5", data => {
    previews.push([data.lbank_progress.done, data.rows[0]]);
  });
  assert.deepEqual(previews, [[0, 0], [1, 1], [2, 2]]);
  assert.equal(checks.length, 8);
  assert.ok(checks.slice(1).every((time, index) => time - checks[index] >= 45000));
  assert.ok(delays.includes(5000) && delays.includes(15000));
  assert.deepEqual(result.rows, ["final"]);
  assert.equal(result.runId, "42");
});

test("a failed final archive read can be retried without another workflow", async () => {
  const {environment} = pollingBrowser();
  let dispatches = 0, reads = 0;
  const app = panel(url => {
    if (url.endsWith("/dispatches")) return json({workflow_run_id: ++dispatches});
    if (url.endsWith("/actions/runs/1")) return json({status: "completed", conclusion: "success"});
    assert.ok(url.includes("contents/signals/1.json"));
    return ++reads === 1 ? json({}, 503) : json({rows: [1]});
  }, true, environment);
  await app.initialize();
  const path = "/api/signals?count=1&lbank_through_ms=86400500";
  await assert.rejects(app.request(path), /503/);
  assert.deepEqual((await app.request(path)).rows, [1]);
  assert.equal(dispatches, 1);
});

test("reopening an identical active signals request resumes its run, without storing credentials", async () => {
  const {environment, saved} = pollingBrowser();
  const path = "/api/signals?count=193&exchange=Upbit&lbank_through_ms=86400500";
  let dispatches = 0, interrupted = true;
  const mock = url => {
    if (url.endsWith("/dispatches")) return json({workflow_run_id: ++dispatches});
    if (url.endsWith("/actions/runs/1")) {
      if (interrupted) throw new Error("Offline");
      return json({status: "completed", conclusion: "success"});
    }
    assert.ok(url.includes("contents/signals/1.json"));
    return json({rows: [1]});
  };
  const first = panel(mock, true, environment);
  await first.initialize();
  await assert.rejects(first.request(path, undefined, "v5"), /Offline/);
  assert.equal(saved.size, 1);
  const [key, value] = [...saved][0];
  assert.ok(key.includes(config.repository));
  assert.ok(!value.includes("test-value"));
  interrupted = false;
  const reopened = panel(mock, true, environment);
  await reopened.initialize();
  assert.equal((await reopened.request(path, undefined, "v5")).runId, "1");
  assert.equal(dispatches, 1);
  assert.equal(saved.size, 0);
});

test("expired runs and different LBank durations cannot hijack a new lookup", async () => {
  for (const expired of [true, false]) {
    const {environment, advance} = pollingBrowser();
    let dispatches = 0;
    const app = panel(url => {
      if (url.endsWith("/dispatches")) return json({workflow_run_id: ++dispatches});
      if (url.endsWith("/actions/runs/1")) throw new Error("Offline");
      if (url.endsWith("/actions/runs/2")) return json({status: "completed", conclusion: "success"});
      assert.ok(url.includes("contents/signals/2.json"));
      return json({rows: []});
    }, true, environment);
    await app.initialize();
    const path = "/api/signals?count=1&lbank_through_ms=";
    await assert.rejects(app.request(path + "86400500"), /Offline/);
    if (expired) advance(24 * 3600000);
    assert.equal((await app.request(path + (expired ? "86400500" : "1200500"))).runId, "2");
    assert.equal(dispatches, 2);
  }
});

const digest = "a".repeat(64);
const packKeys = ["lb1-listing-10-a", "lb1-listing-11-b"];
const packedResult = {rows: packKeys.map(lbank_chart_key => ({lbank_chart_key})), chart_packs: {[digest]: packKeys}};
const packedCharts = Object.fromEntries(packKeys.map((key, index) => [key, {
  tk: ["A", "B"][index], us: 1796628603000000, mk: {q: 1, tr: {t: [-1, 86400500001], p: [100, index]}},
}]));
function compressed(value) {
  return new Response(gzipSync(JSON.stringify(value)));
}

test("public file reads load the Multi table and skip packs with a single selected ticker", async () => {
  const reads = [];
  const app = panel(url => {
    assert.ok(url.includes("git/trees/"));
    return json({tree: [{type: "blob", path: "5.json"}]});
  }, true, {rawFile(path) {
    reads.push(path);
    if (path === "signals/5.json") return json(packedResult);
    if (path === `signal-packs/${digest}.gz`) return compressed(packedCharts);
    return json(packedCharts[packKeys[0]]);
  }});
  await app.initialize();
  const {rows} = await app.latestSignals();
  app.prepareChartPacks([rows[0], rows[0]]);
  assert.deepEqual(await app.signalChart(packKeys[0]), packedCharts[packKeys[0]]);
  app.prepareChartPacks(rows);
  assert.deepEqual(await Promise.all(packKeys.map(key => app.signalChart(key))), Object.values(packedCharts));
  assert.deepEqual(reads, ["signals/5.json", `signal-charts/${packKeys[0]}.json`, `signal-packs/${digest}.gz`]);
});

test("only inactivity triggers the API fallback during a slow public download", async () => {
  const chunks = new TextEncoder();
  const timers = new Set();
  let stream, apiReads = 0, signal;
  const app = panel(() => {
    apiReads++;
    return json({from: "API"});
  }, true, {
    setTimeout(callback, delay) {
      assert.equal(delay, 15000);
      timers.add(callback);
      return callback;
    },
    clearTimeout(callback) { timers.delete(callback); },
    rawFile(path, options) {
      signal = options.signal;
      return new Response(new ReadableStream({start(controller) { stream = controller; }}));
    },
  });
  await app.initialize();
  const read = app.signalChart("cb1-example");
  const [first] = timers;
  stream.enqueue(chunks.encode('{"from":'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.size, 1);
  assert.ok(!timers.has(first), "receiving price data resets the idle timer");
  stream.enqueue(chunks.encode('"archive"}'));
  stream.close();
  assert.deepEqual(await read, {from: "archive"});
  assert.equal(timers.size, 0);
  assert.equal(apiReads, 0);
  const stalled = app.signalChart("cb1-other");
  await new Promise(resolve => setImmediate(resolve));
  const [expire] = timers;
  expire();
  assert.deepEqual(await stalled, {from: "API"});
  assert.equal(signal.aborted, true);
  assert.equal(apiReads, 1);
  assert.equal(timers.size, 0);
});

test("a saved base ends the archive walk while preserving the order of subsequent patches", async () => {
  const query = {action: "Listing", ticker_count: "multi", count: 950, cached_count: 157};
  const app = panel(url => {
    if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "7.json"}]});
    if (url.includes("signals/7.json")) return json({rows: [7], query: {...query, base_run: "6"}});
    if (url.includes("signals/6.json")) return json({rows: [6], query: {...query, base_run: "5"}});
    assert.fail("Already have the base table");
  });
  await app.initialize();
  const result = await app.latestSignals("5", spec => spec.base_run === "5" ? [4, 5] : null);
  assert.deepEqual(Array.from(result.rows), [4, 5, 6, 7]);
  assert.equal(result.runId, "7");
  assert.equal(result.query.count, 950);
});

function downloadClock() {
  const timers = new Map();
  return {
    environment: {AbortSignal: {
      any: signals => AbortSignal.any(signals),
      timeout(ms) {
        const timer = new AbortController();
        timers.set(ms, timer);
        return timer.signal;
      },
    }},
    expire(ms) {
      assert.ok(timers.has(ms), "A download must have a deadline");
      timers.get(ms).abort(new Error("Download timed out"));
    },
  };
}

async function openPackedTable(mock, environment, result = packedResult) {
  const app = panel((url, options) => {
    if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "5.json"}]});
    if (url.includes("contents/signals/5.json")) return json(result);
    return mock(url, options);
  }, true, environment);
  await app.initialize();
  await app.latestSignals();
  return app;
}

test("aborting the first reader releases it without cancelling a pack shared by current or later readers", async () => {
  const file = Promise.withResolvers();
  const first = new AbortController();
  let downloads = 0, shared;
  const app = await openPackedTable((url, {signal}) => {
    assert.ok(url.includes(`signal-packs/${digest}.gz`));
    downloads++;
    shared = signal;
    return file.promise;
  });
  const cancelled = app.signalChart(packKeys[0], first.signal);
  const second = app.signalChart(packKeys[1]);
  first.abort(new Error("Table closed"));
  await assert.rejects(cancelled, /Table closed/);
  assert.equal(shared.aborted, false);
  const late = app.signalChart(packKeys[0]);
  file.resolve(compressed(packedCharts));
  assert.deepEqual(await Promise.all([late, second]), Object.values(packedCharts));
  assert.equal(downloads, 1);
});

test("the five decoded pack limit never evicts a still-running download", async () => {
  const file = Promise.withResolvers();
  const groups = Array.from({length: 6}, (_, i) => [String(i).repeat(64), ["a-" + i, "b-" + i]]);
  let downloads = 0;
  const docs = Object.fromEntries(groups.flatMap(([, keys]) => keys.map(key => [key, {tk: key, mk: {q: 1}}])));
  const app = await openPackedTable(url => {
    downloads++;
    return url.includes(groups[0][0]) ? file.promise : compressed(docs);
  }, {}, {rows: [], chart_packs: Object.fromEntries(groups)});
  const first = app.signalChart("a-0");
  await Promise.all(groups.slice(1).map(([, keys]) => app.signalChart(keys[0])));
  const last = app.signalChart("b-0");
  file.resolve(compressed(docs));
  assert.deepEqual(await Promise.all([first, last]), [docs["a-0"], docs["b-0"]]);
  assert.equal(downloads, groups.length);
});

test("timed out and interrupted packs fall back once and can be downloaded again", async () => {
  for (const failure of ["stalled", "503", "stream"]) {
    const clock = downloadClock();
    const started = Promise.withResolvers();
    let downloads = 0, individual = 0;
    const app = await openPackedTable(url => {
      if (url.includes(`signal-packs/${digest}.gz`)) {
        if (++downloads > 1) return compressed(packedCharts);
        if (failure === "stalled") {
          started.resolve();
          return new Promise(() => {});
        }
        if (failure === "503") return json({}, 503);
        return new Response(new ReadableStream({start(controller) { controller.error(new Error("Transfer stopped")); }}));
      }
      assert.ok(url.includes(`signal-charts/${packKeys[0]}.json`));
      individual++;
      return json(packedCharts[packKeys[0]]);
    }, clock.environment);
    const read = app.signalChart(packKeys[0]);
    if (failure === "stalled") {
      await started.promise;
      clock.expire(60000);
    }
    assert.deepEqual(await read, packedCharts[packKeys[0]]);
    assert.deepEqual(await app.signalChart(packKeys[1]), packedCharts[packKeys[1]]);
    assert.deepEqual([downloads, individual], [2, 1], failure);
  }
});

test("a rate-limited pack does not multiply the rejected request into individual files", async () => {
  let downloads = 0;
  const app = await openPackedTable(url => {
    assert.ok(url.includes(`signal-packs/${digest}.gz`));
    return ++downloads === 1 ? json({}, 429) : compressed(packedCharts);
  });
  await assert.rejects(app.signalChart(packKeys[0]), {status: 429});
  assert.deepEqual(await app.signalChart(packKeys[1]), packedCharts[packKeys[1]]);
});

test("a blocked index releases cancelled readers, falls back on timeout and retries on a new table", async () => {
  const clock = downloadClock();
  const rows = Array.from({length: 16}, (_, i) => ({chart_key: packKeys[i] ?? "other-" + i}));
  let indices = 0, files = 0;
  const app = panel(url => {
    if (url.includes("signal-packs/index.json")) {
      if (++indices === 1) return new Promise(() => {});
      return json(Object.fromEntries(packKeys.map(key => [key, digest])));
    }
    if (url.includes(`signal-packs/${digest}.gz`)) return compressed(packedCharts);
    files++;
    return json(packedCharts[packKeys[0]]);
  }, true, clock.environment);
  await app.initialize();
  app.prepareChartPacks(rows);
  const controller = new AbortController();
  const cancelled = app.signalChart(packKeys[1], controller.signal);
  const read = app.signalChart(packKeys[0]);
  controller.abort();
  await assert.rejects(cancelled, {name: "AbortError"});
  clock.expire(8000);
  assert.deepEqual(await read, packedCharts[packKeys[0]]);
  app.prepareChartPacks(rows);
  assert.deepEqual(await app.signalChart(packKeys[1]), packedCharts[packKeys[1]]);
  assert.deepEqual([indices, files], [2, 1]);
});

test("opening a saved table bounds the entire tree and base-run response, including stalled JSON", async () => {
  for (const blocked of ["tree", "base"]) {
    const clock = downloadClock(), started = Promise.withResolvers();
    const app = panel((url, {signal}) => {
      if (blocked === "base") {
        if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "5.json"}]});
        if (url.includes("signals/5.json")) return json({rows: [], query: {base_run: "4"}});
        assert.ok(url.includes("signals/4.json"));
      }
      return {ok: true, json() { started.resolve(signal); return new Promise(() => {}); }};
    }, true, clock.environment);
    await app.initialize();
    const opened = app.latestSignals();
    const signal = await started.promise;
    clock.expire(30000);
    await assert.rejects(opened, /Download timed out/);
    assert.equal(signal.aborted, true);
  }
});

test("a stalled checkpoint cannot block the final result, which is independently retryable", async () => {
  const clock = downloadClock(), {environment} = pollingBrowser();
  let dispatches = 0, polls = 0, results = 0;
  function stalled(ms) {
    return {ok: true, json() { clock.expire(ms); return new Promise(() => {}); }};
  }
  const app = panel(url => {
    if (url.endsWith("/dispatches")) return json({workflow_run_id: ++dispatches});
    if (url.endsWith("actions/runs/1")) {
      return ++polls === 1 ? json({status: "in_progress"}) : json({status: "completed", conclusion: "success"});
    }
    if (url.includes("signal-progress/1.json")) return stalled(12000);
    assert.ok(url.includes("signals/1.json"));
    return ++results === 1 ? stalled(30000) : json({rows: ["final"]});
  }, true, {...environment, ...clock.environment});
  await app.initialize();
  const lookup = () => app.request("/api/signals?count=1", undefined, "v5", () => {});
  await assert.rejects(lookup(), /Download timed out/);
  assert.deepEqual((await lookup()).rows, ["final"]);
  assert.deepEqual([dispatches, polls, results], [1, 3, 2]);
});

for (const from of ["checkpoint", "completed run", "reopened archive"]) {
  test(`parallel chart reads share one compressed download from a ${from} and keep independent clocks`, async () => {
    const {environment} = pollingBrowser();
    let running = from === "checkpoint", downloads = 0, individual = 0;
    const app = panel(url => {
      if (url.endsWith("/dispatches")) return json({workflow_run_id: 5});
      if (url.endsWith("/actions/runs/5")) {
        return running ? json({status: "in_progress"}) : json({status: "completed", conclusion: "success"});
      }
      if (url.includes("contents/signal-progress/5.json")) {
        running = false;
        return json({...packedResult, lbank_progress: {done: 2, total: 3}});
      }
      if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "5.json"}]});
      if (url.includes("contents/signals/5.json")) return json(from === "checkpoint" ? {rows: []} : packedResult);
      if (url.includes(`contents/signal-packs/${digest}.gz`)) {
        downloads++;
        return compressed(packedCharts);
      }
      individual++;
      throw new Error("Unexpected request " + url);
    }, true, environment);
    await app.initialize();
    assert.equal(app.chartScope(), config.repository);
    if (from === "reopened archive") await app.latestSignals();
    else await app.request("/api/signals?count=2", undefined, "v5", () => {});
    const [a, b] = await Promise.all(packKeys.map(key => app.signalChart(key, new AbortController().signal)));
    assert.deepEqual(a, packedCharts[packKeys[0]]);
    assert.deepEqual(b, packedCharts[packKeys[1]]);
    a.mk.tr.t[0] = 900;
    assert.equal((await app.signalChart(packKeys[0])).mk.tr.t[0], -1);
    assert.equal(downloads, 1);
    assert.equal(individual, 0);
    app.disconnect();
    await assert.rejects(app.signalChart(packKeys[1]), /Sign in with GitHub/);
  });
}

test("a restored table fetches no pack index for disk hits, cancelled reads or known pack references", async () => {
  const rows = Array.from({length: 16}, (_, i) => ({chart_key: "cb1-" + i}));
  const requests = [];
  const app = await openPackedTable(url => {
    requests.push(new URL(url).pathname.split("/contents/")[1]);
    if (url.includes("signal-packs/index.json")) return json({});
    if (url.includes(`signal-packs/${digest}.gz`)) return compressed(packedCharts);
    return json({mk: {q: 1}});
  });
  app.prepareChartPacks([...rows, ...packedResult.rows]);
  // The renderer skips signalChart entirely for a successful disk read.
  await assert.rejects(app.signalChart(rows[0].chart_key, AbortSignal.abort()), {name: "AbortError"});
  assert.deepEqual(requests, []);
  assert.deepEqual(await app.signalChart(packKeys[0]), packedCharts[packKeys[0]]);
  assert.deepEqual(requests, [`signal-packs/${digest}.gz`]);
  await app.signalChart(rows[0].chart_key);
  assert.deepEqual(requests.slice(1), ["signal-packs/index.json", "signal-charts/cb1-0.json"]);
});

test("reopening a large saved table reads shared packs even when the current run is unchanged", async () => {
  const rows = Array.from({length: 8}, (_, i) => ({
    published_chart_key: "cl1-" + String(i).padStart(24, "0"), lbank_chart_key: "lb1-listing-" + (i + 1),
  }));
  const keys = rows.flatMap(row => [row.published_chart_key, row.lbank_chart_key]);
  const docs = Object.fromEntries(keys.map((key, i) => [key, {tk: String(i), mk: {q: 1}}]));
  for (const available of [true, false]) {
    let lookups = 0, downloads = 0, individual = 0;
    const app = panel(url => {
      if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "5.json"}]});
      if (url.includes("signal-packs/index.json")) {
        lookups++;
        return available ? json(Object.fromEntries(keys.map(key => [key, digest]))) : json({}, 404);
      }
      if (url.includes(`signal-packs/${digest}.gz`)) {
        downloads++;
        return compressed(docs);
      }
      individual++;
      const key = keys.find(k => url.includes(`signal-charts/${k}.json`));
      assert.ok(key);
      return json(docs[key]);
    });
    await app.initialize();
    app.prepareChartPacks(rows);
    app.prepareChartPacks(rows);
    assert.equal(lookups, 0);
    const reads = keys.map(key => app.signalChart(key));
    assert.equal(await app.latestSignals("5"), null);
    assert.deepEqual(await Promise.all(reads), Object.values(docs));
    assert.deepEqual([lookups, downloads, individual], available ? [1, 1, 0] : [1, 0, keys.length]);
  }
});

test("missing, corrupt or incomplete packs fall back to canonical chart files", async () => {
  for (const failure of ["404", "gzip", "missing key", "live", "incomplete", "unsupported"]) {
    let downloads = 0, individual = 0;
    const key = packKeys[0];
    const app = panel(url => {
      if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "5.json"}]});
      if (url.includes("contents/signals/5.json")) return json(packedResult);
      if (url.includes("contents/signal-packs/")) {
        downloads++;
        if (failure === "404") return json({}, 404);
        if (failure === "gzip") return new Response("broken");
        if (failure === "missing key") return compressed({});
        return compressed({[key]: {mk: {q: 1}, incomplete: failure === "incomplete", encours: failure === "live"}});
      }
      const requested = packKeys.find(member => url.includes(`contents/signal-charts/${member}.json`));
      assert.ok(requested);
      individual++;
      return json(packedCharts[requested]);
    }, true, failure === "unsupported" ? {DecompressionStream: undefined} : {});
    await app.initialize();
    await app.latestSignals();
    assert.deepEqual(await app.signalChart(key), packedCharts[key], failure);
    assert.deepEqual(await app.signalChart(packKeys[1]), packedCharts[packKeys[1]], failure);
    assert.equal(downloads, failure === "unsupported" ? 0 : 1);
    assert.equal(individual, 2);
  }
});

test("hosted ticker positions are validated and sent with each lookup", async () => {
  const limits = [];
  const app = panel((url, options) => {
    if (url.endsWith("signals.yml/dispatches")) {
      limits.push(JSON.parse(JSON.parse(options.body).inputs.request).ticker_limit);
      return json({workflow_run_id: 123});
    }
    if (url.endsWith("actions/runs/123")) return json({status: "completed", conclusion: "success"});
    return json({rows: []});
  });
  await app.initialize();
  for (const invalid of ["0", "1.5", "-1", "unknown", "1,2,3"]) {
    await assert.rejects(app.request(`/api/signals?ticker_limit=${invalid}`), /ticker position/);
  }
  for (const limit of ["2", "first_two", "all"]) await app.request(`/api/signals?ticker_limit=${limit}`);
  assert.deepEqual(limits, [2, "first_two", "all"]);
});

test("hosted lookups generate missing charts by default and forward an explicit opt-out", async () => {
  const requests = [];
  const app = panel((url, options) => {
    if (url.endsWith("signals.yml/dispatches")) {
      requests.push(JSON.parse(JSON.parse(options.body).inputs.request));
      return json({workflow_run_id: 123});
    }
    if (url.endsWith("actions/runs/123")) return json({status: "completed", conclusion: "success"});
    return json({rows: []});
  });
  await app.initialize();
  const path = "/api/signals?exchange=Upbit";
  await assert.rejects(app.request(path + "&include_missing_charts=invalid"), /CryptoListing\.ws/);
  await app.request(path);
  await app.request(path + "&include_missing_charts=true");
  await app.request(path + "&include_missing_charts=false");
  const spec = {count: 20, exchange: "Upbit"};
  assert.deepEqual(requests, [spec, spec, {...spec, include_missing_charts: false}]);
});

for (const filter of [{market: "Roadmap"}, {ticker_limit: 2}, {include_missing_charts: false}]) {
  test(`keeps ${Object.keys(filter)[0]} history separate when restoring a cached run`, async () => {
    const app = panel(url => {
      const query = {count: 2, exchange: "Coinbase", schema: "v4"};
      if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "11.json"}]});
      if (url.includes("11.json")) return json({rows: [3], query: {...query, ...filter, base_run: "10"}});
      return json({rows: [4], query});
    });
    await app.initialize();
    assert.equal(await app.latestSignals(), null);
  });
}

test("reads the newest archived signals table by run ID and skips saved failures", async () => {
  const reads = [];
  const app = panel((url, options) => {
    assert.equal(options.method, "GET");
    const path = new URL(url).pathname.split("/panel/")[1];
    if (path === "git/trees/archive:signals") {
      return json({tree: ["9.json", "11.json", "10.json", "README.md"].map(path => ({type: "blob", path}))});
    }
    reads.push(path);
    if (path === "contents/signals/11.json") return json({error: "Feed unavailable"});
    assert.equal(path, "contents/signals/10.json");
    return json({rows: []});
  });
  await app.initialize();
  const saved = await app.latestSignals();
  assert.deepEqual(saved.rows, []);
  assert.equal(saved.runId, "10");
  assert.equal(await app.latestSignals(saved.runId), null);
  assert.deepEqual(reads, ["contents/signals/11.json", "contents/signals/10.json", "contents/signals/11.json"]);
});

test("reopens the full table when the latest hosted run only collected older rows", async () => {
  const app = panel(url => {
    const query = {exchange: "Upbit", schema: "v3"};
    if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "11.json"}]});
    if (url.includes("11.json")) return json({rows: [3], query: {...query, count: 2, base_run: "10"}});
    if (url.includes("10.json")) return json({rows: [4], query: {...query, count: 1, base_run: "9"}});
    return json({rows: [6, 5], query: {...query, count: 2}});
  });
  await app.initialize();
  const saved = await app.latestSignals();
  assert.deepEqual(Array.from(saved.rows), [6, 5, 4, 3]);
  assert.equal(saved.query.count, 5);
});

test("a missing signals archive opens as an empty history", async () => {
  const app = panel(() => json({}, 404));
  await app.initialize();
  assert.equal(await app.latestSignals(), null);
});

test("authenticated dispatch uses the actual run ID and preserves the date-range selection", async () => {
  const spec = {start_date: "2026-11-27", end_date: "2026-11-29", filters: {tree: ["crypto"]}};
  const app = panel((url, options) => {
    if (url.endsWith("/dispatches")) {
      assert.deepEqual(JSON.parse(options.body), {ref: "main", inputs: {request: JSON.stringify(spec)}});
      return json({workflow_run_id: 123});
    }
    if (url.includes("/contents/")) return json({}, 404);
    if (url.endsWith("/actions/runs/123")) return json({id: 123, status: "queued"});
    throw new Error(url);
  });
  await app.initialize();
  assert.equal((await app.request("/api/jobs", spec)).id, "123");
  const queued = await app.request("/api/jobs/123");
  assert.equal(queued.start_date, spec.start_date);
  assert.equal(queued.status, "queued");
  app.disconnect();
  await assert.rejects(app.request("/api/jobs/123"), /Sign in with GitHub/);
  await assert.rejects(app.request("/api/jobs", spec), /Sign in with GitHub/);
});

test("a connected collaborator can read migrated history, failures and paginated rows", async () => {
  const old = {id: "1".repeat(32), created: 1, filters: {}, status: "completed"};
  const newer = {id: "234", created: 2, filters: {}, status: "fetching"};
  let rowRequests = 0;
  const app = panel((url, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-value");
    if (url.includes("/contents/index.json")) return json([old, newer]);
    if (url.includes(`/contents/jobs/${old.id}/job.json`)) return json(old);
    if (url.includes("/collect.yml/runs")) return json({workflow_runs: [{id: 234, status: "completed", conclusion: "timed_out"}]});
    if (url.includes("/rows.json")) {
      rowRequests++;
      assert.equal(options.headers.Accept, "application/vnd.github.raw+json");
      return json([["first"], ["second"]]);
    }
    throw new Error(url);
  });
  await app.initialize();
  assert.equal((await app.request(`/api/jobs/${old.id}`)).id, old.id);
  const history = await app.request("/api/jobs?limit=1&offset=0");
  assert.equal(history.total, 2);
  assert.equal(history.jobs[0].status, "failed");
  assert.match(history.jobs[0].reason, /timed_out/);
  for (const [offset, expected] of ["first", "second"].entries()) {
    const result = await app.request(`/api/jobs/${old.id}/rows?limit=1&offset=${offset}`);
    assert.equal(result.rows[0][0], expected);
  }
  assert.equal(rowRequests, 1);
  app.disconnect();
  await assert.rejects(app.request(`/api/jobs/${old.id}/rows?limit=1`), /Sign in with GitHub/);
});

test("a metadata-only collaborator can retry a denied public read without credentials", async () => {
  const job = {id: "a".repeat(32), status: "completed"};
  const attempts = [];
  const app = panel((url, options) => {
    assert.ok(url.includes(`/contents/jobs/${job.id}/job.json`));
    attempts.push(options.headers.Authorization);
    return options.headers.Authorization ? json({message: "Insufficient permission"}, 403) : json(job);
  });
  await app.initialize();
  assert.equal((await app.request(`/api/jobs/${job.id}`)).id, job.id);
  assert.deepEqual(attempts, ["Bearer test-value", undefined]);
  app.disconnect();
  await assert.rejects(app.request(`/api/jobs/${job.id}`), /Sign in with GitHub/);
  assert.equal(attempts.length, 2);
});

test("a denied workflow dispatch is never retried without credentials", async () => {
  let calls = 0;
  const app = panel((url, options) => {
    assert.ok(url.endsWith("/dispatches"));
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer test-value");
    calls++;
    return json({message: "Insufficient permission"}, 403);
  });
  await app.initialize();
  await assert.rejects(app.request("/api/jobs", {target: 1}), /GitHub returned 403.*Actions write permission/);
  assert.equal(calls, 1);
});

test("an expired GitHub credential relocks the site and subsequent reads are rejected", async () => {
  let calls = 0;
  const app = panel((_url, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-value");
    calls++;
    return json({message: "Bad credentials"}, 401);
  });
  await app.initialize();
  const detail = `/api/jobs/${"b".repeat(32)}`;
  await assert.rejects(app.request(detail), /session expired/);
  await assert.rejects(app.request(detail), /Sign in with GitHub/);
  await assert.rejects(app.initialize(), /Sign in with GitHub/);
  assert.equal(calls, 1);
});

test("export retry reruns the same workflow and preserves its archived job", async () => {
  const saved = {id: "234", created: 1, filters: {tree: ["crypto"]}, status: "failed", ready: 1, sheet_id: "original-sheet"};
  const paths = [];
  const app = panel((url, options) => {
    paths.push(url);
    if (url.includes("/contents/jobs/234/job.json")) return json(saved);
    if (url.endsWith("/actions/runs/234/rerun-failed-jobs")) {
      assert.equal(options.method, "POST");
      return new Response(null, {status: 201});
    }
    if (url.endsWith("/actions/runs/234")) return json({id: 234, status: "queued"});
    throw new Error(url);
  });
  await app.initialize();
  assert.equal((await app.request("/api/jobs/234/export", {})).id, "234");
  const job = await app.request("/api/jobs/234");
  assert.equal(job.sheet_id, saved.sheet_id);
  assert.equal(job.status, "exporting");
  assert.ok(paths.every(url => !url.includes("/dispatches")));
});
