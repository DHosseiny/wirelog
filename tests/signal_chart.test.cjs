const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = readFileSync(join(__dirname, "../news_panel/static/signal-chart.js"), "utf8");
const chartSlug = vm.runInNewContext(script + "\nsignalChartSlug", {
  TextEncoder, URL, window: {}, document: {currentScript: {src: "http://localhost/static/signal-chart.js"}},
});
const row = {ticker: "SAPIEN", exchange: "Upbit", action: "Listing", market: "Spot", timestamp: "2026-12-07T07:30:03Z"};

test("matches the CryptoListing event for each supported signal type", () => {
  for (const [exchange, market, type] of [
    ["Upbit", "Spot", "spot-listing"], ["Bithumb", "Spot", "spot-listing"],
    ["Binance", "Spot", "spot-listing"], ["Binance", "Futures", "futures-listing"],
    ["Robinhood", null, "wallet-listing"],
  ]) {
    assert.equal(chartSlug({...row, exchange, market}), `${exchange.toLowerCase()}-${type}-sapien-2026-12-07`);
    if (market) {
      assert.equal(chartSlug({...row, exchange, market, action: "Delisting"}),
        `${exchange.toLowerCase()}-${market.toLowerCase()}-delisting-sapien-2026-12-07`);
    }
  }
});

test("matches UTC dates across midnight and CryptoListing's UTF-8 ticker encoding", () => {
  assert.equal(chartSlug({...row, ticker: "牛来", timestamp: "2026-12-08T02:00:00.123456+03:30"}),
    "upbit-spot-listing-u-e7899be69da5-2026-12-07");
  assert.equal(chartSlug({...row, ticker: "A\u0301"}), "upbit-spot-listing-u-61cc81-2026-12-07");
});

test("ignores unsupported events and malformed saved rows", () => {
  for (const fields of [
    {exchange: "Coinbase"}, {market: "Futures"}, {exchange: "Binance", market: "Alpha"},
    {exchange: "Robinhood", market: "Spot"}, {action: "Listing (roadmap)"},
    {exchange: "Robinhood", market: null, action: "Delisting"},
    {ticker: ""}, {ticker: "../abc"}, {ticker: "\u0301A"}, {ticker: ["SAPIEN"]},
    {timestamp: "2026-12-07"}, {timestamp: "2026-12-07T07:30:03"}, {timestamp: "2026-02-31T07:30:03Z"},
    {timestamp: "2026-12-07T07:30:03+99:99"}, {timestamp: null}, {exchange: "__proto__"},
  ]) assert.equal(chartSlug({...row, ...fields}), null);
  assert.equal(chartSlug(null), null);
  assert.equal(chartSlug({}), null);
});

const template = readFileSync(join(__dirname, "../news_panel/static/signal-chart.html.txt"), "utf8");
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function renderer(readPublic) {
  const window = new EventTarget();
  const controller = new AbortController();
  const frame = {contentWindow: {}, setAttribute(name, value) { this[name] = value; }};
  const container = {dataset: {}, replaceChildren(child) { this.child = child; }};
  const calls = [];
  vm.runInNewContext(script, {
    URL, TextEncoder, window, AbortSignal,
    document: {
      currentScript: {src: "https://example.test/project/static/signal-chart.js"},
      createElement(tag) { assert.equal(tag, "iframe"); return frame; },
    },
    fetch: async (url, options) => {
      const request = new URL(url);
      calls.push(request.pathname);
      if (request.origin === "https://example.test") {
        assert.equal(request.pathname, "/project/static/signal-chart.html.txt");
        return new Response(template);
      }
      assert.equal(request.origin, "https://static.cryptolisting.ws");
      assert.equal(options.credentials, "omit");
      return readPublic(request.pathname, options.signal);
    },
  });
  return {api: window.wirelogSignalChart, controller, frame, container, window, calls};
}

