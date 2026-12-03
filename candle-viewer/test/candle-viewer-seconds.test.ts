import test from "node:test";
import assert from "node:assert/strict";
import { aggregateTenSecondCandles, createCandleService, type Candle } from "../src/candle-viewer/candles.js";
import { aggregateSecondCandles } from "../src/candle-viewer/trade-candles.js";

test("one-second OHLCV uses millisecond boundaries, exchange order for ties and exact decimals", () => {
  const trade = (timeMs: number, price: string, quantity = "0.1") => ({ timeMs, price, quantity });
  const bars = aggregateSecondCandles([
    trade(999, "99"), trade(1999, "1.000000000000000002"), trade(1000, "1.000000000000000001"),
    trade(1999, "1", "0.200000000000000001"), trade(2000, "2"), trade(3000, "4"),
    trade(2400, "3"),
  ], 1, 3, 2300);
  assert.deepEqual(bars, [
    { time: 1, open: "1.000000000000000001", high: "1.000000000000000002", low: "1", close: "1", volume: "0.400000000000000001", complete: true },
    { time: 2, open: "2", high: "2", low: "2", close: "2", volume: "0.1", complete: false },
  ]);
});

const target = Date.parse("2026-11-27T03:01:08Z") / 1000;
const at = "2026-11-27T06:31:08";
const bar = (time: number): Candle => ({ time, open: "2", high: "2", low: "2", close: "2", volume: "0.5", complete: true });

function tradeService(spot: Candle[], futures: Candle[]) {
  const calls: string[] = [];
  const reader = (result: Candle[]) => async (symbol: string, from: number, to: number) => {
    calls.push(symbol);
    assert.deepEqual([from, to], [target - 19, target + 20]);
    return result;
  };
  const get = createCandleService(async () => Response.json({ code: 200, data: [{
    instrument: { instrumentID: "1000EXUSDT", baseCurrency: "1000EX", exchangeID: "Exchange" },
    futuresInstrumentExtend: { multiple: 1000, instrumentAlias: "1KEX" },
  }] }), () => (target + 60) * 1000, undefined, { windowSize: 40, secondTrades: { spot: reader(spot), futures: reader(futures) } });
  return { get, calls };
}

test("ten-second bars preserve exact chronological OHLCV, a single print and the forming bucket", () => {
  assert.deepEqual(aggregateTenSecondCandles([
    { ...bar(109), open: "3", high: "3.000000000000000002", low: "1.001", close: "1.2", volume: "0.2" },
    { ...bar(129), partial: true },
    { ...bar(101), open: "2.1", high: "3.000000000000000001", low: "0.99", volume: "0.100000000000000001" },
    bar(131),
  ], 129_500), [
    { time: 100, open: "2.1", high: "3.000000000000000002", low: "0.99", close: "1.2", volume: "0.300000000000000001", complete: true },
    { ...bar(120), complete: false, partial: true },
  ]);
});

test("ten-second lookup uses all 400 seconds including trades after the last bucket start", async () => {
  const get = createCandleService(async () => Response.json({ code: 200, data: [] }), () => (target + 209) * 1000, undefined, {
    windowSize: 40,
    secondTrades: {
      spot: async (symbol, start, end, _now, width) => {
        assert.deepEqual([symbol, start, end, width], ["ex_usdt", target - 190, target + 209, 10]);
        return [bar(start), bar(target - 1), bar(target), bar(target + 9), bar(target + 10), bar(end)];
      },
      futures: async () => assert.fail("selected spot bucket has a trade"),
    },
  });
  const w = await get("EX", at, "10s");
  assert.deepEqual([w.targetTime, w.from, w.to, w.market, w.targetAvailable], [target, target - 190, target + 200, "spot", true]);
  assert.deepEqual(w.candles.map(c => [c.time, c.volume, c.complete]), [
    [w.from, "0.5", true], [target - 10, "0.5", true], [target, "1", true], [target + 10, "0.5", true], [w.to, "0.5", false],
  ]);
  assert.equal(w.missingMinutes.length, 35);
});

test("ten-second lookup retries a truncated spot window at the selected bucket and keeps prior data on upstream errors", async () => {
  for (const retryFails of [true, false]) {
    const starts: number[] = [];
    const get = createCandleService(async () => Response.json({ code: 200, data: [{ instrument: {
      instrumentID: "EXUSDT", baseCurrency: "EX", exchangeID: "Exchange",
    } }] }), () => (target + 200) * 1000, undefined, { windowSize: 40, secondTrades: {
      spot: async (_symbol, start) => {
        starts.push(start);
        if (start < target) return [{ ...bar(start + 2), partial: true }];
        if (retryFails) throw Error("Request timeout");
        return [bar(target + 9)];
      },
      futures: async () => { throw Error("Futures snapshot unavailable"); },
    } });
    const w = await get("EX", at, "10s");
    assert.deepEqual(starts, [target - 190, target]);
    assert.equal(w.targetAvailable, !retryFails);
    assert.equal(w.market, "spot");
    assert.equal(w.candles[0]?.partial, true);
  }
});

test("one-second lookup prefers underlying spot, centers the exact second and leaves trade gaps empty", async () => {
  const { get, calls } = tradeService([bar(target)], []);
  const window = await get("1KEX", at, "1s");
  assert.deepEqual(calls, ["ex_usdt"]);
  assert.deepEqual([window.coin, window.market, window.symbol, window.multiplier], ["EX", "spot", "ex_usdt", 1]);
  assert.deepEqual([window.targetTime, window.targetAvailable, window.fallbackReason], [target, true, null]);
  assert.equal(window.missingMinutes.length, 39);
  assert.ok(window.missingMinutes.includes(target - 1));
});

test("one-second lookup can use a bundled futures target and keeps neighboring candles on one market", async () => {
  const { get, calls } = tradeService([bar(target - 1)], [bar(target)]);
  const window = await get("1000EX", at, "1s");
  assert.deepEqual(calls, ["ex_usdt", "1000EXUSDT"]);
  assert.deepEqual([window.market, window.symbol, window.multiplier, window.fallbackReason], ["futures", "1000EXUSDT", 1000, "no-spot-candle"]);
  assert.deepEqual(window.candles, [bar(target)]);
  const partial = await tradeService([bar(target - 1)], []).get("EX", at, "1s");
  assert.equal(partial.targetAvailable, false);
  assert.deepEqual(partial.candles, [bar(target - 1)]);
});
