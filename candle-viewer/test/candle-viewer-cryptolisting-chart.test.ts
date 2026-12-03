import assert from "node:assert/strict";
import test from "node:test";
import { decodeListingChart } from "../src/candle-viewer/cryptolisting-chart.js";

const T = 1_793_803_063;
function chart(mk: Record<string, unknown>, fractionUs = 598_412) {
  return {
    us: T * 1_000_000 + fractionUs, t0: T * 1000 + Math.floor(fractionUs / 1000),
    tk: "ABC", venue: "mexc_spot", venueLabel: "MEXC Spot", symbol: "ABCUSDT",
    mk: { v: "mexc_spot", y: "ABCUSDT", q: 0.001, ...mk },
  };
}
const read = (data: unknown, from = T - 4, to = T + 20) => decodeListingChart(data, "ABC", from, to, (T + 60) * 1000);
const ticks = { t: [-598_412, 1_000_000, 0, 0, 2_000_000], p: [100, 1, 1, 1, 3], v: [2, 8, -1, -1, 2], ve: 1 };

test("whole-second venue prints locate the relative OHLC bucket on the correct UTC second", () => {
  const data = chart({ tr: ticks, a: { s: [0, 8], o: [102, 5], h: [103, 4], l: [101, 6], c: [101, 6], v: [27, 20], ve: 1 } });
  assert.deepEqual(read(data), {
    venue: "MEXC Spot", symbol: "ABCUSDT", candles: [
      { time: T + 1, open: "0.102", high: "0.103", low: "0.101", close: "0.101", volume: "2.7", complete: true },
    ],
  });
});

test("sub-second prints crossing a fractional detection boundary are grouped on UTC seconds", () => {
  const data = chart({ tr: { t: [-530_000, 1_450_000, 240_000, 1_300_000], p: [10, 1, 3, 4], v: [2, 1, 2, -1], ve: 2 } });
  assert.deepEqual(read(data)?.candles, [
    { time: T + 1, open: "0.011", high: "0.014", low: "0.011", close: "0.014", volume: "0.08", complete: true },
  ]);
  assert.deepEqual(read(data, T + 2)?.candles, []);
});

test("tied prices with no matching OHLC and truncated snapshot edges cannot create candles", () => {
  assert.deepEqual(read(chart({ tr: ticks }))?.candles, []);
  const mismatch = { s: [0], o: [100], c: [103], v: [27], ve: 1, h: [105], l: [100] };
  assert.deepEqual(read(chart({ tr: ticks, a: mismatch }))?.candles, []);
});

test("exactly aligned one-second OHLC works without trades, excluding zero volume and coarser tiers", () => {
  const tier = { s: [-2, 1], o: [20, 5], h: [23, 4], l: [18, 5], c: [21, 4], v: [100, -100], ve: 1 };
  assert.deepEqual(read(chart({ a: tier, b: tier, d: tier }, 0))?.candles, [
    { time: T - 2, open: "0.02", high: "0.023", low: "0.018", close: "0.021", volume: "10", complete: true },
  ]);
  assert.deepEqual(read(chart({ a: tier }))?.candles, []);
  assert.deepEqual(read(chart({ b: tier, c: tier, d: tier }, 0))?.candles, []);
  assert.deepEqual(read(chart({ a: { ...tier, h: undefined } }, 0))?.candles, []);
});

test("archive OHLC survives a missing volume column, missing scale or broken volume delta chain", () => {
  const tier = { s: [0, 1, 1], o: [10, 4, 5], h: [12, 4, 5], l: [9, 4, 5], c: [11, 4, 5] };
  const volumes = (fields: Record<string, unknown>) => read(chart({ a: { ...tier, ...fields } }, 0))?.candles
    .map(bar => [bar.close, bar.volume]);
  assert.deepEqual(volumes({}), [["0.011", null], ["0.015", null], ["0.02", null]]);
  assert.deepEqual(volumes({ v: [0, 2, 1] }), [["0.015", null], ["0.02", null]]);
  assert.deepEqual(volumes({ ve: 0, v: [4, null, 2] }), [["0.011", "4"], ["0.015", null], ["0.02", null]]);
  assert.equal(volumes({ ve: 1, v: [4, "bad", 2] }), undefined);
  assert.equal(volumes({ ve: 50, v: [4, 0, 2] }), undefined);
});

