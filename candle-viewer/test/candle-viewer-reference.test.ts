import test from "node:test";
import assert from "node:assert/strict";
import { AppError, type Candle, type CandleWindow } from "../src/candle-viewer/candles.js";
import { createViewerHistory } from "../src/candle-viewer/viewer-history.js";

const at = "2026-11-04T18:07:47";
const target = 1_793_803_067;
const now = () => (target + 30) * 1000;
const noBinance = async () => [];
const bar = (time: number, price: string): Candle => ({ time, open: price, high: price, low: price, close: price, volume: "361", complete: true });
const original: CandleWindow = {
  coin: "STONKBROKER", symbol: "stonkbroker_usdt", interval: "1s", market: "spot", multiplier: 1, targetTime: target,
  from: target - 19, to: target + 20, timeZone: "+03:30", candles: [bar(target, "0.007121")],
  missingMinutes: Array.from({ length: 40 }, (_, i) => target - 19 + i).filter(t => t !== target),
  targetAvailable: true, fetchedAt: new Date(now()).toISOString(), fallbackReason: null,
};
const source = { venue: "MEXC Spot", symbol: "STONKBROKERUSDT",
  url: "https://cryptolisting.ws/listings/robinhood-wallet-listing-stonkbroker-2026-11-04/",
  candles: [bar(target, "0.0072"), bar(target + 1, "0.0073")] };

test("LBank target candles keep their gaps in single-source mode and receive references in multiple-source mode", async () => {
  const calls: string[] = [];
  const get = createViewerHistory(async () => original, async (coin, from, to) => {
    calls.push("archive");
    assert.deepEqual([coin, from, to], [original.coin, original.from, original.to]);
    return source;
  }, now, async (_coin, market) => { calls.push(market); return []; });
  const { mfi, ...single } = await get(original.coin, at, "1s", "single");
  assert.deepEqual(single, original);
  assert.ok(mfi.points.every(point => point.value === null));
  assert.deepEqual(calls, []);
  const result = await get(original.coin, at, "1s", "multiple");
  assert.deepEqual(result.candles, original.candles);
  assert.deepEqual(result.reference, { ...source, candles: [source.candles[1]] });
  assert.deepEqual(result.missingMinutes, original.missingMinutes);
});

test("a single source with the selected candle supplies its full window, including overlapping candles", async () => {
  const lbank: CandleWindow = { ...original, symbol: "1000STONKBROKERUSDT", market: "futures", multiplier: 1000,
    candles: [bar(original.from, "1")], targetAvailable: false,
    missingMinutes: Array.from({ length: 39 }, (_, i) => original.from + i + 1) };
  const archive = { ...source, candles: [bar(original.to, "2")] };
  const futures = [bar(original.from, "3"), bar(target, "4"), bar(original.to, "5")];
  const calls: unknown[][] = [];
  const get = createViewerHistory(async () => lbank, async () => { calls.push(["archive"]); return archive; }, now,
    async (_coin, market, _interval, from, to) => {
      calls.push([market, from, to]);
      return futures.filter(candle => candle.time >= from && candle.time <= to);
    });
  const result = await get(original.coin, at, "1s", "single");
  assert.deepEqual(calls, [["archive"], ["futures", original.from, original.to],
    ["futures", original.from - 14, original.from - 1]]);
  assert.deepEqual([result.market, result.symbol, result.multiplier], [null, "STONKBROKERUSDT", 1]);
  assert.deepEqual(result.candles, []);
  assert.deepEqual(result.references?.map(ref => [ref.venue, ref.candles]), [["Binance Futures", futures]]);
  assert.deepEqual(result.reference?.candles ?? [], []);
  assert.equal(result.targetAvailable, false);
  assert.equal(result.missingMinutes.length, 40);
});

test("when no source has the selected candle, single-source mode retains only the first available history", async () => {
  const archive = { ...source, candles: [bar(target + 1, "2")] };
  const lbank = { ...original, candles: [bar(target - 1, "1")], targetAvailable: false,
    missingMinutes: original.missingMinutes.map(time => time === target - 1 ? target : time) };
  for (const lbankAvailable of [true, false]) {
    const get = createViewerHistory(async () => {
      if (lbankAvailable) return lbank;
      throw new AppError("LBank unavailable", 502);
    }, async () => archive, now, async () => [bar(target + 2, "3")]);
    const result = await get(original.coin, at, "1s", "single");
    if (lbankAvailable) {
      assert.deepEqual(result.candles, lbank.candles);
      assert.deepEqual(result.references ?? [], []);
      assert.deepEqual(result.reference?.candles ?? [], []);
    } else {
      assert.equal(result.lbankUnavailable, true);
      assert.deepEqual(result.candles, []);
      assert.deepEqual(result.references?.map(ref => [ref.venue, ref.candles]), [[archive.venue, archive.candles]]);
    }
  }
});

test("reference uses the displayed bundle size for price and quantity", async () => {
  const get = createViewerHistory(async () => ({ ...original, multiplier: 1000, market: "futures" }), async () => source, now, noBinance);
  const result = await get(original.coin, at, "1s");
  assert.equal(result.reference?.candles[0]?.close, "7.3");
  assert.equal(result.reference?.candles[0]?.volume, "0.361");
});