test("mounts the matching chart in an isolated frame under a hosted project path", async () => {
  const slug = chartSlug(row), data = {tk: row.ticker, title: "</script><script>1</script> $& $' {{slug}}"};
  const {api, controller, frame, container, window, calls} = renderer(path =>
    Response.json(path === "/peaks.json" ? {[slug]: [0, 0, 1]} : data));
  await api.preload([row, row], controller.signal);
  assert.equal(container.child, undefined);
  await api.mount(container, row, controller.signal);
  assert.deepEqual(calls, ["/project/static/signal-chart.html.txt", "/peaks.json", "/charts/" + slug + ".json"]);
  assert.equal(container.child, frame);
  assert.match(frame.sandbox, /\ballow-scripts\b/);
  assert.doesNotMatch(frame.sandbox, /allow-same-origin/);
  assert.match(frame.srcdoc, /data-slug="upbit-spot-listing-sapien-2026-12-07"/);
  assert.ok(frame.srcdoc.includes(`data-sec="${Date.parse(row.timestamp) / 1000}"`));
  const payload = frame.srcdoc.match(/<script type="application\/json" id="chart-data">([^<]+)<\/script>/)[1];
  assert.doesNotMatch(frame.srcdoc.replace(payload, ""), /\{\{(?:slug|seconds|chartData)\}\}/);
  assert.deepEqual(JSON.parse(payload), data);

  function reportHeight(source, height) {
    const event = Object.assign(new Event("message"), {
      source, origin: "null", data: {type: "signal-chart-height", height},
    });
    window.dispatchEvent(event);
  }
  reportHeight({}, 450);
  assert.equal(frame.height, "96");
  reportHeight(frame.contentWindow, 450);
  assert.equal(frame.height, "450");
  controller.abort();
  reportHeight(frame.contentWindow, 500);
  assert.equal(frame.height, "450");
});

test("overlapping preload batches share the queue, prioritize clicked rows and reuse completed requests", async () => {
  const rows = ["A", "B", "C", "D", "E", "F"].map(ticker => ({...row, ticker}));
  const slugs = rows.map(chartSlug);
  const pending = new Map(), started = [];
  const {api, controller, container, calls} = renderer(path => {
    if (path === "/peaks.json") return Response.json(Object.fromEntries(slugs.map(slug => [slug, [1]])));
    const slug = path.slice("/charts/".length, -".json".length);
    started.push(slug);
    return new Promise(resolve => pending.set(slug, () => resolve(Response.json({slug}))));
  });
  const firstBatch = api.preload(rows.slice(0, 4), controller.signal);
  await nextTurn();
  assert.deepEqual(started, slugs.slice(0, 3));
  const secondBatch = api.preload(rows.slice(1), controller.signal);
  await nextTurn();
  assert.deepEqual(started, slugs.slice(0, 3));
  const mounted = api.mount(container, rows[5], controller.signal);
  await nextTurn();
  assert.equal(started.length, 3);
  pending.get(slugs[0])();
  await nextTurn();
  assert.equal(started[3], slugs[5]);
  pending.get(slugs[5])();
  await mounted;
  for (const slug of slugs.slice(1, 5)) {
    pending.get(slug)();
    await nextTurn();
  }
  await Promise.all([firstBatch, secondBatch]);
  await api.preload(rows, controller.signal);
  await api.mount(container, rows[1], controller.signal);
  assert.equal(calls.filter(path => path === "/peaks.json").length, 1);
  assert.equal(calls.filter(path => path.endsWith("signal-chart.html.txt")).length, 1);
  assert.equal(calls.filter(path => path.startsWith("/charts/")).length, rows.length);
  assert.deepEqual(started.sort(), slugs.sort());
});

test("accepts ten native metrics once from the mounted frame and ignores late or malformed messages", async () => {
  const slug = chartSlug(row), reported = [];
  const chart = {tk: row.ticker, short: true, stats: {
    peak_10s: {at_ms: 0}, peak_1m: {at_ms: 9970.433}, peak_1h: null,
    peak_24h: {at_ms: 50219000}, peak_now: {at_ms: 77110000},
  }};
  const {api, controller, frame, container, window} = renderer(path =>
    Response.json(path === "/peaks.json" ? {[slug]: [1]} : chart));
  const metrics = ["Price at detection", "Volume so far", "Retrace from 1 h low",
    "Low 10 s", "Low 1 min", "Low 1 h", "Low 24 h", "After 5 min", "After 1 h", "After 24 h"]
    .map(label => ({label, value: "−4.2%", detail: "0.499 · +1 min 20 s", direction: "down"}));
  const report = (values, source = frame.contentWindow, origin = "null") => {
    window.dispatchEvent(Object.assign(new Event("message"), {
      source, origin, data: {type: "signal-chart-metrics", metrics: values},
    }));
  };
  await api.mount(container, row, controller.signal, false, value => reported.push(value));
  report(metrics, {});
  report(metrics, frame.contentWindow, "https://cryptolisting.ws");
  report(metrics.slice(1));
  report([...metrics.slice(1), {...metrics[0], detail: 10}]);
  report([...metrics.slice(1), {...metrics[0], direction: "sideways"}]);
  report([{...metrics[0], peakTimeMs: 42}, ...metrics.slice(1)]);
  report(new Array(10));
  assert.deepEqual(reported, []);
  report(metrics);
  report(null);
  assert.deepEqual(reported, [metrics]);
  assert.deepEqual(reported[0].flatMap((metric, i) => "peakTimeMs" in metric ? [[i, metric.peakTimeMs]] : []),
    [[3, 0], [4, 9970.433], [6, 50219000]]);

  const second = new AbortController();
  await api.mount(container, row, second.signal, true, value => reported.push(value));
  second.abort();
  report(metrics);
  assert.deepEqual(reported, [metrics]);
  controller.abort();
});

