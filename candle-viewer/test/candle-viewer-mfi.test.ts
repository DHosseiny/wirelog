import assert from "node:assert/strict";
import test from "node:test";
import type { Candle } from "../src/candle-viewer/candles.js";
import { calculateMfi, MFI_PERIOD } from "../src/candle-viewer/mfi.js";

function bar(time: number, close: string, volume = "1", high = close, low = close): Candle {
  return { time, open: close, close, high, low, volume, complete: true };
}

test("MFI weights typical price by volume, ignores ties and rolls the oldest flow out", () => {
  const candles = [
    bar(0, "10", "20", "12", "8"),
    bar(1, "10", "2", "16", "10"), // HLC3 12, positive flow 24
    bar(2, "10", "3", "11", "9"),  // HLC3 10, negative flow 30
    bar(3, "10", "80", "12", "8"), // HLC3 10, zero directional flow
    bar(4, "10", "6", "15", "8"),  // HLC3 11, positive flow 66
    bar(5, "10", "11", "13", "7"), // HLC3 10, negative flow 110
  ];
  assert.deepEqual(calculateMfi(candles, 3), [null, null, null, 100 * 24 / 54, 68.75, 37.5]);
});

test("default MFI first becomes available on the fifteenth consecutive candle", () => {
  const rising = Array.from({ length: 15 }, (_, i) => bar(i, String(i + 1)));
  assert.equal(MFI_PERIOD, 14);
  assert.deepEqual(calculateMfi(rising), [...Array(14).fill(null), 100]);
  assert.equal(calculateMfi(rising.map((candle, i) => bar(candle.time, String(15 - i)))).at(-1), 0);
});

test("gaps and truncated candles require a new warm-up, and forming candles can give a reading", () => {
  const candles = [
    bar(0, "1"), bar(1, "2"), bar(2, "3"), null,
    bar(4, "1"), bar(5, "2"), { ...bar(6, "3"), partial: true as const },
    bar(7, "1"), bar(8, "2"), { ...bar(9, "3"), complete: false },
  ];
  assert.deepEqual(calculateMfi(candles, 2), [null, null, 100, null, null, null, null, null, null, 100]);
});

test("zero volume and unchanged typical prices give no reading when both flow sums are zero", () => {
  const candles = [bar(0, "100"), bar(1, "102", "0"), bar(2, "102", "20"), bar(3, "101")];
  assert.deepEqual(calculateMfi(candles, 2), [null, null, null, 0]);
});

test("unknown volume breaks the weighted window while its price anchors the next window", () => {
  const candles = [bar(0, "1"), bar(1, "2"), bar(2, "3"), { ...bar(3, "4"), volume: null }, bar(4, "5"), bar(5, "6")];
  assert.deepEqual(calculateMfi(candles, 2), [null, null, 100, null, null, 100]);
});

test("subtle moves in tiny decimal prices retain their direction and volume weighting", () => {
  const candles = [bar(0, "1e-150"), bar(1, "1.0000000000000000000001e-150", "1e-200"), bar(2, "1e-150", "3e-200")];
  assert.deepEqual(calculateMfi(candles, 1), [null, 100, 0]);
  assert.deepEqual(calculateMfi(candles, 2), [null, null, 25]);
});

test("MFI requires a positive integer lookback", () => {
  for (const period of [0, -1, 0.5, Infinity]) assert.throws(() => calculateMfi([], period), RangeError);
});
