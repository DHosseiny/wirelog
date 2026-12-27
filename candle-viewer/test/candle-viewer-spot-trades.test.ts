import assert from "node:assert/strict";
import test from "node:test";
import { getSpotTradeCandles } from "../src/candle-viewer/spot-trades.js";
import type { TradeCapture } from "../src/candle-viewer/trade-candles.js";

const from = 1_790_000_000;
const start = from * 1000;
const now = start + 90_000;
const symbol = "btc_usdt";
const trade = (offset: number, id = String(offset)) => ({ time: start + offset, price: "1.25", qty: "1", id });
const history = (data: unknown[], ts = now) => Response.json({ result: "true", error_code: 0, data, ts });
const unsupported = () => Response.json({ result: "false", error_code: 10008 });
const continuous = () => ({ anchor: from, through: from + 80, pagesLeft: 10, deadline: Infinity });

test("spot history uses exclusive ms cursor, preserves raw decimals, and leaves quiet seconds empty", async () => {
  const result = await getSpotTradeCandles(symbol, from, from + 2, now, async input => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://api.lbank.info/v2/supplement/trades.do");
    assert.deepEqual(Object.fromEntries(url.searchParams), { symbol, time: String(start - 1), size: "500" });
    return new Response(`{"result":"true","error_code":0,"ts":${now},"data":[
      {"id":"a","time":${start},"price":1.000000000000000001,"qty":0.000000000000000001},
      {"id":"b","time":${start + 2999},"price":2,"qty":4},{"id":"c","time":${start + 3000},"price":3,"qty":7}]}`);
  });
  assert.deepEqual(result.map(bar => [bar.time, bar.close, bar.volume]), [
    [from, "1.000000000000000001", "0.000000000000000001"], [from + 2, "2", "4"],
  ]);
});

test("spot pagination rereads a split millisecond once in exchange order", async () => {
  const prefix = Array.from({ length: 499 }, (_, i) => trade(i));
  const sameMs = [{ ...trade(500, "tie1"), price: "2" }, { ...trade(500, "tie2"), price: "3" }];
  const cursors: number[] = [];
  const result = await getSpotTradeCandles(symbol, from, from + 1, now, async input => {
    cursors.push(Number(new URL(String(input)).searchParams.get("time")));
    return history(cursors.length === 1 ? [...prefix, sameMs[0]] : [...sameMs, trade(1000)]);
  });
  assert.deepEqual(cursors, [start - 1, start + 499]);
  assert.deepEqual(result.map(bar => [bar.close, bar.volume]), [["3", "501"], ["1.25", "1"]]);
});

test("spot history and recent snapshots retain OHLC when any trade's quantity is unavailable", async () => {
  const rows = [
    { ...trade(1000), price: "4" }, { ...trade(1100), price: "3", qty: undefined },
    { ...trade(1200), price: "5", qty: null }, { ...trade(1300), price: "1" }, trade(2000),
  ];
  const native = [trade(0), ...rows, trade(3000)].reverse()
    .map(row => ({ timestamp: row.time, price: row.price, quantity: row.qty }));
  for (const pages of [[history(rows)], [unsupported(), Response.json({ code: 200, data: native })]]) {
    const result = await getSpotTradeCandles(symbol, from + 1, from + 2, now, async () => pages.shift()!);
    assert.deepEqual(result.map(bar => [bar.open, bar.high, bar.low, bar.close, bar.volume]), [
      ["4", "5", "1", "1", null], ["1.25", "1.25", "1.25", "1.25", "1"],
    ]);
  }
  for (const qty of [false, "bad", "-2", "0"]) {
    await assert.rejects(getSpotTradeCandles(symbol, from, from + 1, now,
      async () => history([{ ...trade(20), qty }])), /Invalid/);
  }
});

test("an overflowing millisecond cannot create a partial candle and later seconds remain available", async () => {
  const full = Array.from({ length: 500 }, (_, i) => trade(1500, `tie-${i}`));
  const pages = [history([trade(0), trade(1000), ...full.slice(0, 498)]), history(full), history([trade(2000)])];
  const result = await getSpotTradeCandles(symbol, from, from + 2, now, async () => pages.shift()!);
  assert.deepEqual(result.map(bar => bar.time), [from, from + 2]);
});

test("a continuous signal history stops before a millisecond that cannot be paged", async () => {
  const full = Array.from({ length: 500 }, (_, i) => trade(1500, `tie-${i}`));
  const pages = [history([trade(0), trade(1000), ...full.slice(0, 498)]), history(full)];
  const capture: TradeCapture = { trades: [] };
  const result = await getSpotTradeCandles(symbol, from, from + 2, now, async () => pages.shift()!, 1, capture, continuous());
  assert.equal(capture.truncated, true);
  assert.equal(capture.coveredTo, from);
  assert.deepEqual(result.map(bar => bar.time), [from]);
  assert.deepEqual(capture.trades.map(t => t.timeMs), [start]);
});

