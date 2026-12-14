import Big from "big.js";
import { aggregateTenSecondCandles, candleBucketStart, type Candle } from "./candles.js";
import { aggregateSecondCandles, type TimedTrade } from "./trade-candles.js";

type RecordData = Record<string, unknown>;
const record = (value: unknown): RecordData | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordData : undefined;

/** CryptoListing's listing-chart.js stores each column as integer deltas from the previous row. */
function column(data: RecordData, key: string, length?: number): number[];
function column(data: RecordData, key: "v", length: number, optional: true): (number | null)[];
function column(data: RecordData, key: string, length?: number, optional = false): (number | null)[] {
  const deltas = data[key];
  if (optional && deltas == null) return Array<number | null>(length!).fill(null);
  if (!Array.isArray(deltas) || (length !== undefined && deltas.length !== length)) throw new Error("Invalid chart column");
  let sum: number | null = 0;
  return deltas.map(delta => {
    // Every later delta depends on the missing baseline.
    if (optional && delta === null) return sum = null;
    if (!Number.isSafeInteger(delta)) throw new Error("Invalid chart delta");
    if (sum !== null && !Number.isSafeInteger(sum += delta)) throw new Error("Invalid chart delta");
    return sum;
  });
}

function volumeUnit(data: RecordData): Big | null {
  if (data.ve == null) return null;
  if (typeof data.ve !== "number" || !Number.isSafeInteger(data.ve) || Math.abs(data.ve) > 18) throw new Error("Invalid chart volume scale");
  return new Big(10).pow(-data.ve);
}

function checkedBars(tier: RecordData | undefined, priceUnit: Big) {
  const bars = new Map<number, Omit<Candle, "complete" | "time">>();
  // The site's line renderer substitutes the close when OHLC columns are absent.
  if (!tier || ![tier.o, tier.h, tier.l].every(Array.isArray)) return { bars, offsets: [] };
  const seconds = column(tier, "s");
  const open = column(tier, "o", seconds.length), high = column(tier, "h", seconds.length);
  const low = column(tier, "l", seconds.length), close = column(tier, "c", seconds.length);
  const volumes = column(tier, "v", seconds.length, true);
  const quantityUnit = volumeUnit(tier);
  for (const [i, second] of seconds.entries()) {
    const o = open[i]!, h = high[i]!, l = low[i]!, c = close[i]!, v = volumes[i] ?? null;
    if ((i > 0 && second <= seconds[i - 1]!) || (v !== null && v < 0)) throw new Error("Invalid chart bar");
    if (v === 0) continue;
    if (l <= 0 || l > Math.min(o, c) || h < Math.max(o, c)) throw new Error("Invalid chart OHLC");
    bars.set(second, {
      open: priceUnit.times(o).toString(), high: priceUnit.times(h).toString(),
      low: priceUnit.times(l).toString(), close: priceUnit.times(c).toString(),
      volume: quantityUnit && v !== null ? quantityUnit.times(v).toString() : null,
    });
  }
  return { bars, offsets: seconds };
}

interface Tick { us: number; price: number; volume: number | null }

function tickVolume(prints: Tick[], unit: Big | null): string | null {
  if (!unit || !prints.length) return null;
  let sum = new Big(0);
  for (const tick of prints) {
    if (tick.volume === null) return null;
    sum = sum.plus(tick.volume);
  }
  return unit.times(sum).toString();
}

function tickGroups(ticks: RecordData | undefined, detectionUs: number): Map<number, Tick[]> {
  const groups = new Map<number, Tick[]>();
  if (!ticks) return groups;
  const offsets = column(ticks, "t");
  const prices = column(ticks, "p", offsets.length), volumes = column(ticks, "v", offsets.length, true);
  for (const [i, offset] of offsets.entries()) {
    const us = detectionUs + offset;
    const volume = volumes[i] ?? null;
    if (!Number.isSafeInteger(us) || us < 0 || (i > 0 && offset < offsets[i - 1]!) || prices[i]! <= 0 || (volume !== null && volume < 0)) {
      throw new Error("Invalid chart trade");
    }
    const second = Math.floor(us / 1_000_000);
    let group = groups.get(second);
    if (!group) groups.set(second, group = []);
    group.push({ us, price: prices[i]!, volume });
  }
  return groups;
}

