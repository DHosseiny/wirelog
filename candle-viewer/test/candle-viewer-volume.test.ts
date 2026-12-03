import assert from "node:assert/strict";
import test from "node:test";
import { INTERVAL_SECONDS, type Candle, type CandleWindow } from "../src/candle-viewer/candles.js";
import { createViewerHistory } from "../src/candle-viewer/viewer-history.js";

const target = Date.parse("2026-11-09T10:19:00Z") / 1000;
const at = "2026-11-09T13:49";
const now = () => (target + 3600) * 1000;
const noVolume = async () => new Map<number, string>();
const noArchive = async () => undefined;

function candle(time: number, price: number, volume: string | null): Candle {
  return { time, open: String(price), high: String(price + 2), low: String(price - 1), close: String(price + 1), volume, complete: true };
}

function history(candles: Candle[], interval: "1m" | "1s" = "1m"): CandleWindow {
  const width = INTERVAL_SECONDS[interval];
  const times = Array.from({ length: 40 }, (_, i) => target + (i - 19) * width);
  const present = new Set(candles.map(bar => bar.time));
  return { coin: "SKY", symbol: "1000SKYUSDT", multiplier: 1000, market: "futures", interval, timeZone: "+03:30",
    from: times[0]!, to: times[39]!, targetTime: target, fetchedAt: new Date(now()).toISOString(), fallbackReason: null,
    targetAvailable: present.has(target), candles, missingMinutes: times.filter(time => !present.has(time)) };
}

test("single-source mode keeps missing volume and reported zero without calling another feed", async () => {
  const candles = [candle(target, 10, null), candle(target + 60, 11, "0")];
  let calls = 0;
  const fallback = async () => { calls++; return new Map([[target, "123"]]); };
  const get = createViewerHistory(async () => history(candles),
    async () => { calls++; return undefined; }, now, async () => { calls++; return []; }, fallback, fallback);
  const result = await get("SKY", at, "1m", "single");
  assert.equal(calls, 0);
  assert.deepEqual(result.candles, candles);
});

test("multiple sources preserve LBank prices, prefer native volume and mark exact Binance volumes as proxies", async () => {
  const candles = Array.from({ length: 23 }, (_, i) =>
    candle(target + (i - 17) * 60, 100 + i, i === 16 ? "0" : i >= 17 && i <= 19 ? null : "2"));
  const window = history(candles);
  const nativeCalls: string[][] = [];
  const binanceVolumes = new Map([[target, "1000"], [target + 60, "7500"], [target + 121, "8700"]]);
  const get = createViewerHistory(async () => window, noArchive, now,
    async (_coin, market) => market === "futures"
      ? Array.from(binanceVolumes, ([time, volume]) => candle(time, 999, volume)) : [],
    async (symbol, market, interval) => {
      nativeCalls.push([symbol, market, interval]);
      return new Map([[target - 60, "80"], [target, "3.5"], [target + 119, "99"]]);
    },
    async (_coin, market) => market === "futures" ? binanceVolumes : new Map());
  const result = await get("SKY", at, "1m", "multiple");
  assert.ok(nativeCalls.length);
  for (const call of nativeCalls) assert.deepEqual(call, ["1000SKYUSDT", "futures", "1m"]);
  const [zero, native, proxy, missing] = result.candles.slice(16, 20) as [Candle, Candle, Candle, Candle];
  assert.deepEqual(zero, candles[16]);
  assert.equal(native.volume, "3.5");
  assert.match(native.volumeSource ?? "", /LBank.*futures/i);
  assert.ok(!native.volumeProxy);
  assert.equal(proxy.volume, "7.5");
  assert.match(proxy.volumeSource ?? "", /Binance.*futures/i);
  assert.equal(proxy.volumeProxy, true);
  assert.equal(missing.volume, null);
  assert.deepEqual(result.candles.map(({ time, open, high, low, close }) => [time, open, high, low, close]),
    candles.map(({ time, open, high, low, close }) => [time, open, high, low, close]));
  assert.deepEqual(result.mfi.points.filter(point => point.time >= target && point.time <= target + 120).map(point => point.value),
    [100, null, null]);
});

for (const [venueId, market] of [["binance_spot", "spot"], ["binance_perp", "futures"]] as const) {
  test(`archived ${venueId} prices use the matching Binance market for volume and MFI`, async () => {
    const candles = Array.from({ length: 20 }, (_, i) => candle(target - 19 + i, 20 + i, i === 19 ? null : "2"));
    const archive = { venue: "Binance", venueId, symbol: "SKYUSDT", url: "https://cryptolisting.ws/listings/example/", candles };
    const get = createViewerHistory(async () => ({ ...history([], "1s"), multiplier: 1 }), async (_coin, from, to) => {
      if (to >= target) return archive;
      return { ...archive, venueId: market === "spot" ? "binance_perp" : "binance_spot",
        candles: Array.from({ length: to - from + 1 }, (_, i) => candle(from + i, 3 + i, "2")) };
    }, now,
      async (_coin, requestedMarket) => [candle(target, 123, requestedMarket === market ? "273" : "999")],
      noVolume, async (_coin, requestedMarket) => new Map([[target, requestedMarket === market ? "273" : "999"]]));
    const result = await get("SKY", at, "1s", "multiple");
    const bar = result.references?.[0]?.candles.find(point => point.time === target);
    assert.ok(bar);
    assert.equal(bar.close, "40");
    assert.equal(bar.volume, "273");
    assert.match(bar.volumeSource ?? "", new RegExp(`Binance.*${market}`, "i"));
    assert.ok(!bar.volumeProxy);
    assert.deepEqual(result.reference?.candles.at(-1), bar);
    assert.equal(result.mfi.points[0]?.value, null);
    assert.equal(result.mfi.points.find(point => point.time === target)?.value, 100);
  });
}
