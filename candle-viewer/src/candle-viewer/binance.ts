import Big from "big.js";
import { aggregateTenSecondCandles, AppError, INTERVAL_SECONDS, type Candle, type CandleInterval } from "./candles.js";
import { aggregateSecondCandles, type TimedTrade, type TradeCapture } from "./trade-candles.js";

const SPOT_API = "https://data-api.binance.vision/api/v3";
const FUTURES_API = "https://fapi.binance.com/fapi/v1";
const PAGE_SIZE = 1000;
const MAX_TRADE_PAGES = 6;
const FUTURES_HISTORY_MS = 48 * 3600_000;

async function readRows(url: URL, fetcher: typeof fetch, signal: AbortSignal): Promise<unknown[]> {
  const response = await fetcher(url, { signal, redirect: "error" });
  if (!response.ok) {
    const error = await response.json().catch(() => undefined);
    if (response.status === 400 && error?.code === -1121) return [];
    throw new AppError(`Binance market data returned HTTP ${response.status}.`);
  }
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) throw new AppError("Invalid Binance market data response.");
  return rows;
}

function decimal(value: unknown, allowZero = false): string {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))
    || (!allowZero && Number(value) <= 0)) {
    throw new AppError("Invalid Binance price or quantity.");
  }
  return value;
}

async function readKlines(
  url: URL, interval: Exclude<CandleInterval, "10s">, startMs: number, endMs: number,
  nowMs: number, fetcher: typeof fetch, signal: AbortSignal, seen?: Set<number>,
): Promise<Candle[]> {
  const stepMs = INTERVAL_SECONDS[interval] * 1000;
  // The largest viewer request fits in one page of 400 one-second candles.
  const limit = Math.floor((endMs - startMs) / stepMs) + 1;
  url.searchParams.set("interval", interval);
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("startTime", String(startMs));
  url.searchParams.set("endTime", String(endMs));
  const bars: Candle[] = [];
  let previous = -1;
  for (const row of await readRows(url, fetcher, signal)) {
    if (!Array.isArray(row)) throw new AppError("Invalid Binance kline.");
    const [timeMs, o, h, l, c, v, closeMs, , count] = row;
    if (!Number.isSafeInteger(timeMs) || timeMs % stepMs !== 0 || closeMs !== timeMs + stepMs - 1
      || timeMs <= previous || !Number.isSafeInteger(count) || count < 0) throw new AppError("Invalid Binance kline.");
    previous = timeMs;
    if (timeMs < startMs || timeMs > endMs) continue;
    seen?.add(timeMs / 1000);
    if (count === 0) continue;
    const open = decimal(o), high = decimal(h), low = decimal(l), close = decimal(c);
    const volume = v == null || v === "" ? null : decimal(v, true);
    if (new Big(low).gt(open) || new Big(low).gt(close) || new Big(high).lt(open) || new Big(high).lt(close)) {
      throw new AppError("Invalid Binance kline price range.");
    }
    bars.push({ time: timeMs / 1000, open, high, low, close, volume, complete: closeMs < nowMs });
  }
  return bars;
}