test("ten-second references fill only missing buckets, including the last nine seconds during an LBank outage", async () => {
  const start = target;
  const from = start - 190, to = start + 200;
  const current = () => (to + 20) * 1000;
  const reference = { ...source, candles: [bar(start, "3"), { ...bar(to, "4"), partial: true as const }] };
  const gaps = Array.from({ length: 40 }, (_, i) => from + i * 10);
  const window: CandleWindow = { ...original, from, to, interval: "10s", targetTime: start, candles: [bar(start, "2")],
    missingMinutes: gaps.filter(time => time !== start) };
  const reader = async (coin: string, first: number, last: number, nowMs: number, _fetcher?: typeof fetch, width?: number) => {
    assert.deepEqual([coin, first, last, nowMs, width], [original.coin, from, to + 9, current(), 10]);
    return reference;
  };
  const mixed = await createViewerHistory(async () => window, reader, current, noBinance)(original.coin, at, "10s");
  assert.deepEqual(mixed.candles, window.candles);
  assert.deepEqual(mixed.reference?.candles, [reference.candles[1]]);
  const outage = await createViewerHistory(async () => { throw new AppError("offline", 502); }, reader, current, noBinance)(original.coin, at, "10s");
  assert.equal(outage.lbankUnavailable, true);
  assert.deepEqual([outage.targetTime, outage.from, outage.to], [start, from, to]);
  assert.deepEqual(outage.missingMinutes, gaps);
  assert.deepEqual(outage.reference, reference);
});

test("a matching archive with no additional seconds keeps its link and adds no candles", async () => {
  const get = createViewerHistory(async () => original, async () => ({ ...source, candles: [source.candles[0]!] }), now, noBinance);
  const result = await get(original.coin, at, "1s");
  assert.equal(result.reference?.url, source.url);
  assert.deepEqual(result.reference?.candles, []);
});

test("longer intervals, complete windows and future-only gaps skip the archive", async () => {
  let calls = 0, binanceCalls = 0;
  const binance = async () => { binanceCalls++; return []; };
  for (const missingMinutes of [[], [target + 60]]) {
    const get = createViewerHistory(async () => ({ ...original, missingMinutes }), async () => { calls++; return source; }, now, binance);
    assert.equal((await get(original.coin, at, "1s")).reference, undefined);
  }
  assert.equal(binanceCalls, 0);
  const minute = createViewerHistory(async () => ({ ...original, interval: "1m" }), async () => { calls++; return source; }, now, noBinance);
  assert.equal((await minute(original.coin, at, "1m")).reference, undefined);
  assert.equal(calls, 0);
});

test("an unavailable archive leaves LBank data intact, and LBank outages require usable reference data", async () => {
  const archiveDown = async () => { throw new Error("offline"); };
  const primary = createViewerHistory(async () => original, archiveDown, now, noBinance);
  const { mfi, ...result } = await primary(original.coin, at, "1s");
  assert.deepEqual(result, original);
  assert.equal(mfi.points.length, 40);
  assert.ok(mfi.points.every(point => point.value === null));

  const err = new AppError("LBank timed out", 504);
  const lbankDown = async () => { throw err; };
  const get = createViewerHistory(lbankDown, async () => source, now, noBinance);
  const window = await get(original.coin, at, "1s");
  assert.equal(window.lbankUnavailable, true);
  assert.equal(window.market, null);
  assert.equal(window.targetTime, target);
  assert.deepEqual(window.candles, []);
  assert.deepEqual(window.reference, source);
  const neither = createViewerHistory(lbankDown, async () => ({ ...source, candles: [] }), now, noBinance);
  await assert.rejects(neither(original.coin, at, "1s"), error => error === err);
  let fallbackCalls = 0;
  const invalid = createViewerHistory(async () => { throw new AppError("bad input", 400); }, async () => { fallbackCalls++; return source; },
    now, async () => { fallbackCalls++; return []; });
  await assert.rejects(invalid(original.coin, at, "1s"), /bad input/);
  assert.equal(fallbackCalls, 0);
});

test("ten-second gaps are filled once, in archive, Binance Futures, then Binance Spot order", async () => {
  const start = target;
  const window: CandleWindow = { ...original, coin: "SKY", symbol: "1000SKYUSDT", multiplier: 1000, market: "futures", interval: "10s",
    targetTime: start, from: start - 190, to: start + 200, candles: [bar(start, "2")], missingMinutes: [start + 10, start + 20, start + 30] };
  const archive = { ...source, symbol: "SKYUSDT", candles: [bar(start, "2.1"), bar(start + 10, "0.003")] };
  const calls: unknown[][] = [];
  const get = createViewerHistory(async () => window, async () => archive, now, async (coin, market, interval, from, to, nowMs) => {
    calls.push([coin, market, interval, from, to, nowMs]);
    return market === "futures"
      ? [bar(start, "9"), bar(start + 10, "9"), bar(start + 20, "0.004"), bar(start + 40, "9")]
      : [bar(start + 20, "9"), bar(start + 30, "0.005")];
  });
  const result = await get("SKY", at, "10s");
  assert.deepEqual(calls, [
    ["SKY", "futures", "10s", start + 20, start + 30, now()],
    ["SKY", "spot", "10s", start + 30, start + 30, now()],
  ]);
  assert.deepEqual(result.candles, window.candles);
  assert.deepEqual(result.references?.map(ref => [
    ref.provider, ref.venue, ref.symbol, ref.candles.map(({ time, close, volume }) => [time, close, volume]),
  ]), [
    ["CryptoListing.ws", "MEXC Spot", "SKYUSDT", [[start + 10, "3", "0.361"]]],
    ["Binance", "Binance Futures", "SKYUSDT", [[start + 20, "4", "0.361"]]],
    ["Binance", "Binance Spot", "SKYUSDT", [[start + 30, "5", "0.361"]]],
  ]);
});

