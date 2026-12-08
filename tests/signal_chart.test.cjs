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
    {exchange: "Robinhood", market: "Spot"}, {action: "Listing (roadmap)"}, {action: "Delisting"},
    {ticker: ""}, {ticker: "../abc"}, {ticker: "\u0301A"}, {ticker: ["SAPIEN"]},
    {timestamp: "2026-12-07"}, {timestamp: "2026-12-07T07:30:03"}, {timestamp: "2026-02-31T07:30:03Z"},
    {timestamp: "2026-12-07T07:30:03+99:99"}, {timestamp: null}, {exchange: "__proto__"},
  ]) assert.equal(chartSlug({...row, ...fields}), null);
  assert.equal(chartSlug(null), null);
  assert.equal(chartSlug({}), null);
});

test("mounts the matching chart in an isolated frame under a hosted project path", async () => {
  const window = new EventTarget();
  const controller = new AbortController();
  const frame = {contentWindow: {}, setAttribute(name, value) { this[name] = value; }};
  const container = {replaceChildren(child) { this.child = child; }};
  const template = readFileSync(join(__dirname, "../news_panel/static/signal-chart.html.txt"), "utf8");
  vm.runInNewContext(script, {
    URL, TextEncoder, window,
    document: {
      currentScript: {src: "https://example.test/project/static/signal-chart.js"},
      createElement(tag) { assert.equal(tag, "iframe"); return frame; },
    },
    fetch: async (url, {signal}) => {
      assert.equal(url.href, "https://example.test/project/static/signal-chart.html.txt");
      assert.equal(signal, controller.signal);
      return {ok: true, text: async () => template};
    },
  });
  await window.wirelogSignalChart.mount(container, row, controller.signal);
  assert.equal(container.child, frame);
  assert.match(frame.sandbox, /\ballow-scripts\b/);
  assert.doesNotMatch(frame.sandbox, /allow-same-origin/);
  assert.match(frame.srcdoc, /data-slug="upbit-spot-listing-sapien-2026-12-07"/);
  assert.ok(frame.srcdoc.includes(`data-sec="${Date.parse(row.timestamp) / 1000}"`));
  assert.doesNotMatch(frame.srcdoc, /\{\{(?:slug|seconds)\}\}/);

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
