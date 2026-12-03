import { Temporal } from "@js-temporal/polyfill";
import Big from "big.js";

export const TIME_ZONE = "+03:30";
export const FUTURES_ORIGIN = "https://uuapi.lbank.com";
export const SPOT_ORIGIN = "https://www.lbank.com";
const PUBLIC_HEADERS = { source: "4", versionFlage: "true" };

export type CandleInterval = "1s" | "10s" | "1m" | "5m" | "15m" | "1h";
export type CandleMarketPreference = "auto" | "futures" | "spot";
export type CandleQueryTime = string | { endTime: number; count: number };

export const INTERVAL_SECONDS: Record<CandleInterval, number> = { "1s": 1, "10s": 10, "1m": 60, "5m": 300, "15m": 900, "1h": 3_600 };

export function candleBucketStart(time: number, width: number, anchor = 0): number {
  return anchor + Math.floor((time - anchor) / width) * width;
}

export function candleWindowRange(targetTime: number, intervalSeconds: number, size: number, barsBefore = Math.floor((size - 1) / 2)) {
  const from = targetTime - barsBefore * intervalSeconds;
  const to = from + (size - 1) * intervalSeconds;
  const times = Array.from({ length: size }, (_, index) => from + index * intervalSeconds);
  return { from, to, times };
}

/** A UTC+03:30 timestamp centers a chart window. An explicit end time requests trailing candles only. */
export function resolveCandleWindow(at: CandleQueryTime, now: number, interval: CandleInterval, size: number) {
  const width = INTERVAL_SECONDS[interval];
  if (typeof at === "string") {
    const targetTime = parseTarget(at, now, interval);
    return { targetTime, ...candleWindowRange(targetTime, width, size) };
  }
  const { endTime, count } = at;
  if (!Number.isSafeInteger(endTime) || endTime < 0 || endTime > Math.floor(now / 1000)
    || (interval !== "10s" && endTime % width !== 0) || !Number.isSafeInteger(count) || count < 1) {
    throw new AppError("Invalid trailing candle window.", 400);
  }
  return { targetTime: endTime, ...candleWindowRange(endTime, width, count, count - 1) };
}

export function isCandleInterval(value: string): value is CandleInterval {
  return Object.hasOwn(INTERVAL_SECONDS, value);
}

export class AppError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

export interface Candle {
  time: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string | null;
  volumeSource?: string;
  volumeProxy?: true;
  complete: boolean;
  partial?: true;
}

export interface Contract {
  symbol: string;
  base: string;
  coin: string;
  alias: string;
  exchangeId: string;
  multiplier: number;
}

export interface CandleWindow {
  coin: string;
  market: "futures" | "spot";
  symbol: string;
  multiplier: number;
  interval: CandleInterval;
  timeZone: typeof TIME_ZONE;
  targetTime: number;
  from: number;
  to: number;
  candles: Candle[];
  missingMinutes: number[];
  targetAvailable: boolean;
  fallbackReason: "no-futures-candle" | "no-spot-candle" | null;
  fetchedAt: string;
}

function object(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError(`Invalid ${context} response from LBank.`);
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || !value) throw new AppError(`Invalid ${context} response from LBank.`);
  return value;
}

export function normalizeCoin(value: string): string {
  const ticker = value.trim().replace(/^\$/, "").replace(/[\/_-]?USDT$/i, "").normalize("NFC");
  const coin = ticker.toUpperCase().normalize("NFC");
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N}]{0,39}$/u.test(ticker) || [...coin].length > 40) {
    throw new AppError("Enter a coin ticker of up to 40 characters, such as BTC or BABYDOGE.", 400);
  }
  return coin;
}

export function parseTarget(value: string, now = Date.now(), interval: CandleInterval = "1s"): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::[0-5]\d)?$/.test(value)) throw new AppError("Enter a Gregorian date and time as HH:mm or HH:mm:ss.", 400);
  let target: number;
  try {
    target = Number(Temporal.PlainDateTime.from(value, { overflow: "reject" })
      .toZonedDateTime(TIME_ZONE).epochMilliseconds) / 1000;
  } catch {
    throw new AppError("Choose a valid date and time in UTC+03:30.", 400);
  }
  if (target < 0) throw new AppError("Choose a date from 1970 onward.", 400);
  if (target > Math.floor(now / 1000)) throw new AppError("That time is in the future (UTC+03:30).", 400);
  return interval === "10s" ? target : candleBucketStart(target, INTERVAL_SECONDS[interval]);
}