function listingMarket(raw: unknown, coin: string) {
  const doc = record(raw), market = record(doc?.mk);
  if (!doc || !market || doc.tk !== coin || typeof doc.symbol !== "string" || market.y !== doc.symbol
    || ![`${coin}USDT`, `${coin}_USDT`, `${coin}-USDT`].includes(doc.symbol)
    || typeof doc.venue !== "string" || !doc.venue || market.v !== doc.venue
    || typeof doc.venueLabel !== "string" || !doc.venueLabel.trim()
    || typeof doc.us !== "number" || !Number.isSafeInteger(doc.us) || doc.us <= 0 || doc.t0 !== Math.floor(doc.us / 1000)
    || typeof market.q !== "number" || !Number.isFinite(market.q) || market.q <= 0) return undefined;
  return { market, venue: doc.venue, venueLabel: doc.venueLabel, symbol: doc.symbol, detectionUs: doc.us, scale: market.q };
}

/** Re-anchor a single archive's native observations without moving their time boundaries. */
export function decodeListingHistory(raw: unknown, coin: string, nowMs: number) {
  const source = listingMarket(raw, coin);
  if (!source) return;
  const { market, venue, venueLabel, symbol, detectionUs, scale } = source;
  try {
    const priceUnit = new Big(scale);
    const trades: TimedTrade[] = [];
    const ticks = record(market.tr);
    if (ticks && !market.trcut) {
      const quantityUnit = volumeUnit(ticks);
      for (const group of tickGroups(ticks, detectionUs).values()) {
        for (const tick of group) {
          if (tick.volume === 0 || tick.us > nowMs * 1000) continue;
          trades.push({ timeMs: tick.us / 1000, price: priceUnit.times(tick.price).toString(),
            quantity: quantityUnit && tick.volume !== null ? quantityUnit.times(tick.volume).toString() : null });
        }
      }
    }
    function bars(key: string, step: number) {
      const result: Candle[] = [];
      for (const [offset, bar] of checkedBars(record(market[key]), priceUnit).bars) {
        const time = detectionUs / 1_000_000 + offset;
        if ((time + step) * 1000 <= nowMs) result.push({ ...bar, time, complete: true });
      }
      return result;
    }
    let seconds = bars("a", 1);
    if (!seconds.length && trades.length) {
      // Some archives contain only prints. Keep their original microseconds for
      // the trade views and group by second for the renderer's candle views.
      const prints = trades.map(t => ({ ...t, timeMs: Math.floor(t.timeMs) }));
      seconds = aggregateSecondCandles(prints, 0, Math.floor(nowMs / 1000), nowMs).filter(bar => bar.complete);
    }
    return { venue, venueLabel, symbol, trades, seconds, tens: bars("b", 10), minutes: bars("d", 60) };
  } catch { return; }
}