test("signal profit uses the chart's last known trade or finished close, bounded by coverage", async () => {
  const market = {q: 0.5, tr: {t: [-500, 1000, 0, 999500], p: [200, 1, 1, 2]},
    a: {s: [0, 1, 15, 1], c: [208, 2, -20, 40]}, b: {s: [0, 10], c: [206, 6]},
    c: {s: [0, 30], c: [220, -60]}, d: {s: [0, 60], c: [180, 90]}};
  async function lookup(doc) {
    const slug = chartSlug(row);
    const {api, controller, frame, container, window} = renderer(path =>
      Response.json(path === "/peaks.json" ? {[slug]: [1]} : doc));
    let profitAt;
    await api.mount(container, row, controller.signal, true, (_, lookup) => { profitAt = lookup; });
    const metrics = Array.from({length: 10}, () => ({label: "Price", value: "$100", detail: "", direction: ""}));
    window.dispatchEvent(Object.assign(new Event("message"), {
      source: frame.contentWindow, origin: "null", data: {type: "signal-chart-metrics", metrics},
    }));
    controller.abort();
    return profitAt;
  }
  const chart = {stats: {p0: 100}, mk: market};
  const long = await lookup(chart);
  for (const [ms, expected] of [[0, 0], [0.499, 0], [0.5, 0.01], [999.999, 0.01], [1000, 0.02],
    [2000, 0.05], [10000, 0.03], [16999.999, 0.03], [17000, -0.05], [20000, 0.06], [30000, 0.10],
    [60000, -0.20], [120000, 0.35], [120001, null]]) assert.equal(long(ms), expected, String(ms));
  const short = await lookup({...chart, short: true, stats: {p0: 100, coverage_s: 90}});
  assert.equal(short(17000), 0.05);
  assert.equal(short(90000), 0.20);
  assert.equal(short(90001), null);
  // The trade price is 101 at +600 ms and 95 at +17 s.
  assert.equal(long(17000, 600), -6 / 101);
  assert.equal(short(17000, 600), 6 / 101);
  assert.equal(long(600, 600), 0);
  assert.equal(long(599.999, 600), null);
  assert.equal(short(90001, 600), null);
  const collecting = await lookup({...chart, encours: true, jusqua_ms: 16000});
  assert.equal(collecting(17000), null);
  const lateStart = await lookup({mk: {q: 1, tr: {t: [600000, 16400000], p: [50, 10]}}});
  assert.equal(lateStart(17000, 599.999), null);
  assert.equal(lateStart(17000, 600), 0.2);
  assert.equal(await lookup({mk: {q: 1}}), null);
});

test("retries failed chart data and picks up a newly published chart on refresh", async () => {
  let published = false, fail = true;
  const slug = chartSlug(row);
  const {api, controller, container, calls} = renderer(path => {
    if (path === "/peaks.json") return Response.json(published ? {[slug]: [1]} : {});
    if (fail) { fail = false; return new Response(null, {status: 503}); }
    return Response.json({tk: row.ticker});
  });
  await api.preload([row], controller.signal);
  const missing = [];
  await api.mount(container, row, controller.signal, false, value => missing.push(value));
  assert.deepEqual(missing, [null]);
  assert.equal(container.dataset.chartRetry, "refresh");
  assert.ok(container.child.srcdoc.includes('id="chart-data">null</script>'));
  controller.abort();
  published = true;
  const refresh = new AbortController();
  await api.preload([row], refresh.signal);
  await api.mount(container, row, refresh.signal);
  assert.equal(container.dataset.chartRetry, undefined);
  assert.ok(container.child.srcdoc.includes('id="chart-data">{"tk":"SAPIEN"}</script>'));
  assert.equal(calls.filter(path => path === "/peaks.json").length, 2);
  assert.equal(calls.filter(path => path.startsWith("/charts/")).length, 2);
});

test("loads a later row on demand when none of the first twenty have supported charts", async () => {
  const slug = chartSlug(row);
  const {api, controller, container, calls} = renderer(path =>
    Response.json(path === "/peaks.json" ? {[slug]: [1]} : {tk: row.ticker}));
  await api.preload(Array(20).fill({...row, exchange: "Coinbase"}), controller.signal);
  assert.deepEqual(calls, []);
  await api.mount(container, row, controller.signal);
  await api.mount(container, row, controller.signal);
  assert.deepEqual(calls, ["/project/static/signal-chart.html.txt", "/peaks.json", "/charts/" + slug + ".json"]);
  assert.ok(container.child.srcdoc.includes('id="chart-data">{"tk":"SAPIEN"}</script>'));
});
