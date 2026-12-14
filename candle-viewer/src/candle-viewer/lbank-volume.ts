import Big from "big.js";
import { AppError, candleBucketStart, INTERVAL_SECONDS, type CandleInterval } from "./candles.js";
import { aggregateSecondCandles, type TradeCapture } from "./trade-candles.js";

type Market = "spot" | "futures";

async function readRows(
  endpoint: "kline" | "trades", symbol: string, market: Market, limit: number,
  parameters: Record<string, string | number>, fetcher: typeof fetch,
): Promise<Record<string, unknown>[]> {
  const response = await fetcher(`https://openapi.lbank.com/api/v3/market/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json", "ex-timestamp": String(BigInt(Date.now()) * 1_000_000n) },
    body: JSON.stringify({ category: market === "spot" ? "spot" : "linear", symbol, limit, ...parameters }),
    signal: AbortSignal.timeout(5_000), redirect: "error",
  });
  if (!response.ok) throw new AppError(`LBank volume data returned HTTP ${response.status}.`);
  const body = await response.json();
  if (body?.code !== 200 || !Array.isArray(body.data?.list) || body.data.list.length > limit) {
    throw new AppError("Invalid LBank volume response.");
  }
  return body.data.list;
}

function timestamp(ms: unknown): number {
  if (typeof ms !== "string" || !/^\d+$/.test(ms) || !Number.isSafeInteger(Number(ms))) return NaN;
  return Number(ms);
}

function isQuantity(qty: unknown): qty is string {
  return typeof qty === "string" && qty.length <= 100 && /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(qty)
    && Number.isFinite(Number(qty));
}

async function recentTrades(symbol: string, market: Market, fetcher: typeof fetch) {
  const rows = await readRows("trades", symbol, market, 100, {}, fetcher);
  let previous = Infinity;
  const ids = new Set<string>();
  return rows.map(row => {
    const time = timestamp(row?.ts);
    if (!Number.isFinite(time) || time > previous || !isQuantity(row.size) || Number(row.size) <= 0) {
      throw new AppError("Invalid LBank volume trade.");
    }
    previous = time;
    // Futures supplies execution IDs. Some spot feeds leave them empty, even for distinct prints.
    if (typeof row.execId === "string" && row.execId) {
      if (ids.has(row.execId)) throw new AppError("LBank returned duplicate volume trades.");
      ids.add(row.execId);
    }
    return { timeMs: time, quantity: row.size, price: row.price };
  });
}

export async function readLbankFuturesPrints(
  symbol: string, from: number, to: number, now: number, fetcher: typeof fetch, capture: TradeCapture,
) {
  const trades = (await recentTrades(symbol, "futures", fetcher)).reverse().map(({ price, quantity, timeMs }) => {
    if (!isQuantity(price) || Number(price) <= 0) throw new AppError("Invalid LBank trade price.");
    return { timeMs, quantity, price };
  });
  if (!trades.length) return [];
  return aggregateSecondCandles(trades, from, to, now, 1, {
    from: Math.floor(trades[0]!.timeMs / 1000) + 1,
    to: Math.floor(trades.at(-1)!.timeMs / 1000) - 1,
  }, capture);
}

// LBank's public V3 kline qty is the base quantity (in contract bundle units for bundled futures).
export async function readLbankVolume(
  symbol: string, market: Market, interval: CandleInterval, from: number, to: number,
  now: number, fetcher: typeof fetch = fetch,
): Promise<Map<number, string>> {
  const volumes = new Map<number, string>();
  const width = INTERVAL_SECONDS[interval];
  if (interval === "1s" || interval === "10s") {
    const trades = await recentTrades(symbol, market, fetcher);
    if (!trades.length) return volumes;
    // The snapshot is newest first. Only the buckets strictly between its edge trades have proven coverage.
    const oldest = trades.at(-1)!.timeMs;
    const newest = Math.min(now, trades[0]!.timeMs);
    for (const { timeMs, quantity } of trades) {
      const start = candleBucketStart(Math.floor(timeMs / 1000), width, from);
      if (start < from || start > to || start * 1000 <= oldest || (start + width) * 1000 > newest) continue;
      volumes.set(start, new Big(volumes.get(start) ?? 0).plus(quantity).toString());
    }
    return volumes;
  }
  const first = Math.max(0, from);
  const last = Math.min(to, Math.floor(now / (width * 1000)) * width);
  if (first > last) return volumes;
  const limit = (last - first) / width + 1;
  if (!Number.isSafeInteger(limit) || limit > 1000) throw new AppError("Invalid LBank volume window.");

  // Both endpoints count backwards. Spot uses an exclusive end; futures includes the start timestamp.
  const boundary: Record<string, number> = market === "spot"
    ? { endTime: Math.min(now, (last + width) * 1000 - 1) }
    : { startTime: last * 1000 };
  const rows = await readRows("kline", symbol, market, limit, { interval, ...boundary }, fetcher);
  for (const row of rows) {
    const timeMs = timestamp(row?.timestamp);
    if (timeMs % (width * 1000) !== 0) continue;
    const time = timeMs / 1000;
    if (time < first || time > last || !isQuantity(row.qty)) continue;
    if (volumes.has(time)) throw new AppError("LBank returned duplicate volume timestamps.");
    volumes.set(time, row.qty);
  }
  return volumes;
}