export function decodeListingChart(raw: unknown, coin: string, from: number, to: number, nowMs: number, width: 1 | 10 = 1):
  { venue: string; symbol: string; candles: Candle[] } | undefined {
  const source = listingMarket(raw, coin);
  if (!source) return;
  const { market, venueLabel: venue, symbol, detectionUs, scale } = source;
  const candles: Candle[] = [];
  try {
    const priceUnit = new Big(scale);
    const { bars, offsets } = checkedBars(record(market.a), priceUnit);
    const ticks = record(market.tr);
    const groups = tickGroups(ticks, detectionUs), seconds = [...groups.keys()];
    const quantityUnit = ticks ? volumeUnit(ticks) : null;
    const wholeSecondPrints = [...groups.values()].every(group => group.every(tick => tick.us % 1_000_000 === 0));
    const nowUs = nowMs * 1000;
    const lastClosed = Math.min(to, Math.floor(nowMs / 1000) - 1);
    const captureStart = detectionUs - 1_000_000, captureEnd = detectionUs + 10_000_000;
    const truncated = market.trcut === 1 || market.trcut === true;
    const cutTicks = width === 10 && truncated;
    const tickStart = cutTicks ? Infinity : Math.max(captureStart, ((seconds[0] ?? Infinity) + 1) * 1_000_000);
    const tickEnd = cutTicks ? -Infinity : Math.min(captureEnd, (seconds.at(-1) ?? -Infinity) * 1_000_000);
    const bucketStart = (us: number) => candleBucketStart(us, width * 1_000_000, from * 1_000_000) / 1_000_000;
    const includedOffsets = new Set<number>();
    const partial = new Set<number>();
    for (const [offset, bar] of bars) {
      const start = detectionUs + offset * 1_000_000, end = start + 1_000_000;
      if (end <= from * 1_000_000 || start >= (to + 1) * 1_000_000 || start > nowUs) continue;
      const firstBucket = bucketStart(start), lastBucket = bucketStart(end - 1);
      if (firstBucket === lastBucket && end <= nowUs) {
        // A fractional relative second may fit inside one selected interval. Keep its exact start for ordering.
        let volume = bar.volume;
        if (volume === null && !truncated && start >= tickStart && end <= tickEnd) {
          const firstSecond = Math.floor(start / 1_000_000);
          const prints = [...groups.get(firstSecond) ?? [], ...groups.get(firstSecond + 1) ?? []];
          volume = tickVolume(prints.filter(tick => tick.us >= start && tick.us < end), quantityUnit);
        }
        candles.push({ time: start / 1_000_000, ...bar, volume, complete: true });
        includedOffsets.add(offset);
      } else if (width === 10) {
        // A relative OHLC straddling a boundary cannot be split without the actual trades on each side.
        for (let bucket = firstBucket; bucket <= lastBucket; bucket += width) {
          if (Math.max(start, bucket * 1_000_000) < tickStart || Math.min(end, nowUs, (bucket + width) * 1_000_000) > tickEnd) {
            partial.add(bucket);
          }
        }
      }
    }
    for (const [time, prints] of groups) {
      if (time < from || time > to) continue;
      const full = time * 1_000_000 >= tickStart && (time + 1) * 1_000_000 <= tickEnd && time <= lastClosed;
      if (width === 1 && !full) continue;
      // Keep observable edge trades in 10s bars and flag the clipped coverage below.
      const group = prints.filter(tick => !includedOffsets.has(Math.floor((tick.us - detectionUs) / 1_000_000))
        && (width === 1 || (tick.volume !== 0 && tick.us >= captureStart && tick.us <= captureEnd && tick.us <= nowUs)));
      if (!group.length) continue;
      const open = group[0]!, close = group.at(-1)!;
      if (cutTicks) partial.add(bucketStart(open.us));
      const bar = bars.get(Math.floor((open.us - detectionUs) / 1_000_000));
      let high = open.price, low = open.price;
      for (const tick of group) {
        high = Math.max(high, tick.price); low = Math.min(low, tick.price);
      }
      const highPrice = priceUnit.times(high).toString(), lowPrice = priceUnit.times(low).toString();
      // With whole-second timestamps, one relative bucket holds exactly one UTC second.
      // The original OHLC preserves the exchange's open and close when several trades have the same timestamp.
      if (full && wholeSecondPrints && bar && bar.high === highPrice && bar.low === lowPrice) {
        candles.push({ time, ...bar, volume: bar.volume ?? (truncated ? null : tickVolume(group, quantityUnit)), complete: true });
        continue;
      }
      if (group.some(tick => tick.volume === 0 || (tick.us === open.us && tick.price !== open.price)
        || (tick.us === close.us && tick.price !== close.price))) {
        partial.add(bucketStart(open.us));
        continue;
      }
      candles.push({ time: width === 1 ? time : open.us / 1_000_000, open: priceUnit.times(open.price).toString(), high: highPrice,
        low: lowPrice, close: priceUnit.times(close.price).toString(),
        volume: tickVolume(group, quantityUnit), complete: time <= lastClosed });
    }
    if (width === 10) {
      // Relative OHLC coverage ends on the last closed relative second, even for a still-forming UTC candle.
      const tierStart = detectionUs + (offsets[0] ?? Infinity) * 1_000_000;
      const tierEnd = detectionUs + Math.min((offsets.at(-1) ?? -Infinity) + 1, Math.floor((nowUs - detectionUs) / 1_000_000)) * 1_000_000;
      const ranges = [[tierStart, tierEnd], [tickStart, tickEnd]] as [number, number][];
      ranges.sort(([a], [b]) => a - b);
      const buckets = aggregateTenSecondCandles(candles, nowMs, from);
      for (const bucket of buckets) {
        let coveredUntil = bucket.time * 1_000_000;
        for (const [start, end] of ranges) if (start <= coveredUntil) coveredUntil = Math.max(coveredUntil, end);
        if (partial.has(bucket.time) || coveredUntil < Math.min((bucket.time + 10) * 1_000_000, nowUs)) bucket.partial = true;
      }
      return { venue, symbol, candles: buckets };
    }
    return { venue, symbol, candles: candles.sort((a, b) => a.time - b.time) };
  } catch {
    return undefined;
  }
}
