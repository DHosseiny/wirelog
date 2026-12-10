import test from "node:test";
import assert from "node:assert/strict";

const source = new URL("../../public/candle-viewer/volume-profile.js", import.meta.url);
const { calculateVolumeProfile } = await import(source.href);

function candle(time: number, low: number, high: number, volume: number | null, down = false) {
  return {
    time, low: String(low), high: String(high), volume: volume === null ? null : String(volume),
    open: String(down ? high : low), close: String(down ? low : high),
  };
}

test("inclusive volume profile splits overlapping candles by price and direction in either time order", () => {
  const candles = [
    candle(0, 1, 200, 999), candle(1, 10, 12, 40), candle(2, 11, 14, 60, true),
    candle(3, 14, 14, 10), candle(4, 1, 200, 999),
  ];
  const profile = calculateVolumeProfile(candles.values(), 1, 3, 4);
  assert.deepEqual(calculateVolumeProfile(candles.values(), 3, 1, 4), profile);
  assert.deepEqual(profile.rows, [
    { low: 10, high: 11, up: 20, down: 0, total: 20 },
    { low: 11, high: 12, up: 20, down: 20, total: 40 },
    { low: 12, high: 13, up: 0, down: 20, total: 20 },
    { low: 13, high: 14, up: 10, down: 20, total: 30 },
  ]);
  assert.equal(profile.totalVolume, 110);
  assert.equal(profile.maxVolume, 40);
  assert.equal(profile.poc, 11.5);
  assert.equal(profile.valueAreaLow, 11);
  assert.equal(profile.valueAreaHigh, 13);
});

test("value area tie-breaks by distance to POC, then prefers the upper row", () => {
  const candles = [1, 1, 1, 3, 1, 1, 1, 1].map((v, i) => candle(i, i + 1, i + 2, v));
  const profile = calculateVolumeProfile(candles, 0, 7, 8);
  assert.equal(profile.pocIndex, 3);
  assert.equal(profile.valueAreaLowIndex, 1);
  assert.equal(profile.valueAreaHighIndex, 5);
});

test("a single-price candle occupies one row; missing and zero quantities contribute nothing", () => {
  const valid = candle(0, 0.000000001, 0.000000001, 2.5);
  const missing = [{ time: 1 }, candle(2, 3, 5, null), candle(3, 4, 8, 0)];
  const profile = calculateVolumeProfile([valid, ...missing], 0, 4);
  assert.equal(profile.rows.length, 1);
  assert.equal(profile.rows[0].up, 2.5);
  assert.equal(profile.valueAreaHigh, 1e-9);
  assert.equal(profile.valueAreaLow, profile.poc);
  assert.equal(profile.volumeCandleCount, 2);
  assert.deepEqual(calculateVolumeProfile([valid], 0, 0), { ...profile, volumeCandleCount: 1 });
  assert.equal(calculateVolumeProfile(missing, 1, 3), null);
});
