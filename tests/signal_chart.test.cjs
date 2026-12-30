const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = ["signal-statistics.js", "signal-cache.js", "signal-chart.js"]
  .map(file => readFileSync(join(__dirname, "../news_panel/static", file), "utf8")).join("\n");
const chartSlug = vm.runInNewContext(script + "\nsignalChartSlug", {
  TextEncoder, URL, window: {}, document: {currentScript: {src: "http://localhost/static/signal-chart.js"}},
});
const row = {ticker: "SAPIEN", exchange: "Upbit", action: "Listing", market: "Spot", timestamp: "2026-12-07T07:30:03Z"};

test("the profit plot gives a lower bound for elapsed time since the signal or detection", () => {
  const context = {URL, window: {}, document: {currentScript: {src: "http://localhost/static/signal-chart.js"}}};
  const render = vm.runInNewContext(script + "\nrenderSignalProfitChart", context);
  let description;
  context.renderProfitPlot = (_, points, options) => { description = options.describe(1, "+1%", 1); };
  const coin = {...row, channel: "coin_listing"};
  for (const [rows, origin] of [[[row], "detection"], [[coin], "signal start"], [[row, coin], "signal start"]]) {
    render(null, [{tradeCount: 1}], 500, rows);
    assert.ok(description.endsWith(`0:01 after entry · at least 0:01.5 since ${origin}`));
  }
});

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
  const coin = {...row, channel: "coin_listing", start_at: "2026-12-06T23:59:59Z", timestamp: "2026-12-07T00:00:01Z"};
  assert.equal(chartSlug({...coin, chart_day: "2026-12-06"}), "upbit-spot-listing-sapien-2026-12-06");
  assert.equal(chartSlug(coin), "upbit-spot-listing-sapien-2026-12-07");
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