export async function readBinanceTradeCandles(
  coin: string, market: "spot" | "futures", width: 1 | 10, startMs: number, endMs: number, nowMs: number,
  fetcher: typeof fetch = fetch, capture?: TradeCapture,
): Promise<Candle[]> {
  const availableStart = market === "spot" ? startMs : Math.max(startMs, nowMs - FUTURES_HISTORY_MS);
  if (availableStart > endMs) return [];
  const signal = AbortSignal.timeout(capture ? 12_000 : 5_000);
  const url = new URL((market === "spot" ? SPOT_API : FUTURES_API) + "/aggTrades");
  url.searchParams.set("symbol", coin.toUpperCase() + "USDT");
  url.searchParams.set("startTime", String(availableStart));
  url.searchParams.set("endTime", String(endMs));
  url.searchParams.set("limit", String(PAGE_SIZE));
  const trades: TimedTrade[] = [];
  let lastId = -1;
  let lastMs = -1;
  let coveredTo = Math.floor(endMs / 1000);
  for (let page = 0; page < MAX_TRADE_PAGES; page++) {
    // A full page may end partway through the same millisecond. Continue by trade ID.
    const rows = await readRows(url, fetcher, signal).catch(error => {
      if (page === 0) throw error;
      return undefined;
    });
    if (!rows) break;
    for (const item of rows) {
      if (!item || typeof item !== "object") throw new AppError("Invalid Binance aggregate trade.");
      const { a: id, T: timeMs, p, q } = item as Record<string, unknown>;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= lastId || typeof timeMs !== "number"
        || !Number.isSafeInteger(timeMs) || timeMs < lastMs || timeMs < availableStart) {
        throw new AppError("Invalid Binance aggregate trade order.");
      }
      lastId = id;
      lastMs = timeMs;
      if (timeMs > endMs) break;
      trades.push({ timeMs, price: decimal(p), quantity: q == null || q === "" ? null : decimal(q) });
    }
    if (rows.length < PAGE_SIZE || lastMs > endMs) {
      coveredTo = Math.floor(endMs / 1000);
      break;
    }
    coveredTo = Math.floor(lastMs / 1000) - 1;
    url.searchParams.delete("startTime");
    url.searchParams.delete("endTime");
    url.searchParams.set("fromId", String(lastId + 1));
  }
  return aggregateSecondCandles(trades, startMs / 1000, Math.floor(endMs / 1000), nowMs, width, {
    from: Math.ceil(availableStart / 1000), to: coveredTo,
  }, capture);
}

export async function readBinanceCandles(
  coin: string, market: "spot" | "futures", interval: CandleInterval, from: number, to: number,
  nowMs: number, fetcher: typeof fetch = fetch, timeoutMs = 5_000,
): Promise<Candle[]> {
  const startMs = Math.max(0, from * 1000);
  const endMs = Math.min(nowMs, (to + INTERVAL_SECONDS[interval]) * 1000 - 1);
  if (startMs > endMs) return [];
  const trades = market === "futures" && (interval === "1s" || interval === "10s");
  const api = market === "spot" ? SPOT_API : FUTURES_API;
  const url = new URL(api + "/klines");
  url.searchParams.set("symbol", coin.toUpperCase() + "USDT");
  const signal = AbortSignal.timeout(timeoutMs);
  const bars = trades
    ? await readBinanceTradeCandles(coin, market, interval === "1s" ? 1 : 10, startMs, endMs, nowMs, fetcher)
    : await readKlines(url, interval === "10s" ? "1s" : interval, startMs, endMs, nowMs, fetcher, signal);
  return interval === "10s" ? aggregateTenSecondCandles(bars, nowMs, from) : bars;
}

/** Recover base-asset volume from another public feed for this exact Binance market. */
export async function readBinanceVolume(
  coin: string, market: "spot" | "futures", interval: CandleInterval, from: number, to: number,
  nowMs: number, fetcher: typeof fetch = fetch,
): Promise<Map<number, string>> {
  const volumes = new Map<number, string>();
  const startMs = Math.max(0, from * 1000);
  const endMs = Math.min(nowMs, (to + INTERVAL_SECONDS[interval]) * 1000 - 1);
  if (startMs > endMs || (market === "futures" && (interval === "1s" || interval === "10s"))) return volumes;

  const url = new URL(market === "spot" ? "https://api.binance.com/api/v3/klines" : FUTURES_API + "/continuousKlines");
  url.searchParams.set(market === "spot" ? "symbol" : "pair", coin.toUpperCase() + "USDT");
  if (market === "futures") url.searchParams.set("contractType", "PERPETUAL");
  const seen = new Set<number>();
  const bars = await readKlines(url, interval === "10s" ? "1s" : interval, startMs, endMs, nowMs,
    fetcher, AbortSignal.timeout(5_000), seen);
  const candles = interval === "10s" ? aggregateTenSecondCandles(bars, nowMs, from) : bars;
  for (const bar of candles) {
    if (bar.volume === null) continue;
    // A missing second cannot be counted as a zero-trade second in a recovered total.
    if (interval === "10s") {
      const length = Math.min(10, Math.floor(endMs / 1000) - bar.time + 1);
      if (!Array.from({ length }, (_, i) => seen.has(bar.time + i)).every(Boolean)) continue;
    }
    volumes.set(bar.time, bar.volume);
  }
  return volumes;
}
