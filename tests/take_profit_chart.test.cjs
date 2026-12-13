const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function plotFixture() {
  const script = readFileSync(join(__dirname, "../news_panel/static/signal-chart.js"), "utf8");
  const charts = vm.runInNewContext(script + "\n({renderSignalTakeProfitChart, renderSignalProfitChart})", {
    URL, window: {}, document: {currentScript: {src: "http://localhost/static/signal-chart.js"}},
  });
  const bounds = () => ({left: 0.5, right: 301.5});
  const attributes = new Map();
  const plot = {getBoundingClientRect: bounds, setAttribute: (name, value) => attributes.set(name, value)};
  const marker = {style: {}};
  const cursor = {style: {}, firstElementChild: marker, getBoundingClientRect: bounds};
  const readout = {};
  const elements = {".profit-plot-area": plot, ".profit-cursor": cursor, ".profit-plot-readout": readout,
    ".profit-plot-scroll": {getBoundingClientRect: bounds, scrollLeft: 0}};
  const container = {querySelector: selector => elements[selector]};
  return {...charts, container, plot, cursor, marker, readout, attributes};
}

test("hover and keyboard expose every TP target, its average profit and participating coins", () => {
  const {renderSignalTakeProfitChart, container, plot, cursor, marker, readout, attributes} = plotFixture();
  const points = Array.from({length: 301}, (_, target) => ({profit: target / 100, tradeCount: 2}));
  points[99] = {profit: null, tradeCount: 0};
  renderSignalTakeProfitChart(container, points);
  assert.match(container.innerHTML, /aria-valuemax="300"/);
  assert.match(container.innerHTML, />300%<\/span>/);
  for (let target = 0; target <= 300; target++) {
    plot.onpointermove({clientX: target + 1});
    const profit = target === 99 ? "unavailable" : (target ? "+" : "") + target.toFixed(2) + "%";
    const text = `TP ${target}% · Average profit ${profit} · Coins ${points[target].tradeCount}`;
    assert.equal(readout.textContent, text);
    assert.equal(attributes.get("aria-valuetext"), text);
    assert.equal(marker.hidden, target === 99);
  }
  for (const [key, index] of [["Home", 0], ["ArrowRight", 1], ["End", 300], ["ArrowLeft", 299]]) {
    plot.onkeydown({key, preventDefault() {}});
    assert.equal(attributes.get("aria-valuenow"), index);
    assert.equal(cursor.style.left, (100 * index / 300) + "%");
  }
});

test("a full-day exit chart fits the full window while preserving extremes, gaps and single-second selection", () => {
  const {renderSignalProfitChart, container, plot, readout} = plotFixture();
  const points = Array.from({length: 86401}, () => ({profit: 0, tradeCount: 1}));
  points[20].profit = 1;
  points[21].profit = -1;
  points[42] = points[44] = {profit: null, tradeCount: 0};
  points[86399].profit = 0.075;
  renderSignalProfitChart(container, points, 600);
  assert.match(container.innerHTML, /--profit-min-width:0px/);
  assert.match(container.innerHTML, />24:00:00<\/span>/);
  const path = container.innerHTML.match(/<path class="profit-line" d="([^"]+)"/)[1];
  assert.ok(path.match(/[LM]/g).length < 5000);
  assert.match(path, /L20 0\.000L21 100\.000/);
  assert.match(path, /L41 50\.000M43 50\.000h0M45 50\.000h0/);
  plot.onpointermove({clientX: 301});
  assert.match(readout.textContent, /24:00:00 after entry/);
  plot.onkeydown({key: "ArrowLeft", preventDefault() {}});
  assert.match(readout.textContent, /Profit \+7\.50% · Trades 1\/1 · 23:59:59 after entry/);

  renderSignalProfitChart(container, points.slice(0, 1201), 600);
  assert.match(container.innerHTML, /--profit-min-width:1201px/);
  assert.match(container.innerHTML, />20:00<\/span>/);
});