function renderer(readPublic, readLocal, timing = {}) {
  const window = new EventTarget();
  const controller = new AbortController();
  const frame = {contentWindow: {}, setAttribute(name, value) { this[name] = value; }};
  const container = {dataset: {}, replaceChildren(child) { this.child = child; }};
  const calls = [];
  vm.runInNewContext(script, {
    URL, TextEncoder, window, AbortController, AbortSignal, setTimeout, clearTimeout, Response, CompressionStream, DecompressionStream, ...timing,
    document: {
      currentScript: {src: "https://example.test/project/static/signal-chart.js"},
      createElement(tag) { assert.equal(tag, "iframe"); return frame; },
    },
    fetch: async (url, options) => {
      const request = new URL(url);
      calls.push(request.pathname);
      if (request.origin === "https://example.test") {
        if (request.pathname.startsWith("/api/signal-charts/")) return readLocal(request.pathname);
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

const coinbase = {...row, exchange: "Coinbase", ticker: "CARDS", chart_key: "cb1-listing-3603-test"};
const history = {venue: "lbank_spot", venueLabel: "LBank Spot", symbol: "cards_usdt",
  trades: [], seconds: [], tens: [], minutes: []};
function candle(time, price, high = price, low = price) {
  return {time, open: String(price), close: String(price), high: String(high), low: String(low),
    volume: "10.5", complete: true};
}

test("published minute bars alone are distinguished from mixed charts", async () => {
  for (const [extra, expected] of [[{}, true], [{b: {s: [0], c: [3]}}, false], [{tr: {t: [1], p: [3]}}, false]]) {
    const doc = {mk: {q: 1, d: {s: [0], c: [3]}, ...extra}, stats: {p0: 2}};
    const {api, controller} = renderer(() => Response.json(doc));
    let result;
    await api.preload([row], controller.signal, (_, data) => { result = data; });
    assert.equal(result.minuteOnly, expected);
  }
});

test("local Coinbase charts use measured trade times and hide candle-only peak times", async () => {
  const {makeChart} = await import("../candle-viewer/signal-chart.mjs");
  const anchor = Date.parse(coinbase.timestamp);
  const trades = [[-29, 0.23145], [206, 0.23142], [600, 0.24], [600, 0.25], [8200, 0.26]]
    .map(([offset, price]) => ({timeMs: anchor + offset, price: String(price), quantity: "1.5"}));
  const chart = makeChart(coinbase, {...history, trades, seconds: [
    candle(anchor / 1000 - 1, 0.23145), candle(anchor / 1000, 0.25), candle(anchor / 1000 + 8, 0.26),
  ], minutes: [candle(anchor / 1000 + 240, 0.27, 0.29), candle(anchor / 1000 + 3540, 0.28),
    candle(anchor / 1000 + 86340, 0.22)]}, anchor + 86_400_000);
  assert.equal(chart.anchor, "telegram");
  assert.equal(chart.stats.last_before_ms, -29);
  assert.equal(chart.stats.p0, 0.23145);
  assert.equal(chart.stats.peak_10s.at_ms, 8200);
  assert.equal(chart.stats.peak_1h.price, 0.29);
  assert.equal(chart.stats.peak_1h.at_ms, undefined);
  assert.equal(chart.stats.p_5m, 0.27);
  assert.equal(chart.stats.p_24h, 0.22);
  assert.ok(Math.abs(chart.stats.dd_from_peak_1h_pct - (0.28 / 0.29 - 1) * 100) < 1e-8);
  const {api, controller, calls, container, frame} = renderer(assert.fail, () => Response.json(chart));
  let result;
  await api.preload([coinbase], controller.signal, (_, data) => { result = data; });
  await api.mount(container, coinbase, controller.signal);
  assert.deepEqual(calls, ["/api/signal-charts/cb1-listing-3603-test.json", "/project/static/signal-chart.html.txt"]);
  assert.equal(result.peakTimes["1h"], undefined);
  assert.equal(result.metrics[0].label, "Price at Telegram post");
  // Both trades at 600 ms are available. The first is 0.24, even though the last is 0.25.
  assert.equal(result.entryAt(600), 600);
  assert.ok(Math.abs(result.profitAt(8200, 600) - 0.02 / 0.24) < 1e-8);
  assert.equal(result.lbank.profitAt(8200, 600), result.profitAt(8200, 600));
  assert.equal(result.lbank.profitAt(300000, 600), null);
  assert.match(frame.title, /Candle Viewer/);
  assert.match(frame.srcdoc, /LBank Spot/);
  controller.abort();
});

test("LBank uses its own fine baseline, updates, shadows and coverage on mixed charts", async () => {
  const doc = {venue: "lbank_spot", stats: {p0: 200, coverage_s: 60}, mk: {
    v: "lbank_spot", q: 1, pre: [0, 200],
    tr: {t: [-500000, 500000, 500000, 11500000], p: [100, 0, 10, -10]},
    a: {s: [1, 1], c: [115, 5], h: [130, -5], l: [95, 15]},
    b: {s: [-10, 10], c: [200, 200], h: [200, 500], l: [100, -99]},
    c: {s: [0], c: [500], h: [800]}, d: {s: [0], c: [600], h: [900]},
  }};
  const {api, controller} = renderer(() => Response.json(doc));
  let chart;
  await api.preload([row], controller.signal, (_, data) => { chart = data; });
  // At time zero the trade is 100 even though the detection metric is 200.
  assert.equal(chart.profitAt(10000), 3);
  assert.equal(chart.takeProfitWindow(0, 60000).peakProfit, 8);
  const {lbank} = chart;
  assert.equal(lbank.short, false);
  assert.equal(lbank.profitAt(499.999), null);
  assert.equal(lbank.profitAt(500), 0.1);
  assert.equal(lbank.profitAt(10000), 0.2);
  assert.equal(lbank.profitAt(10000, 3000), null);
  assert.equal(lbank.entryAt(501), 12000);
  assert.equal(lbank.profitAt(12000, 10000), 0);
  assert.equal(lbank.profitAt(12001), null);
  assert.deepEqual({...lbank.takeProfitWindow(0, 60000)}, {peakProfit: 0.3, timeoutProfit: null});
  assert.deepEqual(Array.from(lbank.shadowCandles(0, 60000, 60), c => [c.best, c.worst, c.close]),
    [[0.3, -0.05, 0]]);
  controller.abort();
});

test("LBank requires verified venue and fine prices spanning time zero", async () => {
  const tr = {t: [-100000, 200000], p: [100, 10]};
  for (const [source, fine] of [
    [{venueLabel: "LBank Spot", cex: "LBank"}, {tr}],
    [{venue: "binance_perp"}, {tr}],
    [{venue: "binance_spot"}, {v: "lbank_spot", tr}],
    [{venue: "lbank_spot"}, {v: "other_perp", tr}],
    [{venue: "lbank_perp", min_entry_ms: 10000}, {tr}],
    [{venue: "lbank_spot"}, {}],
    [{venue: "lbank_spot"}, {tr, trcut: true}],
    [{venue: "lbank_spot", incomplete: true}, {tr}],
    [{venue: "lbank_spot"}, {tr: {...tr, v: [1, -1]}}],
    [{venue: "lbank_spot"}, {tr: {t: [100000, 200000], p: [100, 10]}}],
    [{venue: "lbank_spot"}, {a: {s: [-1, 1], c: [100, 10], v: [1, -1]}}],
  ]) {
    const doc = {...source, stats: {p0: 100}, mk: {q: 1, pre: [-10, 100],
      b: {s: [-10, 10], c: [100, 20]}, ...fine}};
    const {api, controller} = renderer(() => Response.json(doc));
    let chart;
    await api.preload([row], controller.signal, (_, data) => { chart = data; });
    assert.equal(chart.lbank, null);
    assert.equal(chart.profitAt(10000, 10000), null);
    controller.abort();
  }
});

test("LBank second closes on short charts use the feed clock and enforce the entry resolution", async () => {
  const signal = {...row, detected_at: "2026-12-07T07:30:03.123456Z"};
  const doc = {us: Date.parse(row.timestamp) * 1000, short: true, encours: true, jusqua_ms: 3000,
    min_entry_ms: 1000, mk: {v: "lbank_perp", q: 1, tr: {t: [0, 1123456], p: [100, 0]},
      a: {s: [-1, 1, 1, 1, 1], c: [100, 0, -10, -10, -10],
      l: [100, 0, -20, -10, -10]}}};
  const {api, controller} = renderer(() => Response.json(doc));
  let chart;
  await api.preload([signal], controller.signal, (_, data) => { chart = data; });
  const {lbank} = chart;
  assert.equal(lbank.short, true);
  assert.equal(lbank.entryAt(999), null);
  assert.equal(lbank.entryAt(1000), 1000);
  assert.equal(lbank.profitAt(1876.544, 999), null);
  assert.equal(lbank.profitAt(1876.543, 1000), null);
  assert.equal(lbank.profitAt(1876.544, 1000), 0.1);
  assert.equal(lbank.profitAt(2876.545, 1000), null);
  assert.deepEqual({...lbank.takeProfitWindow(1000, 2876.544)}, {peakProfit: 0.3, timeoutProfit: 0.2});
  controller.abort();
});

test("hosted Coinbase candles preserve precise detection and metrics without fabricating trades", async () => {
  const {makeChart} = await import("../candle-viewer/signal-chart.mjs");
  const signal = {...coinbase, action: "Delisting", detected_at: "2026-12-07T07:30:03.123456Z"};
  const minute = Date.parse("2026-12-07T07:30:00Z") / 1000;
  const bars = [candle(minute - 60, 100), candle(minute, 99, 150, 5), candle(minute + 60, 90, 99, 85),
    candle(minute + 120, 80), candle(minute + 3540, 88), candle(minute + 86340, 95)];
  const doc = makeChart(signal, {...history, minutes: bars}, (minute + 87000) * 1000);
  assert.equal(doc.us, minute * 1_000_000 + 3123456);
  assert.equal(doc.stats.p0, 100);
  assert.equal(doc.stats.last_close_ms, -3123.456);
  assert.equal(doc.stats.peak_10s, undefined);
  assert.equal(doc.stats.peak_1h.price, 80);
  assert.equal(doc.stats.peak_1h.at_ms, undefined);
  assert.equal(doc.anchor, "detection");
  const {api, controller, window, calls} = renderer(assert.fail);
  window.wirelogHosted = {signalChart: async key => {
    assert.equal(key, signal.chart_key);
    return doc;
  }};
  let result;
  await api.preload([signal], controller.signal, (_, data) => { result = data; });
  assert.deepEqual(calls, []);
  assert.equal(result.profitAt(180000, 600), null);
  assert.equal(result.takeProfitWindow(600, 180000), null);
  assert.equal(result.profitAt(116876.543, 60000), null);
  assert.equal(result.entryAt(60000), null);
  assert.equal(result.profitAt(116876.544, 60000), null);
  assert.equal(result.takeProfitWindow(60000, 180000), null);
  assert.equal(result.metrics[0].value, "100.00");
  assert.deepEqual({...result.peakTimes}, {});
  assert.equal(makeChart(signal, {...history, minutes: bars.slice(2)}), null);
  controller.abort();
});

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} Upbit fallback takes precedence over a possible CryptoListing URL`, async () => {
    const action = hosted ? "Delisting" : "Listing";
    const signal = {...row, action, chart_key: `cb1-${action.toLowerCase()}-2270-test`};
    assert.ok(chartSlug({...row, action}));
    assert.equal(chartSlug(signal), null);
    const {makeChart} = await import("../candle-viewer/signal-chart.mjs");
    const anchor = Date.parse(signal.timestamp);
    const chart = makeChart(signal, {...history, symbol: "sapien_usdt", trades: [
      {timeMs: anchor - 1, price: "100", quantity: "1"}, {timeMs: anchor, price: "100", quantity: "1"},
      {timeMs: anchor + 1000, price: "110", quantity: "1"},
    ]}, anchor + 86_400_000);
    assert.equal(chart.cex, "Upbit");
    assert.equal(chart.type, "Spot " + action.toLowerCase());
    const {api, controller, window, container, frame, calls} = renderer(assert.fail, () => Response.json(chart));
    if (hosted) window.wirelogHosted = {signalChart: async key => {
      assert.equal(key, signal.chart_key);
      return chart;
    }};
    let result;
    await api.preload([signal], controller.signal, (_, data) => { result = data; });
    await api.mount(container, signal, controller.signal);
    assert.deepEqual(calls, hosted ? ["/project/static/signal-chart.html.txt"] :
      [`/api/signal-charts/${signal.chart_key}.json`, "/project/static/signal-chart.html.txt"]);
    assert.equal(result.profitAt(1000), action === "Delisting" ? -0.1 : 0.1);
    assert.equal(frame.title, "Candle Viewer chart for SAPIEN on Upbit");
    controller.abort();
  });
}

test("generated Robinhood charts omit the unspecified market from the event type", async () => {
  const {makeChart} = await import("../candle-viewer/signal-chart.mjs");
  const signal = {...row, exchange: "Robinhood", market: null};
  const anchor = Date.parse(signal.timestamp) / 1000;
  const chart = makeChart(signal, {...history, seconds: [candle(anchor - 1, 100), candle(anchor, 101)]},
    (anchor + 86400) * 1000);
  assert.equal(chart.cex, "Robinhood");
  assert.equal(chart.type, "Listing");
});

test("cached Coin Listing rows compare the announcement and post down to microseconds", () => {
  const {signalStart, signalAnchorKind} = require("../news_panel/static/signal-statistics.js");
  const posted = "2026-12-07T07:30:03.123456Z";
  const signal = {...row, timestamp: posted, channel: "coin_listing", detected_at: "2026-12-07T07:30:01Z"};
  const earlier = {...signal, announcement_at: "2026-12-07T07:30:03.123455Z"};
  assert.equal(signalStart(earlier), earlier.announcement_at);
  assert.equal(signalAnchorKind(earlier), "announcement");
  for (const other of [signal, {...earlier, start_at: posted}, {...signal, announcement_at: posted},
    {...signal, announcement_at: "2026-12-07T07:30:03.123457Z"}, {...signal, announcement_at: "invalid"}]) {
    assert.equal(signalStart(other), posted);
    assert.equal(signalAnchorKind(other), "telegram");
  }
});

test("generated Coin Listing charts ignore a separate detection and use the exact start or legacy Telegram time", async () => {
  const {makeChart} = await import("../candle-viewer/signal-chart.mjs");
  const posted = Date.parse(row.timestamp);
  const signal = {...row, channel: "coin_listing", detected_at: "2026-12-07T07:30:01Z"};
  const trades = [[-2500, 70], [-1000, 100], [-800, 120], [100, 130]]
    .map(([offset, price]) => ({timeMs: posted + offset, price: String(price), quantity: "1"}));
  const build = fields => makeChart({...signal, ...fields}, {...history, trades}, posted + 86400000);
  const announcement = build({start_at: "2026-12-07T07:30:02.123456Z"});
  assert.equal(announcement.anchor, "announcement");
  assert.equal(announcement.us, posted * 1000 - 876544);
  assert.equal(announcement.stats.p0, 100);
  assert.equal(announcement.stats.last_before_ms, -123.456);
  for (const fields of [{start_at: row.timestamp}, {}, {detected_at: null}]) {
    const telegram = build(fields);
    assert.equal(telegram.anchor, "telegram");
    assert.equal(telegram.us, posted * 1000);
    assert.equal(telegram.stats.p0, 120);
  }
});

test("mounts the matching chart in an isolated frame under a hosted project path", async () => {
  const slug = chartSlug(row), data = {tk: row.ticker, title: "</script><script>1</script> $& $' {{slug}}"};
  const {api, controller, frame, container, window, calls} = renderer(path =>
    Response.json(data));
  await api.preload([row, row], controller.signal);
  assert.equal(container.child, undefined);
  await api.mount(container, row, controller.signal);
  assert.deepEqual(calls, ["/charts/" + slug + ".json", "/project/static/signal-chart.html.txt"]);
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

test("published chart prices, peaks, profit windows and frame use the feed's microsecond clock", async () => {
  const signal = {...row, detected_at: "2026-12-07T11:00:02.123456+03:30"};
  const us = Date.parse("2026-12-07T07:30:02Z") * 1000 + 123456;
  // The provider detected the listing 600.321 ms later, after the price rose to 130.
  const doc = {us: us + 600321, t0: Math.floor((us + 600321) / 1000),
    stats: {p0: 130, last_before_ms: -0.321, coverage_s: 86460, peak_10s: {price: 200, at_ms: 9449.679}},
    mk: {q: 1, pre: [-1650.321, 90], tr: {
      t: [-620321, 620000, 300000, 9050000, 100000, 279950000, 10000000, 3300000000, 82800000000],
      p: [100, 30, -10, 20, 60, -75, -15, 40, -70],
    }}};
  const {api, controller, frame, container, calls} = renderer(() => Response.json(doc));
  const results = [];
  await api.preload([row, signal], controller.signal, (i, measurement) => { results[i] = measurement; });
  assert.equal(results[0].metrics[0].value, "130.00");
  const chart = results[1];
  assert.equal(chart.metrics[0].value, "100.00");
  assert.equal(chart.metrics[1].value, "−25.0%");
  assert.deepEqual({...chart.peakTimes}, {"10s": 9950, "1m": 10050, "1h": 10050, "24h": 10050});
  assert.deepEqual(Array.from(chart.metrics.slice(-3), m => m.value), ["+10.0%", "+50.0%", "−20.0%"]);
  assert.equal(chart.entryAt(500), 600);
  assert.equal(chart.profitAt(599.999, 500), null);
  assert.equal(chart.profitAt(600, 500), 0);
  assert.equal(chart.profitAt(900, 500), -10 / 130);
  assert.deepEqual({...chart.takeProfitWindow(500, 10000)}, {peakProfit: 10 / 130, timeoutProfit: 10 / 130});
  assert.equal(Array.from(chart.shadowCandles(500, 10000, 1))[0].best, -10 / 130);
  await api.mount(container, signal, controller.signal);
  const payload = JSON.parse(frame.srcdoc.match(/id="chart-data">([^<]+)<\/script>/)[1]);
  assert.equal(payload.us, us);
  assert.equal(payload.t0, Math.floor(us / 1000));
  assert.equal(payload.stats.last_before_ms, -20);
  assert.equal(payload.stats.peak_10s.price, 140);
  assert.equal(payload.mk.tr.t[0], -20000);
  assert.equal(payload.mk.tr.t[1], 620000);
  assert.ok(frame.srcdoc.includes(`data-sec="${Math.floor(us / 1e6)}"`));
  assert.equal(calls.filter(path => path.startsWith("/charts/")).length, 1);
  controller.abort();
});

test("later feed detection shifts completed bars and live coverage without including pre-signal wicks", async () => {
  const signal = {...row, detected_at: "2026-12-07T07:30:03.123456Z"};
  const us = Date.parse(row.timestamp) * 1000;
  const doc = {us, encours: true, jusqua_ms: 11000, min_entry_ms: 1000, stats: {p0: 100, coverage_s: 11},
    mk: {q: 1, tr: {t: [1123456], p: [110]}, a: {s: [-1, 1, 1, 1, 1, 1], c: [100, 10, 10, 40, -20, -10],
      h: [100, 800, -770, 270, -260, 10], v: [1, 0, 0, -1, 1, 0]},
      b: {s: [-10, 10], c: [100, 40]}, c: {s: [-30], c: [100]}, d: {s: [-60], c: [100]}}};
  const {api, controller, frame, container} = renderer(() => Response.json(doc));
  let chart;
  await api.mount(container, signal, controller.signal, true, data => { chart = data; });
  const payload = JSON.parse(frame.srcdoc.match(/id="chart-data">([^<]+)<\/script>/)[1]);
  assert.equal(payload.jusqua_ms, 10876.544);
  assert.equal(payload.stats.last_close_ms, -123.456);
  for (const tier of ["a", "b", "c", "d"]) {
    assert.equal(payload.mk[tier].s[0], doc.mk[tier].s[0] - 0.123456);
  }
  assert.equal(payload.stats.peak_10s.price, 150);
  assert.equal(chart.peakTimes["10s"], undefined);
  assert.equal(chart.profitAt(1876.544, 500), null);
  assert.equal(chart.profitAt(1876.543, 1000), null);
  assert.equal(chart.profitAt(1876.544, 1000), 10 / 110);
  assert.equal(chart.profitAt(2876.544, 1876.544), null);
  assert.equal(chart.takeProfitWindow(1000, 4876.544).peakProfit, 40 / 110);
  controller.abort();
});

test("a provider baseline after feed detection cannot supply a starting price", async () => {
  const signal = {...row, detected_at: "2026-12-07T07:30:02Z"};
  const doc = {us: Date.parse(row.timestamp) * 1000, stats: {p0: 100, last_before_ms: -500},
    mk: {q: 1, pre: [-500, 100], tr: {t: [-500000, 1000000], p: [100, 10]}}};
  const {api, controller} = renderer(() => Response.json(doc));
  let result;
  await api.preload([signal], controller.signal, (_, data) => { result = data; });
  assert.equal(result, null);
  controller.abort();
});

test("one published download yields separate results for detection, announcement and Telegram clocks", async () => {
  const us = Date.parse(row.timestamp) * 1000;
  const doc = {us, stats: {p0: 120, last_before_ms: -800}, mk: {q: 1,
    tr: {t: [-1000000, 200000, 900000, 1000000], p: [100, 20, 10, 5]}}};
  const signal = {...row, channel: "coin_listing", detected_at: "2026-12-07T07:30:01Z"};
  const announced = {...signal, detected_at: null, start_at: "2026-12-07T07:30:02.123456Z"};
  const telegram = {...signal, start_at: signal.timestamp};
  const feed = {...row, detected_at: row.timestamp};
  const {api, controller, frame, container, calls} = renderer(() => Response.json(doc));
  const results = [];
  await api.preload([feed, announced, telegram, {...signal, detected_at: null}], controller.signal,
    (i, measurement) => { results[i] = measurement; });
  assert.equal(results[0].metrics[0].label, "Price at detection");
  assert.equal(results[1].metrics[0].label, "Price at announcement");
  assert.equal(results[1].metrics[0].value, "100.00");
  assert.equal(results[1].entryAt(0), 76.544);
  assert.equal(results[1].profitAt(76.543), null);
  assert.equal(results[1].profitAt(76.544), 0);
  assert.equal(results[1].profitAt(976.544), 10 / 120);
  assert.equal(results[2].metrics[0].label, "Price at Telegram post");
  assert.equal(results[2].metrics[0].value, "120.00");
  assert.equal(results[2].entryAt(0), 100);
  assert.equal(results[2].profitAt(100), 0);
  assert.equal(results[2].profitAt(1100), 5 / 130);
  assert.equal(results[3], results[2]);
  for (const [source, kind, expected] of [[announced, "announcement", us - 876544], [telegram, "telegram", us]]) {
    await api.mount(container, source, controller.signal);
    const payload = JSON.parse(frame.srcdoc.match(/id="chart-data">([^<]+)<\/script>/)[1]);
    assert.equal(payload.us, expected);
    assert.equal(payload.anchor, kind);
    assert.ok(frame.srcdoc.includes(`data-sec="${Math.floor(expected / 1e6)}"`));
  }
  assert.equal(calls.filter(path => path.startsWith("/charts/")).length, 1);
  controller.abort();
});

test("overlapping preload batches share the queue, prioritize clicked rows and reuse completed requests", async () => {
  const rows = ["A", "B", "C", "D", "E", "F"].map(ticker => ({...row, ticker}));
  const slugs = rows.map(chartSlug);
  const pending = new Map(), started = [];
  const {api, controller, container, calls} = renderer(path => {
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
  assert.equal(calls.filter(path => path.endsWith("signal-chart.html.txt")).length, 1);
  assert.equal(calls.filter(path => path.startsWith("/charts/")).length, rows.length);
  assert.deepEqual(started.sort(), slugs.sort());
});

test("LBank supplements share the primary queue, deduplicate valid keys and leave published charts intact", async () => {
  const rows = ["A", "B", "C"].map(ticker => ({...row, ticker}));
  rows[0].lbank_chart_key = "lb1-listing-10-test";
  rows[2].lbank_chart_key = "../invalid";
  const release = [], primary = [], supplements = new Map();
  const {api, controller, calls, container, frame} = renderer(() => new Promise(resolve => {
    release.push(() => resolve(Response.json({venue: "binance_perp", stats: {p0: 123}})));
  }), () => Response.json({
    us: (Date.parse(row.timestamp) - 2000) * 1000, venue: "lbank_spot",
    mk: {q: 1, tr: {t: [-1000, 1000, 99000], p: [100, 0, 25]}},
  }));
  const main = api.preload(rows, controller.signal, (i, data) => { primary[i] = data; });
  const second = api.preloadLbank([...rows, rows[0]], controller.signal, (i, data) => supplements.set(i, data));
  await nextTurn();
  assert.deepEqual(calls, rows.map(item => "/charts/" + chartSlug(item) + ".json"));
  for (const resolve of release) resolve();
  await Promise.all([main, second]);
  assert.deepEqual([...supplements.keys()].sort(), [0, 3]);
  assert.equal(supplements.get(0), supplements.get(3));
  assert.equal(supplements.get(0).profitAt(99), 0.25);
  assert.equal(primary[0].lbank, null);
  await api.mount(container, rows[0], controller.signal);
  assert.match(frame.srcdoc, /binance_perp/);
  controller.abort();
  await api.preloadLbank(rows, new AbortController().signal);
  assert.deepEqual(calls.slice(3), ["/api/signal-charts/lb1-listing-10-test.json", "/project/static/signal-chart.html.txt"]);
});

test("hosted LBank supplements reject wrong venues and work even when the primary chart is unavailable", async () => {
  const rows = ["lb1-good", "lb1-other", "lb1-missing"].map(lbank_chart_key => ({...row, lbank_chart_key}));
  const {api, controller, window} = renderer(() => new Response(null, {status: 404}));
  window.wirelogHosted = {signalChart: async key => key === "lb1-missing" ? null : ({
    venue: key === "lb1-good" ? "lbank_perp" : "binance_spot", short: true,
    mk: {q: 1, tr: {t: [-100000, 100000, 1000000], p: [100, 0, -25]}},
  })};
  const primary = [], supplements = [];
  await Promise.all([
    api.preload(rows, controller.signal, (i, data) => { primary[i] = data; }),
    api.preloadLbank(rows, controller.signal, (i, data) => { supplements[i] = data; }),
  ]);
  assert.deepEqual(primary, [null, null, null]);
  assert.equal(supplements[0].profitAt(1000), 0.25);
  assert.deepEqual(supplements.slice(1), [null, null]);
  controller.abort();
});

test("reads every displayed metric from the chart file without a renderer", async () => {
  const chart = {short: true, encours: true, stats: {
    p0: 0.25, last_before_ms: -1234, dd_from_peak_1h_pct: 4.2,
    peak_10s: {at_ms: 0, price: 0.25, pct: 0}, peak_1m: {at_ms: 9970.433, price: 0.24, pct: -4},
    peak_1h: {at_ms: 120000, price: 0.20, pct: -20}, peak_24h: null,
    p_5m: 0.24, p_1h: 0.22, p_24h: null, coverage_s: 7200,
  }};
  const {api, controller, container, calls} = renderer(() => Response.json(chart));
  let saved;
  await api.preload([row], controller.signal, (_, measurement) => { saved = measurement; });
  assert.equal(container.child, undefined);
  assert.deepEqual(calls, ["/charts/" + chartSlug(row) + ".json"]);
  assert.deepEqual({...saved.peakTimes}, {"10s": 0, "1m": 9970.433, "1h": 120000});
  assert.deepEqual(Array.from(saved.metrics, m => [m.label, m.value, m.detail]), [
    ["Price at detection", "0.2500", "last trade −1.234 s"],
    ["Retrace from 1 h low", "+4.2%", ""],
    ["Low 10 s", "+0.0%", "0.2500 · +0 ms"],
    ["Low 1 min", "−4.0%", "0.2400 · +10.0 s"],
    ["Low 1 h", "−20.0%", "0.2000 · +2 min 0 s"],
    ["Low 24 h", "n/a", "collecting"],
    ["After 5 min", "−4.0%", "0.2400"],
    ["After 1 h", "−12.0%", "0.2200"],
    ["After 24 h", "n/a", "2.0 h of data"],
  ]);
  assert.equal(saved.metrics[1].direction, "up");
  assert.equal(saved.metrics[3].direction, "down");
  controller.abort();
});

async function loadPrices(doc) {
  const {api, controller} = renderer(() => Response.json(doc));
  let chart;
  await api.preload([row], controller.signal, (_, data) => { chart = data; });
  controller.abort();
  return chart;
}

test("only a completed Candle Viewer primary can use recorded prices beyond its day summary", async () => {
  const {makeChart} = await import("../candle-viewer/signal-chart.mjs");
  const start = Date.parse(row.timestamp);
  const day = 86_400_000;
  const trades = [[-10, 100], [500, 100], [1000, 105], [day, 110], [day + 500, 120], [day + 501, 180]]
    .map(([offset, price]) => ({timeMs: start + offset, price: String(price), quantity: "1"}));
  const doc = makeChart(row, {...history, trades}, start + day + 1000);
  assert.equal(doc.stats.coverage_s, 86400);
  const chart = await loadPrices(doc);
  assert.equal(chart.metrics.at(-1).value, "+10.0%");
  assert.equal(chart.profitAt(day + 500, 500), 0.2);
  assert.equal(chart.profitAt(day + 502, 500), null);
  assert.equal(chart.lbank.profitAt(day + 500, 500), null);
  for (const fields of [{src: "archive"}, {stats: {coverage_s: 86399}}, {incomplete: true},
    {encours: true, jusqua_ms: day}, {lbank_through_ms: day}]) {
    const limited = await loadPrices({...doc, ...fields});
    assert.equal(limited.profitAt(day + 500, 500), null);
    assert.equal(limited.takeProfitWindow(500, day + 500).timeoutProfit, null);
  }
});

test("a delayed order skips the stale quote, zero-volume trade and intervening candles on both charts", async () => {
  // A quiet market has no trade between the pre-signal price of 1386 and 1750 at +5818.163 ms.
  const chart = await loadPrices({stats: {p0: 1386}, mk: {q: 1, v: "lbank_spot",
    tr: {t: [-273837, 773837, 5318163, 19000], p: [1386, 0, 364, 175], v: [1, -1, 1, 0]},
    a: {s: [0, 4, 1, 1], c: [1400, 100, 425, 175], h: [1400, 100, 5500, -4725]},
  }});
  for (const prices of [chart, chart.lbank]) {
    assert.equal(prices.entryAt(0), 5818.163);
    assert.equal(prices.entryAt(500), 5818.163);
    assert.equal(prices.profitAt(5818.162, 500), null);
    assert.equal(prices.takeProfitWindow(500, 5818.162), null);
    assert.deepEqual(Array.from(prices.shadowCandles(500, 5818.162, 1)), []);
    assert.equal(prices.profitAt(5818.163, 500), 0);
    assert.equal(prices.profitAt(5837.162, 500), null, "an exit still needs a post-fill update");
    assert.equal(prices.profitAt(5837.163, 500), 0.1);
    // The high of 7000 belongs to the candle spanning the fill and is not a valid post-entry extreme.
    assert.deepEqual({...prices.takeProfitWindow(500, 7000)}, {peakProfit: 0.3, timeoutProfit: 0.2});
    assert.deepEqual(Array.from(prices.shadowCandles(500, 7000, 1), c => [c.best, c.close]),
      [[0.1, 0.1], [0.3, 0.2]]);
    assert.equal(prices.entryAt(5818.163), 5818.163);
    assert.equal(prices.entryAt(5818.164), 5837.163);
    assert.equal(prices.entryAt(5837.164), null, "later closes cannot fill a new order");
    assert.equal(prices.profitAt(7000, 5837.164), null);
    assert.equal(prices.profitAt(7000, 500), 0.2, "changing the delay back resolves the original fill");
  }
});

test("a print exactly one second after a fractional fill closes the first shadow interval", async () => {
  // The fill is at 500.005 ms. Subtracting fractional milliseconds directly can make
  // the interval ending at 1500.005 ms appear slightly longer than a second.
  const chart = await loadPrices({mk: {q: 1, tr: {
    t: [500005, 999999, 1, 1], p: [100, 10, 5, 5],
  }}});
  assert.equal(chart.entryAt(500), 500.005);
  assert.deepEqual(Array.from(chart.shadowCandles(500, 1500.006, 1), c => [c.best, c.worst, c.close]),
    [[0.15, 0.1, 0.15], [0.2, 0.2, 0.2]]);
});

test("equal-time executions fill in order and subsequent prints can trigger targets and stops", async () => {
  for (const short of [false, true]) {
    const chart = await loadPrices({short, mk: {q: 1, v: "lbank_spot",
      // At the entry instant 100, 130, 80 and 105 execute in that order.
      tr: {t: [-1000, 501000, 0, 0, 0, 1000000], p: [90, 10, 30, -50, 25, 5]},
    }});
    for (const prices of [chart, chart.lbank]) {
      const peakProfit = short ? 0.20 : 0.30, timeoutProfit = short ? -0.05 : 0.05;
      assert.equal(prices.entryAt(500), 500);
      assert.equal(prices.profitAt(500, 500), 0);
      assert.deepEqual({...prices.takeProfitWindow(500, 500)}, {peakProfit: 0, timeoutProfit: 0});
      assert.deepEqual(Array.from(prices.shadowCandles(500, 500, 1)), []);
      assert.equal(prices.profitAt(501, 500), timeoutProfit);
      assert.deepEqual({...prices.takeProfitWindow(500, 501)}, {peakProfit, timeoutProfit});
      assert.deepEqual(Array.from(prices.shadowCandles(500, 501, 1), c => [c.best, c.worst, c.close]),
        [[peakProfit, short ? -0.30 : -0.20, timeoutProfit]]);
    }
  }
});

test("missing, truncated and out-of-coverage prints never supply an entry from candles", async () => {
  const tr = {t: [-1000, 2001000], p: [100, 5]};
  for (const [market, fields] of [
    [{}, {}], [{tr, trcut: true}, {}], [{tr}, {encours: true, jusqua_ms: 1999}], [{tr}, {stats: {coverage_s: 1.999}}],
  ]) {
    const chart = await loadPrices({...fields, mk: {q: 1, v: "lbank_spot", ...market,
      a: {s: [-1, 1, 1, 1], c: [100, 5, 5, 5]},
    }});
    for (const prices of [chart, chart.lbank]) {
      assert.equal(prices.entryAt(1000), null);
      assert.equal(prices.profitAt(2000, 1000), null);
      assert.equal(prices.takeProfitWindow(1000, 3000), null);
      assert.deepEqual(Array.from(prices.shadowCandles(1000, 3000, 1)), []);
    }
  }
});

test("signal profit enters on the next trade and exits on the latest trade or finished close within coverage", async () => {
  const market = {q: 0.5, tr: {t: [-500, 500, 500, 0, 999500], p: [200, 0, 1, 1, 2]},
    a: {s: [0, 1, 15, 1], c: [208, 2, -20, 40]}, b: {s: [0, 10], c: [206, 6]},
    c: {s: [0, 30], c: [220, -60]}, d: {s: [0, 60], c: [180, 90]}};
  async function lookup(doc) {
    const {api, controller, container} = renderer(() => Response.json(doc));
    let profitAt;
    await api.mount(container, row, controller.signal, true, measurement => { profitAt = measurement.profitAt; });
    controller.abort();
    return profitAt;
  }
  const chart = {stats: {p0: 100}, mk: market};
  const long = await lookup(chart);
  for (const [ms, expected] of [[0, 0], [0.499, null], [0.5, 0.01], [999.999, 0.01], [1000, 0.02],
    [2000, 0.05], [10000, 0.03], [16999.999, 0.03], [17000, -0.05], [20000, 0.06], [30000, 0.10],
    [60000, -0.20], [120000, 0.35], [120001, null]]) assert.equal(long(ms), expected, String(ms));
  const short = await lookup({...chart, short: true, stats: {p0: 100, coverage_s: 90}});
  assert.equal(short(17000), 0.05);
  assert.equal(short(90000), 0.20);
  assert.equal(short(90001), null);
  // The first trade after the 600 ms delay is 102 at +1 s. The exit close at +17 s is 95.
  assert.equal(long(17000, 600), -7 / 102);
  assert.equal(short(17000, 600), 7 / 102);
  assert.equal(long(600, 600), null);
  assert.equal(long(1000, 600), 0);
  assert.equal(long(599.999, 600), null);
  assert.equal(short(90001, 600), null);
  const collecting = await lookup({...chart, encours: true, jusqua_ms: 16000});
  assert.equal(collecting(17000), null);
  const lateStart = await lookup({mk: {q: 1, tr: {t: [600000, 16400000], p: [50, 10]}}});
  assert.equal(lateStart(17000, 599.999), 0.2);
  assert.equal(lateStart(17000, 600), 0.2);
  assert.equal(await lookup({mk: {q: 1}}), null);
});

test("profit requires a later observation within the trade, even with full-day coverage", async () => {
  // Like AXIS, the first completed candle after detection closes 4 h 22 min later.
  const doc = {
    stats: {p0: 100, coverage_s: 86400, p_5m: 100, p_1h: 100, p_24h: 110, dd_from_peak_1h_pct: 0,
      peak_10s: {at_ms: 0, price: 100, pct: 0}, peak_1h: {at_ms: 0, price: 100, pct: 0},
      peak_24h: {at_ms: 15780000, price: 110, pct: 10}},
    mk: {q: 1, tr: {t: [0, 15720000000], p: [100, 0]}, d: {s: [-1800, 17460, 60, 70620], c: [100, 0, 10, 0]}},
  };
  const {api, controller, container} = renderer(() => Response.json(doc));
  let chart;
  await api.mount(container, row, controller.signal, true, measurement => { chart = measurement; });
  controller.abort();
  const payload = container.child.srcdoc.match(/<script type="application\/json" id="chart-data">([^<]+)<\/script>/)[1];
  const {stats} = JSON.parse(payload);
  assert.equal(stats.p_5m, undefined);
  assert.equal(stats.p_1h, undefined);
  assert.equal(stats.dd_from_peak_1h_pct, undefined);
  assert.equal(stats.p_24h, 110);
  assert.equal(chart.profitAt(1200600, 0), null);
  assert.equal(chart.takeProfitWindow(0, 1200600), null);
  assert.deepEqual({...chart.peakTimes}, {"24h": 15780000});
  assert.deepEqual(Array.from(chart.metrics, metric => metric.value),
    ["100.00", "n/a", "n/a", "n/a", "n/a", "+10.0%", "n/a", "n/a", "+10.0%"]);
  assert.equal(chart.metrics[6].detail, "");
  const firstClose = 15720000;
  assert.equal(chart.profitAt(firstClose, 0), 0);
  assert.deepEqual({...chart.takeProfitWindow(0, firstClose)}, {peakProfit: 0, timeoutProfit: 0});
  assert.equal(chart.takeProfitWindow(firstClose, firstClose + 59999), null);
  assert.equal(chart.profitAt(firstClose + 60000, firstClose), 0.1);
});

test("empty candles cannot supply prices or TP hits, but later flat trades count", async () => {
  const doc = {stats: {p0: 100, p_5m: 100, p_1h: 100, coverage_s: 3600},
    mk: {q: 1, tr: {t: [0], p: [100]}, d: {s: [-60, 60, 240, 60, 3240], c: [100, 0, 0, 0, 0],
      h: [100, 40, 0, -40, 0], v: [5, -5, 0, 2, 0]}}};
  const {api, controller} = renderer(() => Response.json(doc));
  let chart;
  await api.preload([row], controller.signal, (_, measurement) => { chart = measurement; });
  controller.abort();
  assert.equal(chart.profitAt(300000, 0), null);
  assert.equal(chart.takeProfitWindow(0, 300000), null);
  assert.equal(chart.profitAt(360000, 0), 0);
  assert.deepEqual({...chart.takeProfitWindow(0, 1200600)}, {peakProfit: 0, timeoutProfit: 0});
  assert.equal(chart.metrics[6].value, "n/a");
  assert.equal(chart.metrics[7].value, "+0.0%");
});

test("take-profit windows use post-entry trades, full candle extremes and the priced deadline", async () => {
  const mk = {q: 1,
    // At 600 ms the entry is 100. Later pairs briefly hit 120 and 84.
    tr: {t: [400000, 200000, 100000, 0, 100000, 0], p: [160, -60, 20, -21, -15, 14]},
    a: {s: [0, 1, 1], c: [100, -10, -10], h: [180, -50, 60], l: [40, 30, -40]},
    b: {s: [0], c: [75], h: [210], l: [20]},
  };
  async function lookup(doc) {
    const {api, controller} = renderer(() => Response.json(doc));
    let takeProfitWindow;
    await api.preload([row], controller.signal, (_, measurement) => { takeProfitWindow = measurement.takeProfitWindow; });
    controller.abort();
    return takeProfitWindow;
  }
  const long = await lookup({mk}), short = await lookup({mk, short: true});
  assert.equal(long(399.999, 399.999), null, "the deadline precedes the first trade");
  assert.equal(long(11000, 12000), null, "entry after coverage");
  assert.equal(long(600, 599.999), null);
  assert.deepEqual({...long(600, 600)}, {peakProfit: 0, timeoutProfit: 0});
  assert.deepEqual({...long(600, 999)}, {peakProfit: 0.20, timeoutProfit: -0.02});
  assert.deepEqual({...short(600, 999)}, {peakProfit: 0.16, timeoutProfit: 0.02});
  assert.deepEqual({...long(600, 1999.999)}, {peakProfit: 0.20, timeoutProfit: 0});
  assert.deepEqual({...long(600, 2000)}, {peakProfit: 0.30, timeoutProfit: -0.10});
  assert.deepEqual({...short(600, 2000)}, {peakProfit: 0.30, timeoutProfit: 0.10});
  assert.deepEqual({...long(600, 10000)}, {peakProfit: 0.90, timeoutProfit: -0.25},
    "ignore the 10-second high because entry was inside that bar");
  const collecting = await lookup({mk, stats: {coverage_s: 2.8}, encours: true, jusqua_ms: 2500});
  assert.deepEqual({...collecting(600, 2500)}, {peakProfit: 0.30, timeoutProfit: -0.10});
  assert.deepEqual({...collecting(600, 3000)}, {peakProfit: 0.30, timeoutProfit: null});
  const closes = await lookup({mk: {q: 1, a: {s: [0, 1, 1], c: [100, 25, -50]}}});
  assert.equal(closes(1000, 3000), null, "a completed candle is not a trade");
  assert.equal((await lookup({mk: {q: 1}}))(0, 1000), null);
});

test("shadows keep adjacent fractional candle boundaries and skip empty or out-of-window wicks", async () => {
  const doc = {src: "candle-viewer", stats: {p0: 100}, mk: {q: 1, tr: {t: [500000], p: [100]}, a: {
    s: [-0.123456, 1, 1, 1, 1], c: [100, 2, 1, 0, 0], v: [1, 0, 0, -1, 1],
    h: [180, -75, 5, 70, 0], l: [20, 75, -5, -70, 0],
  }}};
  const {api, controller} = renderer(() => Response.json(doc));
  let chart;
  await api.preload([row], controller.signal, (_, measurement) => { chart = measurement; });
  controller.abort();
  const samples = seconds => Array.from(chart.shadowCandles(500, 4500, seconds),
    ({best, worst, close}) => [best, worst, close]);
  assert.deepEqual(samples(1), [[0, 0, 0], [0.05, -0.05, 0.02], [0.10, -0.10, 0.03]]);
  assert.deepEqual(samples(60), [[0.10, -0.10, 0.03]]);
});

test("completed charts survive table resizing", async () => {
  const {api, controller, calls} = renderer(() => Response.json({tk: row.ticker, encours: false}));
  await api.preload([row], controller.signal);
  controller.abort();
  await api.preload([row], new AbortController().signal);
  assert.equal(calls.length, 1);
});

const savedChart = {
  tk: coinbase.ticker, us: Date.parse(coinbase.timestamp) * 1000, venue: "lbank_spot",
  stats: {p0: 100, coverage_s: 86400.5}, encours: false,
  mk: {q: 1, tr: {t: [-1000, 501000, 86400000000], p: [100, 0, 25]}},
};

function browserStorage() {
  const files = new Map(), opened = [];
  const cache = {
    async match(url) {
      const file = files.get(url);
      if (file) return new Response(file.body, {headers: file.headers});
    },
    async put(url, response) {
      files.set(url, {body: await response.arrayBuffer(), headers: response.headers});
    },
    async delete(url) { return files.delete(url); },
  };
  return {files, cache, opened, async open(name) { opened.push(name); return cache; }};
}

test("reopening the panel with chart downloads offline restores every full-day source from disk", async () => {
  const storage = browserStorage(), requests = [];
  const signal = {...coinbase, lbank_chart_key: "lb1-listing-3603-24h"};
  for (let visit = 0; visit < 2; visit++) {
    const {api, controller, window, container, frame} = renderer(assert.fail);
    window.caches = storage;
    window.wirelogAccess = {credential: () => "test-secret"};
    window.wirelogHosted = {
      chartScope: () => visit ? "OWNER/REPO" : "owner/repo",
      signalChart: async key => {
        requests.push(key);
        if (visit) throw new Error("Offline");
        return structuredClone(savedChart);
      },
    };
    let main, supplement;
    await Promise.all([
      api.preload([signal], controller.signal, (_, data) => { main = data; }),
      api.preloadLbank([signal], controller.signal, (_, data) => { supplement = data; }),
    ]);
    await api.mount(container, signal, controller.signal);
    assert.match(frame.srcdoc, /86400000000/);
    assert.equal(main.profitAt(86400500, 500), 0.25);
    assert.equal(supplement.profitAt(86400500, 500), 0.25);
    assert.equal(supplement.profitAt(86400501, 500), null);
    controller.abort();
  }
  assert.deepEqual(storage.opened, ["wirelog-signals-v2", "wirelog-signals-v2"]);
  assert.deepEqual(requests.sort(), [signal.chart_key, signal.lbank_chart_key]);
  assert.equal(storage.files.size, 2);
  for (const [url, file] of storage.files) {
    assert.equal(new URL(url).origin, "https://example.test");
    assert.doesNotMatch(url + JSON.stringify([...file.headers]) + Buffer.from(file.body), /test-secret|Bearer|api.github/);
    assert.deepEqual(JSON.parse(Buffer.from(file.body)), savedChart);
  }
});

test("a 950-signal lookup survives the memory limit and only a missing file is downloaded again", async () => {
  const rows = Array.from({length: 950}, (_, i) => ({...coinbase,
    chart_key: "cb1-listing-" + (i + 1), lbank_chart_key: "lb1-listing-" + (i + 1)}));
  const storage = browserStorage();
  async function visit() {
    const {api, window, controller} = renderer(assert.fail);
    const reads = [];
    window.caches = storage;
    window.wirelogAccess = {credential: () => "test-token"};
    window.wirelogHosted = {chartScope: () => "owner/repo", signalChart: async key => {
      reads.push(key);
      return structuredClone(savedChart);
    }};
    const results = [];
    const report = (_, data) => results.push(data?.profitAt(86400500, 500));
    await Promise.all([api.preload(rows, controller.signal, report), api.preloadLbank(rows, controller.signal, report)]);
    assert.equal(results.length, 1900);
    assert.ok(results.every(value => value === 0.25));
    controller.abort();
    return reads;
  }
  assert.equal((await visit()).length, 1900);
  assert.equal(storage.files.size, 1900);
  assert.deepEqual(await visit(), []);
  const missing = rows[500].lbank_chart_key;
  const url = [...storage.files.keys()].find(url => url.includes(missing));
  storage.files.delete(url);
  assert.deepEqual(await visit(), [missing]);
  assert.equal(storage.files.size, 1900);
});

test("disk cache retains every 1-second candle and millisecond print, including the delayed exit", async () => {
  const storage = browserStorage();
  const seconds = 86402;
  const offsets = Array(seconds).fill(1), prices = Array(seconds).fill(0);
  offsets[0] = -1;
  prices[0] = 100;
  prices[86399] = 5;
  const raw = {...savedChart, mk: {...savedChart.mk, a: {s: offsets, c: prices, h: prices, l: prices}}};
  const item = {...coinbase, lbank_chart_key: "lb1-listing-3603-24h"};
  let downloads = 0;
  for (let visit = 0; visit < 2; visit++) {
    const {api, controller, window} = renderer(assert.fail, () => {
      downloads++;
      return Response.json(raw);
    });
    window.caches = storage;
    let prices;
    await api.preloadLbank([item], controller.signal, (_, data) => { prices = data; });
    assert.equal(prices.profitAt(86399000, 500), 0.05);
    assert.equal(prices.profitAt(86400500, 500), 0.25);
    assert.equal(prices.profitAt(86400501, 500), null);
    controller.abort();
  }
  assert.equal(downloads, 1);
  const file = [...storage.files.values()][0];
  assert.equal(file.headers.get("X-Wirelog-Format"), "gzip");
  assert.deepEqual(JSON.parse(require("node:zlib").gunzipSync(file.body)), raw);
});

test("chart disk hits are scoped to a signed-in repository, source and event clock", async () => {
  const storage = browserStorage(), reads = [];
  async function visit(repo, signedIn, item = coinbase) {
    const {api, controller, window} = renderer(assert.fail, () => {
      reads.push("local");
      return Response.json(savedChart);
    });
    window.caches = storage;
    if (repo) {
      window.wirelogAccess = {credential: () => signedIn ? "token" : ""};
      window.wirelogHosted = {chartScope: () => repo, signalChart: async () => {
        reads.push(repo);
        if (!signedIn) throw Object.assign(new Error("Signed out"), {status: 401});
        return structuredClone(savedChart);
      }};
    }
    let result;
    await api.preload([item], controller.signal, (_, chart) => { result = chart; });
    controller.abort();
    return result;
  }
  await visit("team/one", true);
  await visit("team/two", true);
  await visit(null);
  assert.equal(await visit("team/one", false), null);
  assert.ok(await visit("team/one", true));
  assert.deepEqual(reads, ["team/one", "team/two", "local", "team/one"]);
  assert.equal(storage.files.size, 3);
  // An old/wrong file behind a valid key must fall back to the real source.
  const url = [...storage.files.keys()][0];
  for (const corrupt of [{tk: "OTHER"}, {us: savedChart.us + 1}, {encours: true}, {incomplete: true}, {mk: {}}]) {
    await storage.cache.put(url, Response.json({...savedChart, ...corrupt}));
    const before = reads.length;
    assert.equal((await visit("team/one", true)).profitAt(86400500, 500), 0.25);
    assert.equal(reads.length, before + 1);
  }
  assert.deepEqual(JSON.parse(Buffer.from(storage.files.get(url).body)), savedChart);
});

test("a full, blocked or unresponsive disk cache still lets the live chart finish", async () => {
  for (const mode of ["full", "blocked", "hung"]) {
    const storage = browserStorage();
    if (mode === "full") storage.cache.put = async () => { throw new DOMException("Full", "QuotaExceededError"); };
    if (mode === "blocked") storage.open = async () => { throw new DOMException("Blocked", "SecurityError"); };
    if (mode === "hung") storage.open = () => new Promise(() => {});
    const {api, controller, window, calls} = renderer(assert.fail, () => Response.json(savedChart),
      {setTimeout: fn => setTimeout(fn, 20)});
    window.caches = storage;
    let result;
    await api.preload([coinbase], controller.signal, (_, data) => { result = data; });
    assert.equal(result.profitAt(86400500, 500), 0.25);
    assert.equal(calls.length, 1);
    controller.abort();
  }
});

test("main and LBank calculations share one raw download and are rebuilt for each table session", async () => {
  const key = "lb1-listing-3603-24h", requests = [];
  const item = {...coinbase, chart_key: key, lbank_chart_key: key};
  const {api, window} = renderer(assert.fail);
  window.wirelogHosted = {signalChart: async key => {
    requests.push(key);
    return structuredClone(savedChart);
  }};
  async function measure() {
    const controller = new AbortController();
    let main, supplement;
    await Promise.all([
      api.preload([item], controller.signal, (_, data) => { main = data; }),
      api.preloadLbank([item], controller.signal, (_, data) => { supplement = data; }),
    ]);
    controller.abort();
    return {main, supplement};
  }
  const first = await measure();
  first.main.metrics[0].value = "stale";
  const second = await measure();
  assert.deepEqual(requests, [key]);
  assert.equal(second.main.metrics[0].value, "100.00");
  assert.equal(second.supplement.metrics, undefined);
  for (const kind of ["main", "supplement"]) {
    assert.notEqual(first[kind].profitAt, second[kind].profitAt);
    assert.equal(second[kind].profitAt(86400500, 500), 0.25);
  }
});

test("a retry in the open table reloads only mutable LBank files", async () => {
  const {api, controller, window} = renderer(assert.fail);
  const requests = [];
  window.wirelogHosted = {signalChart: async key => {
    requests.push(key);
    return {...savedChart, encours: key === "lb1-live"};
  }};
  const live = {...row, lbank_chart_key: "lb1-live", lbank_chart_pending: true};
  const ready = {...row, lbank_chart_key: "lb1-done"};
  await api.preloadLbank([live, live, ready], controller.signal);
  await api.preloadLbank([live, ready], controller.signal);
  assert.deepEqual(requests, ["lb1-live", "lb1-done", "lb1-live"]);
  controller.abort();
});

test("live, incomplete and pending charts are fetched again on the next table load", async () => {
  for (const [rowFlags, chartFlags] of [
    [{chart_pending: true, lbank_chart_pending: true}, {}],
    [{}, {encours: true}], [{}, {incomplete: true}],
  ]) {
    const item = {...coinbase, lbank_chart_key: "lb1-listing-test", ...rowFlags};
    const {api, window} = renderer(assert.fail);
    window.caches = browserStorage();
    window.wirelogAccess = {credential: () => "test-token"};
    let requests = 0;
    window.wirelogHosted = {chartScope: () => "owner/repo", signalChart: async () => {
      requests++;
      return {...savedChart, ...chartFlags};
    }};
    for (let n = 0; n < 2; n++) {
      const controller = new AbortController();
      await api.preload([item], controller.signal);
      await api.preloadLbank([item], controller.signal);
      controller.abort();
    }
    assert.equal(requests, 4);
    assert.equal(window.caches.files.size, 0);
  }
});

const archivedRow = {...row, published_chart_key: "cl1-0123456789abcdef01234567"};
const publishedChart = {
  tk: row.ticker, cex: row.exchange, us: Date.parse(row.timestamp) * 1000,
  stats: {p0: 100, coverage_s: 61}, encours: false,
  mk: {q: 1, tr: {t: [-1000000, 1000000, 100000, 150000, 250000, 500000, 60000000],
    p: [100, 0, 0, 25, 0, 25, -25]}},
};

test("a completed direct CryptoListing history can reopen without the provider", async () => {
  const storage = browserStorage(), paths = [];
  for (let visit = 0; visit < 2; visit++) {
    const {api, window, controller} = renderer(path => {
      paths.push(path);
      return Response.json(publishedChart);
    });
    window.caches = storage;
    let chart;
    await api.preload([row], controller.signal, (_, data) => { chart = data; });
    assert.equal(chart.profitAt(1000), 0.5);
    controller.abort();
  }
  assert.deepEqual(paths, [`/charts/${chartSlug(row)}.json`]);
});

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} saved CryptoListing data keeps the provider link and realigns from raw prices`, async () => {
    const storage = browserStorage(), requests = [], local = [];
    const slug = chartSlug(row);
    assert.equal(chartSlug(archivedRow), slug);
    for (const [ms, baseline, profit] of [[500, "125.00", 0.2], [100, "100.00", 0.25]]) {
      const {api, window, container, frame} = renderer(assert.fail, path => {
        local.push(path);
        return Response.json(publishedChart);
      });
      window.caches = storage;
      window.wirelogAccess = {credential: () => "test-token"};
      if (hosted) window.wirelogHosted = {chartScope: () => "owner/repo", signalChart: async key => {
        requests.push(key);
        return structuredClone(publishedChart);
      }};
      const item = {...archivedRow, detected_at: new Date(Date.parse(row.timestamp) + ms).toISOString()};
      const controller = new AbortController();
      let chart;
      await api.preload([item], controller.signal, (_, data) => { chart = data; });
      assert.equal(chart.metrics[0].value, baseline);
      assert.equal(chart.profitAt(500), profit);
      await api.mount(container, item, controller.signal);
      assert.match(frame.title, /CryptoListing\.ws/);
      assert.ok(frame.srcdoc.includes(`data-slug="${slug}"`));
      assert.ok(frame.srcdoc.includes(`href="https://cryptolisting.ws/listings/${slug}/"`));
      const doc = JSON.parse(frame.srcdoc.match(/id="chart-data">([^<]+)<\/script>/)[1]);
      assert.equal(doc.us, publishedChart.us + ms * 1000);
      assert.equal(doc.mk.tr.t[0], -1000000 - ms * 1000);
      controller.abort();
    }
    assert.deepEqual(requests, hosted ? [archivedRow.published_chart_key] : []);
    assert.deepEqual(local, hosted ? [] : [`/api/signal-charts/${archivedRow.published_chart_key}.json`]);
    assert.equal(storage.files.size, 1);
    assert.deepEqual(JSON.parse(Buffer.from([...storage.files.values()][0].body)), publishedChart);
  });
}

test("saved peak values are recalculated from prices even when both clocks agree", async () => {
  const raw = {...publishedChart, stats: {p0: 999, coverage_s: 61, peak_10s: {at_ms: 10, price: 888}}};
  const {api, window} = renderer(assert.fail);
  let downloads = 0;
  window.wirelogHosted = {signalChart: async () => { downloads++; return raw; }};
  for (let visit = 0; visit < 2; visit++) {
    const controller = new AbortController();
    let chart;
    await api.preload([{...archivedRow, detected_at: row.timestamp}], controller.signal, (_, data) => { chart = data; });
    assert.equal(chart.metrics[0].value, "100.00");
    assert.equal(chart.peakTimes["10s"], 1000);
    assert.equal(chart.metrics[2].value, "+50.0%");
    assert.equal(chart.profitAt(1000, 500), 0.2);
    assert.equal(raw.stats.peak_10s.price, 888);
    controller.abort();
  }
  assert.equal(downloads, 1);
});

test("missing and damaged archived CryptoListing data fall back to the original provider", async () => {
  for (const failed of [null, new Error("Not found"), {...publishedChart, tk: "OTHER"}, {...publishedChart, mk: {}},
    {...publishedChart, mk: {q: 1, tr: {t: [-1, 2], p: [100, null]}}}]) {
    const requested = [];
    const {api, window, controller, calls} = renderer(() => Response.json(publishedChart));
    window.wirelogHosted = {signalChart: async key => {
      requested.push(key);
      if (failed instanceof Error) throw failed;
      return failed;
    }};
    let measurement;
    await api.preload([archivedRow], controller.signal, (_, data) => { measurement = data; });
    assert.deepEqual(requested, [archivedRow.published_chart_key]);
    assert.deepEqual(calls, [`/charts/${chartSlug(row)}.json`]);
    assert.equal(measurement.profitAt(1000), 0.5);
    controller.abort();
  }
});

test("a missing local published chart falls back and malformed keys never become file paths", async () => {
  for (const key of [archivedRow.published_chart_key, "../invalid", "cl1-short", "cb1-generated"]) {
    const {api, controller, calls} = renderer(() => Response.json(publishedChart), () => new Response(null, {status: 404}));
    let measurement;
    await api.preload([{...row, published_chart_key: key}], controller.signal, (_, data) => { measurement = data; });
    const local = key === archivedRow.published_chart_key ? [`/api/signal-charts/${key}.json`] : [];
    assert.deepEqual(calls, [...local, `/charts/${chartSlug(row)}.json`]);
    assert.equal(measurement.profitAt(1000), 0.5);
    controller.abort();
  }
});

test("a full queue of published charts does not block generated chart downloads", async () => {
  const published = [], archived = [];
  const {api, window, controller} = renderer(() => new Promise(resolve => published.push(resolve)));
  window.wirelogHosted = {signalChart: () => new Promise(resolve => archived.push(resolve))};
  const rows = ["a", "b", "c", "d"].map(id => ({...coinbase, chart_key: "cb1-" + id}));
  const work = api.preload([...["A", "B", "C", "D"].map(ticker => ({...row, ticker})), ...rows],
    controller.signal);
  await nextTurn();
  assert.equal(published.length, 3);
  assert.equal(archived.length, 3);
  controller.abort();
  for (const resolve of published) resolve(Response.json({}));
  for (const resolve of archived) resolve({});
  await work;
});

test("LBank downloads start alongside a long list of archived primary charts", async () => {
  const {api, window, controller} = renderer(assert.fail);
  const reads = [];
  window.wirelogHosted = {signalChart: key => new Promise(resolve => reads.push({
    key, finish: () => resolve(structuredClone(savedChart)),
  }))};
  const rows = Array.from({length: 50}, (_, i) => ({...coinbase, chart_key: "cb1-" + i, lbank_chart_key: "lb1-" + i}));
  const primary = api.preload(rows, controller.signal);
  const supplements = api.preloadLbank(rows, controller.signal);
  assert.deepEqual(reads.map(read => read.key), ["cb1-0", "cb1-1", "cb1-2"]);
  reads[0].finish();
  await nextTurn();
  assert.equal(reads[3].key, "lb1-0");
  reads[3].finish();
  await nextTurn();
  assert.equal(reads[4].key, "cb1-3");
  // Aborting a table must settle all of its queued and in-flight work, even
  // when the underlying requests never resolve or observe cancellation.
  controller.abort();
  await Promise.all([primary, supplements]);
  assert.equal(reads.length, 5);
});

test("a filter transfers overlapping primary and LBank work and drops hidden downloads and queued rows", async () => {
  const {api, window, controller} = renderer(assert.fail);
  const reads = [], prior = [], received = [];
  window.wirelogHosted = {signalChart: (key, signal) => new Promise(resolve => {
    reads.push({key, signal, finish() { this.done = true; resolve(structuredClone(savedChart)); }});
  })};
  const rows = Array.from({length: 6}, (_, i) => ({...coinbase, chart_key: "cb1-" + i, lbank_chart_key: "lb1-" + i}));
  const old = [
    api.preload(rows.slice(0, 2), controller.signal, i => prior.push(i)),
    api.preloadLbank(rows.slice(0, 5), controller.signal, i => prior.push(i)),
    api.preload(rows.slice(2, 5), controller.signal, i => prior.push(i)),
  ];
  assert.deepEqual(reads.map(r => r.key), ["cb1-0", "cb1-1", "lb1-0"]);
  const next = new AbortController();
  const visible = [rows[3], rows[0], rows[5]];
  api.retainRows(visible, controller.signal, next.signal);
  controller.abort();
  const report = kind => (i, data, failed) => received.push([kind, i, data?.profitAt(86400500, 500), failed]);
  const primary = api.preload(visible, next.signal, report("main"));
  const extra = api.preloadLbank(visible, next.signal, report("extra"));
  assert.deepEqual(reads.map(r => r.signal.aborted), [false, true, false]);
  await nextTurn();
  while (reads.some(r => !r.done && !r.signal.aborted)) {
    for (const read of reads) if (!read.done && !read.signal.aborted) read.finish();
    await nextTurn();
  }
  await Promise.all([...old, primary, extra]);
  assert.deepEqual(prior, []);
  assert.deepEqual(reads.map(r => r.key).sort(), ["cb1-0", "cb1-1", "cb1-3", "cb1-5", "lb1-0", "lb1-3", "lb1-5"]);
  assert.deepEqual(received.sort(), ["extra", "main"].flatMap(kind => [0, 1, 2].map(i => [kind, i, 0.25, false])));
  next.abort();
});

test("a retained disk request can miss once and navigation still aborts the shared network request", async () => {
  const {api, window, controller} = renderer(assert.fail);
  let release, reads = 0;
  window.wirelogSignalCache = {
    available: () => true,
    get: () => new Promise(resolve => { reads++; release = resolve; }),
  };
  const active = [];
  window.wirelogHosted = {signalChart: (_, signal) => new Promise(() => active.push(signal))};
  const first = api.preload([coinbase], controller.signal, assert.fail);
  const second = new AbortController();
  api.retainRows([coinbase], controller.signal, second.signal);
  controller.abort();
  const work = api.preload([coinbase], second.signal, assert.fail);
  assert.equal(reads, 1);
  release(null);
  await nextTurn();
  assert.equal(active.length, 1);
  const third = new AbortController();
  api.retainRows([coinbase], second.signal, third.signal);
  second.abort();
  const last = api.preload([coinbase], third.signal, assert.fail);
  assert.equal(active[0].aborted, false);
  third.abort();
  await Promise.all([first, work, last]);
  assert.equal(active[0].aborted, true);
  assert.equal(reads, 1);
});

test("a pending LBank file shared during a preparation yield can still be refreshed when finished", async () => {
  let time = 0, release;
  const {api, window, controller} = renderer(assert.fail, undefined, {
    Date: class extends Date { static now() { return time += 10; } },
  });
  window.scheduler = {yield: () => new Promise(resolve => { release = resolve; })};
  const rows = ["a", "b"].map(id => ({...coinbase, lbank_chart_key: "lb1-" + id, lbank_chart_pending: true}));
  const reads = [], prior = [], received = [];
  window.wirelogHosted = {signalChart: async key => { reads.push(key); return structuredClone(savedChart); }};
  const first = api.preloadLbank(rows, controller.signal, i => prior.push(i));
  await nextTurn();
  assert.deepEqual(prior, [0]);
  const next = new AbortController();
  api.retainRows([rows[1]], controller.signal, next.signal);
  controller.abort();
  const second = api.preloadLbank([rows[1]], next.signal, (_, data) => received.push(data.profitAt(86400500, 500)));
  release();
  await Promise.all([first, second]);
  assert.deepEqual(prior, [0]);
  assert.deepEqual(received, [0.25]);
  assert.deepEqual(reads, ["lb1-a", "lb1-b"]);
  window.scheduler = null;
  await api.preloadLbank([rows[1]], next.signal);
  assert.deepEqual(reads, ["lb1-a", "lb1-b", "lb1-b"]);
  next.abort();
});

test("a matching row from another repository cannot inherit an active chart request", async () => {
  const {api, window, controller} = renderer(assert.fail);
  const active = [];
  let repository = "owner/first";
  window.wirelogHosted = {chartScope: () => repository, signalChart: (_, signal) => {
    active.push(signal);
    return new Promise(() => {});
  }};
  const first = api.preload([coinbase], controller.signal);
  const next = new AbortController();
  repository = "owner/second";
  api.retainRows([coinbase], controller.signal, next.signal);
  controller.abort();
  const second = api.preload([coinbase], next.signal);
  assert.deepEqual(active.map(signal => signal.aborted), [true, false]);
  next.abort();
  await Promise.all([first, second]);
});

test("a hidden live primary file is released even when the same filter is restored later", async () => {
  const {api, window, controller} = renderer(assert.fail);
  let calls = 0;
  window.wirelogHosted = {signalChart: async () => ({...savedChart, encours: ++calls === 1})};
  await api.preload([coinbase], controller.signal);
  const hidden = new AbortController(), shown = new AbortController();
  api.retainRows([], controller.signal, hidden.signal);
  controller.abort();
  api.retainRows([coinbase], hidden.signal, shown.signal);
  hidden.abort();
  await api.preload([coinbase], shown.signal);
  assert.equal(calls, 2);
  shown.abort();
});

test("a hung chart releases its slot after bounded retries and a failed file can be reloaded in place", async () => {
  const timers = [];
  const {api, window, controller} = renderer(assert.fail, undefined, {
    AbortSignal: {any: signals => AbortSignal.any(signals), timeout(ms) {
      assert.equal(ms, 90000);
      const timer = new AbortController();
      timers.push(timer);
      return timer.signal;
    }},
    setTimeout: callback => setImmediate(callback),
  });
  const items = ["hung", "denied", "valid", "other"].map(key => ({...row, lbank_chart_key: "lb1-" + key}));
  const reads = [], reports = [];
  window.wirelogHosted = {signalChart: async key => {
    reads.push(key);
    if (key === "lb1-hung") return new Promise(() => {});
    if (key === "lb1-denied") throw Object.assign(new Error("Access denied"), {status: 403});
    return structuredClone(savedChart);
  }};
  const work = api.preloadLbank(items, controller.signal, (i, measurement, failed) => { reports[i] = failed; });
  await nextTurn();
  assert.equal(reads.filter(k => k === "lb1-denied").length, 1);
  assert.equal(reports[1], true);
  assert.equal(reports[2], false);
  assert.equal(reports[3], false);
  for (let i = 0; i < 3; i++) {
    (i ? timers.at(-1) : timers[0]).abort();
    await nextTurn();
    await nextTurn();
  }
  await work;
  assert.deepEqual(reports, [true, true, false, false]);
  assert.equal(reads.filter(k => k === "lb1-hung").length, 3);
  window.wirelogHosted.signalChart = async () => structuredClone(savedChart);
  await api.preloadLbank([items[0]], controller.signal, (i, measurement, failed) => { reports[i] = failed; });
  assert.equal(reports[0], false);
  controller.abort();
});

test("a failed LBank decode does not cache the broken file across a retry", async () => {
  const {api, window, controller} = renderer(assert.fail);
  const item = {...row, detected_at: row.timestamp, lbank_chart_key: "lb1-retry"};
  const doc = {us: Date.parse(row.timestamp) * 1000, venue: "lbank_spot",
    mk: {q: 1, tr: {t: [-1000, 1000, 99000], p: [100, 0, 25]}}};
  let requests = 0;
  window.wirelogHosted = {signalChart: async () => ++requests === 1 ? {...doc, mk: {}} : doc};
  const results = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    await api.preloadLbank([item], controller.signal, (_, data, failed) => results.push({data, failed}));
  }
  assert.equal(requests, 2);
  assert.equal(results[0].failed, true);
  assert.equal(results[1].data.profitAt(99), 0.25);
  controller.abort();
});

test("the archive queue prioritizes a clicked row even when both download queues are busy", async () => {
  const rows = ["a", "b", "c", "d", "e"].map(id => ({...coinbase, chart_key: "cb1-" + id}));
  const network = [], reads = [];
  const {api, window, controller, container} = renderer(() => new Promise(resolve => network.push(resolve)));
  window.wirelogHosted = {signalChart: key => new Promise(resolve => reads.push({
    key, finish: () => resolve(structuredClone(savedChart)),
  }))};
  const background = api.preload(["A", "B", "C"].map(ticker => ({...row, ticker})), controller.signal);
  const saved = api.preload(rows, controller.signal);
  await nextTurn();
  assert.equal(network.length, 3);
  assert.equal(reads.length, 3);
  const mounted = api.mount(container, rows[4], controller.signal);
  reads[0].finish();
  await nextTurn();
  assert.equal(reads[3].key, "cb1-e");
  reads[3].finish();
  await mounted;
  assert.match(container.child.srcdoc, /86400000000/);
  controller.abort();
  for (const read of reads) read.finish();
  for (const resolve of network) resolve(Response.json({}));
  await Promise.all([background, saved]);
});

test("retries failed chart data and picks up a newly published chart on refresh", async () => {
  let published = false, attempts = 0;
  const slug = chartSlug(row);
  const {api, controller, container, calls} = renderer(path => {
    assert.equal(path, "/charts/" + slug + ".json");
    if (!published) return new Response(null, {status: 404});
    attempts++;
    if (attempts === 1) return new Response(null, {status: 503});
    if (attempts === 2) return new Response('{"stats":');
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
  let recovered;
  await api.preload([row], refresh.signal, (_, result) => { recovered = result; });
  assert.ok(recovered);
  await api.mount(container, row, refresh.signal);
  assert.equal(container.dataset.chartRetry, undefined);
  assert.ok(container.child.srcdoc.includes('id="chart-data">{"tk":"SAPIEN"}</script>'));
  assert.equal(calls.filter(path => path.startsWith("/charts/")).length, 4);
});

test("loads a later row on demand when none of the first twenty have supported charts", async () => {
  const slug = chartSlug(row);
  const {api, controller, container, calls} = renderer(path =>
    Response.json({tk: row.ticker}));
  await api.preload(Array(20).fill({...row, exchange: "Coinbase"}), controller.signal);
  assert.deepEqual(calls, []);
  await api.mount(container, row, controller.signal);
  await api.mount(container, row, controller.signal);
  assert.deepEqual(calls, ["/charts/" + slug + ".json", "/project/static/signal-chart.html.txt"]);
  assert.ok(container.child.srcdoc.includes('id="chart-data">{"tk":"SAPIEN"}</script>'));
});
