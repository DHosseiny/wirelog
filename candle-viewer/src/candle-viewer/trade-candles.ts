import Big from "big.js";
import { AppError, candleBucketStart, type Candle } from "./candles.js";

export interface TimedTrade {
  timeMs: number;
  price: string;
  quantity: string | null;
}

export interface TradeCapture {
  trades: TimedTrade[];
  coveredTo?: number;
  snapshot?: true;
  unknownPair?: true;
  interrupted?: true;
  truncated?: true;
}

interface TradeCoverage {
  from: number;
  to: number;
  skipped?: ReadonlySet<number>;
}

function positiveDecimal(value: string): boolean {
  const amount = Number(value);
  return /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(amount) && amount > 0;
}

// Readers supply trades in exchange order for ties. Keep truncated trades only for explicitly marked 10s quotes.
export function aggregateSecondCandles(
  trades: readonly TimedTrade[], from: number, to: number, nowMs: number,
  width: 1 | 10 = 1, coverage: TradeCoverage = { from, to },
  capture?: TradeCapture,
): Candle[] {
  const bars = new Map<number, Candle>();
  if (capture) capture.coveredTo = coverage.to;
  const skippedBuckets = new Set(Array.from(coverage.skipped ?? [], second => candleBucketStart(second, width, from)));
  for (const trade of trades.toSorted((a, b) => a.timeMs - b.timeMs)) {
    const { timeMs, price, quantity } = trade;
    if (!Number.isSafeInteger(timeMs) || timeMs < 0) throw new AppError("Invalid LBank trade timestamp.");
    const time = Math.floor(timeMs / 1000);
    if (time < from || time > to || timeMs > nowMs) continue;
    if (width === 1 && (time < coverage.from || time > coverage.to || skippedBuckets.has(time))) continue;
    if (!positiveDecimal(price) || (quantity !== null && !positiveDecimal(quantity))) {
      throw new AppError("Invalid LBank trade price or quantity.");
    }
    // Signal charts also need the verified prints inside the selected window.
    if (width === 1) capture?.trades.push(trade);
    const bar = bars.get(time);
    if (!bar) {
      const start = candleBucketStart(time, width, from);
      const end = Math.min(start + width - 1, Math.floor(nowMs / 1000));
      const partial = width === 10 && (start < coverage.from || end > coverage.to || skippedBuckets.has(start));
      bars.set(time, { time, open: price, high: price, low: price, close: price, volume: quantity,
        complete: (time + 1) * 1000 <= nowMs, ...(partial && { partial: true }) });
    } else {
      const exactPrice = new Big(price);
      if (exactPrice.gt(bar.high)) bar.high = price;
      if (exactPrice.lt(bar.low)) bar.low = price;
      bar.close = price;
      bar.volume = bar.volume === null || quantity === null ? null : new Big(bar.volume).plus(quantity).toString();
    }
  }
  return [...bars.values()];
}