test("an archive OHLC missing volume uses matching complete trades only", () => {
  const a = { s: [1], o: [101], h: [103], l: [101], c: [103] };
  const tr = { t: [1000, 1_000_000, 10_000, 1_000_000], p: [100, 1, 2, 2], v: [1, 1, 3, 5], ve: 1 };
  assert.equal(read(chart({ a, tr }, 0))?.candles[0]?.volume, "0.7");
  assert.equal(read(chart({ a, tr, trcut: 1 }, 0))?.candles[0]?.volume, null);
  assert.equal(read(chart({ a, tr: { ...tr, v: undefined } }, 0))?.candles[0]?.volume, null);
});

test("archive prints without quantities still provide prices inside the captured trade span", () => {
  const tr = { t: [-530_000, 1_450_000, 240_000, 1_300_000], p: [10, 1, 3, 4] };
  assert.deepEqual(read(chart({ tr }))?.candles, [
    { time: T + 1, open: "0.011", high: "0.014", low: "0.011", close: "0.014", volume: null, complete: true },
  ]);
});

test("a lone archive trade at a capture edge produces a partial ten-second candle", () => {
  const data = chart({ tr: { t: [0], p: [135], v: [7], ve: 1 } });
  const bucket = Math.floor(T / 10) * 10;
  assert.deepEqual(read(data)?.candles, []);
  assert.deepEqual(decodeListingChart(data, "ABC", bucket, bucket + 9, (T + 60) * 1000, 10)?.candles, [
    { time: bucket, open: "0.135", high: "0.135", low: "0.135", close: "0.135", volume: "0.7", complete: true, partial: true },
  ]);
});

test("a forming archive bucket uses already seen prints and skips zero-quantity updates", () => {
  const bucket = T - 3;
  const data = chart({ a: { s: [0], o: [20], h: [30], l: [20], c: [30], v: [100], ve: 1 },
    tr: { t: [100_000, 0, 700_000], p: [20, 5, 5], v: [0, 12, 10], ve: 1 } }, 0);
  assert.deepEqual(decodeListingChart(data, "ABC", bucket, bucket + 9, T * 1000 + 200, 10)?.candles, [
    { time: bucket, open: "0.025", high: "0.025", low: "0.025", close: "0.025", volume: "1.2", complete: false, partial: true },
  ]);
});

test("aligned archive seconds cover sparse ten-second candles without fabricating volume in quiet seconds", () => {
  const bucket = T - 3;
  // Offsets −3 … +6 cover the entire bucket. Only its first and last seconds traded.
  const tier = { s: [-3, 6, 3], o: [25, 0, -3], h: [30, 0, -4], l: [20, 0, -3], c: [23, 0, -4], v: [42, -42, 18], ve: 1 };
  const data = chart({ a: tier }, 0);
  assert.deepEqual(decodeListingChart(data, "ABC", bucket, bucket + 19, (T + 60) * 1000, 10)?.candles, [
    { time: bucket, open: "0.025", high: "0.03", low: "0.017", close: "0.019", volume: "6", complete: true },
  ]);
});