export function parseContracts(value: unknown): Contract[] {
  if (!Array.isArray(value)) throw new AppError("Invalid futures contract list from LBank.");
  return value.map(raw => {
    const row = object(raw, "contract");
    const instrument = object(row.instrument, "contract");
    const extra = row.futuresInstrumentExtend == null ? {} : object(row.futuresInstrumentExtend, "contract");
    const symbol = requiredString(instrument.instrumentID, "contract");
    const base = requiredString(instrument.baseCurrency, "contract").toUpperCase();
    const exchangeId = requiredString(instrument.exchangeID, "contract");
    const multiplier = Number(extra.multiple ?? 1);
    if (!Number.isSafeInteger(multiplier) || multiplier < 1) throw new AppError("Invalid contract multiplier from LBank.");
    const prefix = String(multiplier);
    const coin = multiplier > 1 && base.startsWith(prefix) && base.length > prefix.length ? base.slice(prefix.length) : base;
    return { symbol, base, coin, exchangeId, multiplier, alias: typeof extra.instrumentAlias === "string" ? extra.instrumentAlias.toUpperCase() : "" };
  }).filter(row => row.symbol === `${row.base}USDT`);
}

export function resolveContract(coin: string, contracts: Contract[]): Contract {
  const exact = contracts.find(row => row.base === coin || row.symbol === `${coin}USDT`);
  if (exact) return exact;
  const matches = contracts.filter(row => row.alias === coin || row.coin === coin);
  if (matches.length > 1) throw new AppError(`Several futures contracts match ${coin}. Enter the full contract ticker: ${matches.map(row => row.base).join(", ")}.`, 400);
  // An absent current listing can still have historical candles.
  return matches[0] ?? { symbol: `${coin}USDT`, base: coin, coin, alias: coin, exchangeId: "Exchange", multiplier: 1 };
}

function decimal(value: unknown, name: string, allowZero = false): string {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)
    || !Number.isFinite(Number(text)) || (allowZero ? Number(text) < 0 : Number(text) <= 0)) {
    throw new AppError(`Invalid candle ${name} from LBank.`);
  }
  return text;
}

function candle(time: unknown, fields: unknown[], now: number, intervalSeconds: number, allowOpenOutsideRange = false): Candle {
  if (typeof time !== "number" || !Number.isSafeInteger(time) || time % intervalSeconds !== 0) throw new AppError("Invalid candle timestamp from LBank.");
  const open = decimal(fields[0], "open");
  const high = decimal(fields[1], "high");
  const low = decimal(fields[2], "low");
  const close = decimal(fields[3], "close");
  const volume = fields[4] == null ? null : decimal(fields[4], "volume", true);
  const lowPrice = Number(low);
  const highPrice = Number(high);
  const closePrice = Number(close);
  const openPrice = Number(open);
  if (closePrice < lowPrice || closePrice > highPrice
    || (!allowOpenOutsideRange && (openPrice < lowPrice || openPrice > highPrice))) {
    throw new AppError("Invalid candle price range from LBank.");
  }
  return { time, open, high, low, close, volume, complete: (time + intervalSeconds) * 1000 <= now };
}