test("a recent-only market supplies its entire bounded snapshot on the initial signal probe", async () => {
  const native = [0, 1100, 64_500, 70_000].reverse().map(delta =>
    ({ timestamp: start + delta, price: "2.00", quantity: "1.0" }));
  const pages = [unsupported(), Response.json({ code: 200, data: native })];
  const capture: TradeCapture = { trades: [] };
  const result = await getSpotTradeCandles(symbol, from, from + 5, now, async () => pages.shift()!, 1, capture, continuous());
  assert.equal(capture.snapshot, true);
  assert.deepEqual(result.map(bar => bar.time), [from + 1, from + 64]);
});

test("continuous lookups retry only the failed cursor, keeping verified seconds if the page budget expires", async () => {
  for (const pagesLeft of [2, 3]) {
    const requests: number[] = [];
    const capture: TradeCapture = { trades: [] };
    const result = await getSpotTradeCandles(symbol, from, from + 5, now, async input => {
      requests.push(Number(new URL(String(input)).searchParams.get("time")) - start);
      if (requests.length === 1) return history(Array.from({ length: 500 }, (_, i) => trade(i * 5)));
      if (requests.length === 2) return new Response(null, { status: 503 });
      return history([trade(2495), trade(3000)]);
    }, 1, capture, { ...continuous(), pagesLeft });
    assert.deepEqual(requests, pagesLeft === 2 ? [-1, 2494] : [-1, 2494, 2494]);
    assert.deepEqual(result.map(c => c.time - from), pagesLeft === 2 ? [0, 1] : [0, 1, 2, 3]);
    assert.equal(capture.truncated, pagesLeft === 2 ? true : undefined);
  }
});

test("spot pagination has a finite budget and drops the unverified trailing second", async () => {
  let calls = 0;
  const result = await getSpotTradeCandles(symbol, from, from + 20, now, async input => {
    calls++;
    const first = Number(new URL(String(input)).searchParams.get("time")) + 1 - start;
    return history(Array.from({ length: 500 }, (_, i) => trade(first + i)));
  });
  assert.equal(calls, 8);
  assert.deepEqual(result.map(bar => [bar.time, bar.volume]), [[from, "1000"], [from + 1, "1000"], [from + 2, "1000"]]);
});

test("ten-second input retains an overflowing millisecond once and marks only its bucket partial", async () => {
  const ties = Array.from({ length: 500 }, (_, i) => trade(10_500, `tie-${i}`));
  const pages = [history([trade(8000), trade(10_000), ...ties.slice(0, 498)]), history(ties), history([trade(18_000)])];
  const result = await getSpotTradeCandles(symbol, from + 8, from + 27, now, async () => pages.shift()!, 10);
  assert.deepEqual(result.map(c => [c.time - from, c.volume, c.partial]), [[8, "1", true], [10, "501", true], [18, "1", undefined]]);
});

test("website-only spot pairs use complete seconds from the descending recent-trades snapshot", async () => {
  const native = (delta: number, price: string) => ({ timestamp: start + delta, price, quantity: "1.0" });
  const pages = [unsupported(), Response.json({ code: 200, data: [
    native(2250, "9"), native(1250, "3.00"), native(1250, "2.00"), native(550, "1"),
  ] })];
  const paths: string[] = [];
  const result = await getSpotTradeCandles(symbol, from, from + 2, now, async input => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("symbol"), symbol);
    paths.push(url.pathname);
    return pages.shift()!;
  });
  assert.deepEqual(paths, ["/v2/supplement/trades.do", "/lbk-api/spot-market-center/trade/list"]);
  assert.deepEqual(result.map(bar => [bar.time, bar.open, bar.close, bar.volume]), [[from + 1, "2.00", "3.00", "2"]]);
});

test("absent and quiet spot markets are empty while protocol errors remain errors", async () => {
  for (const pages of [[unsupported(), Response.json({ code: 50294 })], [history([])]]) {
    assert.deepEqual(await getSpotTradeCandles(symbol, from, from + 1, now, async () => pages.shift()!), []);
  }
  for (const response of [history([trade(20), trade(19)]), history([trade(20), trade(20)]),
    history([trade(-1)]), Response.json({ result: "false", error_code: 10003 })]) {
    await assert.rejects(getSpotTradeCandles(symbol, from, from + 1, now, async () => response), /LBank spot/);
  }
});