test("fractional archive OHLC inside a ten-second bucket is used once; exact trades can locate a straddling bar", () => {
  const bucket = T - 3;
  // The first OHLC is at :03.598412. The second is at :09.598412 and straddles :10.
  const tier = { s: [0, 6], o: [25, 5], h: [28, 4], l: [20, 10], c: [27, 5], v: [10, 10], ve: 0 };
  const ticks = { t: [1, 6_100_000, 600_000], p: [27, 3, 2], v: [1, 5, 5], ve: 0 };
  const result = decodeListingChart(chart({ a: tier, tr: ticks }), "ABC", bucket, bucket + 19, (T + 60) * 1000, 10);
  assert.deepEqual(result?.candles, [
    { time: bucket, open: "0.025", high: "0.03", low: "0.02", close: "0.03", volume: "16", complete: true, partial: true },
    { time: bucket + 10, open: "0.032", high: "0.032", low: "0.032", close: "0.032", volume: "11", complete: true, partial: true },
  ]);
  const noTrades = decodeListingChart(chart({ a: tier }), "ABC", bucket, bucket + 19, (T + 60) * 1000, 10);
  assert.deepEqual(noTrades?.candles, [
    { time: bucket, open: "0.025", high: "0.028", low: "0.02", close: "0.027", volume: "10", complete: true, partial: true },
  ]);
});

test("a fractional archive bar crossing the selected :08 boundary uses trades on the correct side", () => {
  const from = T - 5; // :58, ten seconds before the selected :08.
  const tier = { s: [3, 1, 1], o: [90, 10, 20], h: [90, 20, 10], l: [90, 10, 20], c: [90, 20, 10], v: [1, 9, -9], ve: 0 };
  // The middle relative bar covers :07.5 through :08.5. Its trades are at :07.999999 and :08.000000.
  const tr = { t: [4_499_999, 1], p: [100, 10], v: [3, 4], ve: 0 };
  const data = chart({ a: tier, tr }, 500_000);
  assert.deepEqual(decodeListingChart(data, "ABC", from, from + 19, (T + 60) * 1000, 10)?.candles, [
    { time: from, open: "0.09", high: "0.1", low: "0.09", close: "0.1", volume: "4", complete: true, partial: true },
    { time: from + 10, open: "0.11", high: "0.12", low: "0.11", close: "0.12", volume: "8", complete: true, partial: true },
  ]);
});

test("a trade capture marked as cut supplies partial prices unless the aggregate tier covers the bucket", () => {
  const bucket = T - 3;
  const data = { ...chart({ trcut: 1, tr: { t: [-1_000_000, 3_000_000, 8_000_000], p: [10, 1, 1], v: [2, 0, 0], ve: 0 } }, 0),
    us: bucket * 1_000_000, t0: bucket * 1000 };
  const decode = (raw: unknown) => decodeListingChart(raw, "ABC", bucket, bucket + 9, (T + 60) * 1000, 10)?.candles;
  assert.deepEqual(decode(data), [
    { time: bucket, open: "0.011", high: "0.011", low: "0.011", close: "0.011", volume: "2", complete: true, partial: true },
  ]);
  const tier = { s: [0, 2, 7], o: [10, 1, 0], h: [10, 1, 0], l: [10, 1, 0], c: [10, 1, 0], v: [0, 7, -7], ve: 0 };
  assert.deepEqual(decode({ ...data, mk: { ...data.mk, a: tier } }), [
    { time: bucket, open: "0.011", high: "0.011", low: "0.011", close: "0.011", volume: "7", complete: true },
  ]);
});

test("only matching unbundled USDT markets are accepted, with honest empty coverage", () => {
  const data = chart({});
  assert.deepEqual(read(data), { venue: "MEXC Spot", symbol: "ABCUSDT", candles: [] });
  for (const symbol of ["ABCUSD", "1000ABCUSDT", "KRW-ABC", "XYZUSDT"]) {
    assert.equal(read({ ...data, symbol, mk: { ...data.mk, y: symbol } }), undefined);
  }
  assert.equal(read({ ...data, tk: "XYZ" }), undefined);
  assert.equal(read({ ...data, mk: { ...data.mk, v: "other" } }), undefined);
  assert.equal(read({ ...data, mk: { ...data.mk, y: "WRONGUSDT" } }), undefined);
  assert.equal(read(chart({ tr: { ...ticks, p: [] } })), undefined);
});
