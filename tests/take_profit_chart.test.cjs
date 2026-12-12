const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

test("hover and keyboard expose every TP target, its summed profit and participating coins", () => {
  const script = readFileSync(join(__dirname, "../news_panel/static/signal-chart.js"), "utf8");
  const render = vm.runInNewContext(script + "\nrenderSignalTakeProfitChart", {
    URL, window: {}, document: {currentScript: {src: "http://localhost/static/signal-chart.js"}},
  });
  const bounds = () => ({left: 0.5, right: 101.5});
  const attributes = new Map();
  const plot = {getBoundingClientRect: bounds, setAttribute: (name, value) => attributes.set(name, value)};
  const marker = {style: {}};
  const cursor = {style: {}, firstElementChild: marker, getBoundingClientRect: bounds};
  const readout = {};
  const elements = {".profit-plot-area": plot, ".profit-cursor": cursor, ".profit-plot-readout": readout,
    ".profit-plot-scroll": {getBoundingClientRect: bounds, scrollLeft: 0}};
  const container = {querySelector: selector => elements[selector]};
  const points = Array.from({length: 101}, (_, target) => ({profit: target / 50, tradeCount: 2}));
  points[99] = {profit: null, tradeCount: 0};
  render(container, points);
  assert.match(container.innerHTML, /aria-valuemax="100"/);
  for (let target = 0; target <= 100; target++) {
    plot.onpointermove({clientX: target + 1});
    const profit = target === 99 ? "unavailable" : (target ? "+" : "") + (target * 2).toFixed(2) + "%";
    const text = `TP ${target}% · Total profit ${profit} · Coins ${points[target].tradeCount}`;
    assert.equal(readout.textContent, text);
    assert.equal(attributes.get("aria-valuetext"), text);
    assert.equal(marker.hidden, target === 99);
  }
  for (const [key, index] of [["Home", 0], ["ArrowRight", 1], ["End", 100], ["ArrowLeft", 99]]) {
    plot.onkeydown({key, preventDefault() {}});
    assert.equal(attributes.get("aria-valuenow"), index);
    assert.equal(cursor.style.left, index + "%");
  }
});
