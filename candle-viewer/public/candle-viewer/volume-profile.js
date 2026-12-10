// The viewer has OHLCV bars. Estimate volume at price by spreading each
// candle's quantity uniformly across its reported low–high range.
export function calculateVolumeProfile(candles, startTime, endTime, rowCount = 24) {
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || !Number.isSafeInteger(rowCount) || rowCount < 1) return null;
  const from = Math.min(startTime, endTime);
  const to = Math.max(startTime, endTime);
  const bars = [];
  let minimum = Infinity;
  let maximum = -Infinity;
  let totalVolume = 0;
  let volumeCandleCount = 0;
  for (const bar of candles) {
    if (!bar || !Number.isFinite(bar.time) || bar.time < from || bar.time > to) continue;
    if ([bar.volume, bar.low, bar.high, bar.open, bar.close].some(value => value == null || value === "")) continue;
    const volume = Number(bar.volume);
    const low = Number(bar.low);
    const high = Number(bar.high);
    const open = Number(bar.open);
    const close = Number(bar.close);
    if (volume < 0 || ![volume, low, high, open, close].every(Number.isFinite) || high < low) continue;
    volumeCandleCount++;
    if (volume === 0) continue;
    bars.push({ low, high, volume, side: close >= open ? "up" : "down" });
    minimum = Math.min(minimum, low);
    maximum = Math.max(maximum, high);
    totalVolume += volume;
  }
  if (!bars.length || !Number.isFinite(totalVolume)) return null;

  const span = maximum - minimum;
  const count = span === 0 ? 1 : rowCount;
  const boundary = index => index === count ? maximum : minimum + (index / count) * span;
  const rows = Array.from({ length: count }, (_, index) => ({
    low: boundary(index), high: boundary(index + 1), up: 0, down: 0, total: 0,
  }));
  const rowPosition = price => span === 0 ? 0 : (price - minimum) / span * count;
  for (const { low, high, volume, side } of bars) {
    const first = rowPosition(low);
    const last = rowPosition(high);
    const firstIndex = Math.min(count - 1, Math.floor(first));
    if (first === last) {
      rows[firstIndex][side] += volume;
      continue;
    }
    for (let index = firstIndex; index < Math.ceil(last); index++) {
      const overlap = Math.min(last, index + 1) - Math.max(first, index);
      rows[index][side] += volume * (overlap / (last - first));
    }
  }

  let pocIndex = 0;
  rows.forEach((row, index) => {
    row.total = row.up + row.down;
    if (row.total > rows[pocIndex].total) pocIndex = index;
  });
  const peak = rows[pocIndex];
  const { lowIndex, highIndex } = valueArea(rows, pocIndex, totalVolume * 0.70);
  return {
    rows, totalVolume, volumeCandleCount, maxVolume: peak.total, pocIndex, poc: peak.low + (peak.high - peak.low) / 2,
    valueAreaLowIndex: lowIndex, valueAreaHighIndex: highIndex,
    valueAreaLow: rows[lowIndex].low, valueAreaHigh: rows[highIndex].high,
  };
}

function valueArea(rows, pocIndex, target) {
  let lowIndex = pocIndex;
  let highIndex = pocIndex;
  let volume = rows[pocIndex].total;
  // Keep the POC and expand by whole adjacent rows up to the target.
  // Equal volumes favor the closer row, then the upper row.
  while (volume < target && (lowIndex > 0 || highIndex < rows.length - 1)) {
    const above = rows[highIndex + 1]?.total ?? -1;
    const below = rows[lowIndex - 1]?.total ?? -1;
    const takeAbove = above > below || (above === below && highIndex - pocIndex <= pocIndex - lowIndex);
    const nextVolume = volume + (takeAbove ? above : below);
    if (nextVolume > target + target * Number.EPSILON * 4) break;
    if (takeAbove) highIndex++;
    else lowIndex--;
    volume = nextVolume;
  }
  return { lowIndex, highIndex };
}