test("a futures candle filling the final empty second avoids a spot request", async () => {
  const calls: string[] = [];
  const get = createViewerHistory(async () => ({ ...original, missingMinutes: [target + 1] }), async () => undefined, now,
    async (_coin, market) => { calls.push(market); return [bar(target + 1, "0.01")]; });
  const result = await get(original.coin, at, "1s");
  assert.deepEqual(calls, ["futures"]);
  assert.deepEqual(result.references?.[0]?.candles, [bar(target + 1, "0.01")]);
});

test("a missing Binance Futures second falls back to Binance Spot", async () => {
  const calls: string[] = [];
  const spotBar = bar(target + 1, "0.01");
  const get = createViewerHistory(async () => ({ ...original, missingMinutes: [spotBar.time] }), async () => undefined, now,
    async (_coin, market) => { calls.push(market); return market === "futures" ? [] : [spotBar]; });
  const result = await get(original.coin, at, "1s");
  assert.deepEqual(calls, ["futures", "spot"]);
  assert.deepEqual(result.references?.map(ref => [ref.venue, ref.candles]), [["Binance Spot", [spotBar]]]);
});

test("Binance Spot recovers all wider intervals when LBank and Binance Futures are unavailable", async () => {
  for (const [interval, width] of [["1m", 60], ["5m", 300], ["15m", 900], ["1h", 3600]] as const) {
    const start = Math.floor(target / width) * width;
    const calls: unknown[][] = [];
    const get = createViewerHistory(async () => { throw new AppError("LBank unavailable", 502); },
      async () => { calls.push(["archive"]); return undefined; }, now, async (coin, market, selected, from, to) => {
        calls.push([coin, market, selected, from, to]);
        if (market === "futures") throw new Error("Futures unavailable");
        return [bar(start, "0.01")];
      });
    const result = await get("SKY", at, interval);
    const end = Math.floor(now() / 1000 / width) * width;
    assert.deepEqual(calls, [
      ["SKY", "futures", interval, start - 19 * width, end],
      ["SKY", "spot", interval, start - 19 * width, end],
    ]);
    assert.equal(result.lbankUnavailable, true);
    assert.deepEqual(result.references?.map(ref => [ref.venue, ref.candles]), [["Binance Spot", [bar(start, "0.01")]]]);
  }
});

test("MFI warms up on the selected market without changing the displayed window", async () => {
  const prices = (from: number, count: number) => Array.from({ length: count }, (_, i) =>
    bar(from + i, String(100 + from + i - original.from)));
  const visible = { ...original, candles: prices(original.from, 40), missingMinutes: [] };
  const requests: unknown[] = [];
  const get = createViewerHistory(async (_coin, query, _interval, market) => {
    requests.push([query, market]);
    if (typeof query === "string") return visible;
    return { ...visible, candles: prices(query.endTime - query.count + 1, query.count) };
  }, async () => undefined, now, noBinance);
  const result = await get(original.coin, at, "1s");
  assert.deepEqual(requests, [[at, undefined], [{ endTime: original.from - 1, count: 14 }, "spot"]]);
  assert.deepEqual(result.candles, visible.candles);
  assert.deepEqual(result.mfi, { period: 14, points: visible.candles.map(({ time }) => ({ time, value: 100 })) });
});

test("missing lookback history and source changes leave gaps in MFI while preserving candle data", async () => {
  const times = Array.from({ length: 40 }, (_, i) => original.from + i);
  const candles = times.map((time, i) => bar(time, String(50 - i)));
  const missingMinutes = times.slice(18);
  const get = createViewerHistory(async (_coin, query) => {
    if (typeof query !== "string") throw new AppError("Lookback unavailable");
    return { ...original, candles: candles.slice(0, 18), missingMinutes, targetAvailable: false };
  }, async () => ({ ...source, candles: candles.slice(18) }), now, noBinance);
  const result = await get(original.coin, at, "1s");
  assert.deepEqual(result.mfi.points.map(point => point.value), [
    ...Array(14).fill(null), ...Array(4).fill(0), ...Array(14).fill(null), ...Array(8).fill(0),
  ]);
  assert.deepEqual(result.reference?.candles, candles.slice(18));
});