export function normalizeCandles(
  raw: unknown, market: "futures" | "spot", symbol: string, from: number, to: number, now: number,
  interval: CandleInterval = "1m", allowSpotOpenOutsideRange = false,
): Candle[] {
  if (!Array.isArray(raw)) throw new AppError("Invalid candle list from LBank.");
  const intervalSeconds = INTERVAL_SECONDS[interval];
  const byTime = new Map<number, Candle>();
  for (const item of raw) {
    const row = object(item, "candle");
    if (market === "futures" && (row.InstrumentID !== symbol || row.PeriodID !== interval)) throw new AppError("LBank returned a different instrument or timeframe.");
    const bar = market === "futures"
      ? candle(row.BeginTime, [row.OpenPrice, row.HighestPrice, row.LowestPrice, row.ClosePrice, row.Volume], now, intervalSeconds)
      : candle(typeof row.t === "number" ? row.t / 1000 : undefined, [row.o, row.h, row.l, row.c, row.v], now, intervalSeconds, allowSpotOpenOutsideRange);
    if (bar.time < from || bar.time > to || bar.time * 1000 > now) continue;
    const existing = byTime.get(bar.time);
    if (existing) {
      if (existing.open !== bar.open || existing.high !== bar.high || existing.low !== bar.low || existing.close !== bar.close
        || (existing.volume !== null && bar.volume !== null && existing.volume !== bar.volume)) {
        throw new AppError("LBank returned conflicting candles for the same timestamp.");
      }
      bar.volume ??= existing.volume;
    }
    byTime.set(bar.time, bar);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

export function aggregateTenSecondCandles(seconds: readonly Candle[], nowMs: number, anchor = 0): Candle[] {
  const buckets = new Map<number, Candle>();
  for (const second of seconds.toSorted((a, b) => a.time - b.time)) {
    if (second.time * 1000 > nowMs) continue;
    const time = candleBucketStart(second.time, 10, anchor);
    const bucket = buckets.get(time);
    if (!bucket) {
      buckets.set(time, { ...second, time, complete: (time + 10) * 1000 <= nowMs });
    } else {
      if (new Big(second.high).gt(bucket.high)) bucket.high = second.high;
      if (new Big(second.low).lt(bucket.low)) bucket.low = second.low;
      bucket.close = second.close;
      bucket.volume = bucket.volume === null || second.volume === null ? null : new Big(bucket.volume).plus(second.volume).toString();
      if (second.partial) bucket.partial = true;
    }
  }
  return [...buckets.values()];
}

export type SecondTradeReader = (symbol: string, from: number, to: number, now: number, width?: 1 | 10) => Promise<Candle[]>;

interface CandleServiceOptions {
  windowSize?: number;
  allowSpotOpenOutsideRange?: boolean;
  secondTrades?: { spot: SecondTradeReader; futures: SecondTradeReader };
}

export function createCandleService(
  fetcher: typeof fetch = fetch,
  clock = Date.now,
  monotonic = () => performance.now(),
  { windowSize = 21, allowSpotOpenOutsideRange = false, secondTrades }: CandleServiceOptions = {},
) {
  let catalog: { contracts: Contract[]; expiresAt: number } | undefined;
  let catalogRequest: Promise<Contract[]> | undefined;
  async function request(url: URL | string, init: RequestInit, context: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(url, { ...init, signal: AbortSignal.timeout(12_000) });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new AppError(timeout ? `LBank ${context} timed out. Try again.` : `Could not reach LBank ${context}. Check your connection and try again.`, timeout ? 504 : 502);
    }
    if (!response.ok) throw new AppError(`LBank ${context} returned HTTP ${response.status}. Try again later.`);
    let body: Record<string, unknown>;
    try { body = object(await response.json(), context); }
    catch { throw new AppError(`LBank ${context} returned an invalid response.`); }
    if (body.code !== 200) throw new AppError(`LBank ${context} returned error ${typeof body.code === "number" ? body.code : "(unexpected response)"}.`);
    if (!("data" in body)) throw new AppError(`LBank ${context} returned no data field.`);
    return body.data;
  }

  function getContracts(): Promise<Contract[]> {
    if (catalog && monotonic() < catalog.expiresAt) return Promise.resolve(catalog.contracts);
    if (catalogRequest) return catalogRequest;
    catalogRequest = (async () => {
      const contracts = parseContracts(await request(`${FUTURES_ORIGIN}/cfd/agg/v1/instrument`, {
        method: "POST", headers: { ...PUBLIC_HEADERS, "content-type": "application/json" }, body: JSON.stringify({ ProductGroup: "SwapU" }),
      }, "contract lookup"));
      catalog = { contracts, expiresAt: monotonic() + 5 * 60_000 };
      return contracts;
    })().finally(() => { catalogRequest = undefined; });
    return catalogRequest;
  }

  return async function getCandles(
    coinInput: string,
    at: CandleQueryTime,
    interval: CandleInterval = "1m",
    marketPreference: CandleMarketPreference = "auto",
  ): Promise<CandleWindow> {
    const now = clock();
    const coin = normalizeCoin(coinInput);
    const intervalSeconds = INTERVAL_SECONDS[interval];
    const { targetTime, from, to, times } = resolveCandleWindow(at, now, interval, windowSize);
    const contracts = await getContracts();
    const contract = resolveContract(coin, contracts);
    let candles: Candle[] = [];
    let market: "futures" | "spot" = "futures";
    const spotSymbol = `${contract.coin.toLowerCase()}_usdt`;
    let fallbackReason: CandleWindow["fallbackReason"] = null;
    if (interval === "1s" || interval === "10s") {
      if (!secondTrades) throw new AppError("Trade history is unavailable.", 503);
      const width = interval === "10s" ? 10 : 1;
      const readTrades = async (reader: SecondTradeReader, symbol: string, start = from) => {
        const seconds = await reader(symbol, start, to + width - 1, now, width);
        return width === 10 ? aggregateTenSecondCandles(seconds, now, start) : seconds;
      };
      market = marketPreference === "futures" ? "futures" : "spot";
      if (market === "spot") {
        candles = await readTrades(secondTrades.spot, spotSymbol);
        const last = candles.at(-1);
        // A busy historical window can exhaust the spot page budget before reaching the selected bucket.
        if (width === 10 && last?.partial && last.time < targetTime) {
          const selectedRange = await readTrades(secondTrades.spot, spotSymbol, targetTime).catch(() => []);
          candles.push(...selectedRange);
        }
      }
      const tryFutures = marketPreference === "futures" || (marketPreference === "auto"
        && !candles.some(bar => bar.time === targetTime) && contracts.some(row => row.symbol === contract.symbol));
      if (tryFutures) {
        const futures = await readTrades(secondTrades.futures, contract.symbol).catch(error => {
          if (width === 10 && candles.length) return [];
          throw error;
        });
        if (marketPreference === "futures" || futures.some(bar => bar.time === targetTime) || futures.length > candles.length) {
          market = "futures";
          candles = futures;
          if (marketPreference === "auto") fallbackReason = "no-spot-candle";
        }
      }
    } else {
      if (marketPreference !== "spot") {
        const futuresUrl = new URL("/cfd/query/v1.0/KLinelst", FUTURES_ORIGIN);
        futuresUrl.search = new URLSearchParams({
          instrumentID: contract.symbol, exchangeID: contract.exchangeId, type: interval,
          count: String(times.length), isUsd: "1", startDatetime: String(to),
        }).toString();
        candles = normalizeCandles(await request(futuresUrl, { headers: PUBLIC_HEADERS }, "futures history"),
          "futures", contract.symbol, from, to, now, interval);
      }
      if (marketPreference === "spot"
        || (marketPreference === "auto" && !candles.some(bar => bar.time === targetTime))) {
        market = "spot";
        fallbackReason = marketPreference === "auto" ? "no-futures-candle" : null;
        const spotUrl = new URL("/lbk-api/spot-market-center/klines", SPOT_ORIGIN);
        spotUrl.search = new URLSearchParams({
          symbol: spotSymbol, interval, size: String(times.length), to: String((to + intervalSeconds) * 1000),
        }).toString();
        const data = object(await request(spotUrl, {}, "spot history"), "spot history");
        if (data.symbol !== spotSymbol || data.interval !== interval) {
          throw new AppError("LBank returned a different spot instrument or timeframe.");
        }
        candles = normalizeCandles(data.klines, "spot", spotSymbol, from, to, now, interval, allowSpotOpenOutsideRange);
      }
    }
    const timestamps = new Set(candles.map(bar => bar.time));
    return {
      coin: contract.coin, market, symbol: market === "spot" ? spotSymbol : contract.symbol,
      multiplier: market === "spot" ? 1 : contract.multiplier, interval, timeZone: TIME_ZONE,
      targetTime, from, to, candles,
      missingMinutes: times.filter(time => !timestamps.has(time)),
      targetAvailable: timestamps.has(targetTime), fallbackReason, fetchedAt: new Date(now).toISOString(),
    };
  };
}
