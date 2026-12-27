import { AppError, SPOT_ORIGIN, type Candle } from "./candles.js";
import { aggregateSecondCandles, type TimedTrade, type TradeCapture } from "./trade-candles.js";

const PAGE_SIZE = 500;
const MAX_PAGES = 8;

// Shared by every range of one continuous signal history.
export interface SpotHistoryWindow {
  anchor: number;
  through: number;
  deadline: number;
  pagesLeft: number;
}

async function read(url: URL, fetcher: typeof fetch, signal: AbortSignal): Promise<Record<string, unknown>> {
  try {
    const response = await fetcher(url, { signal });
    if (!response.ok) throw new AppError(`LBank spot trades returned HTTP ${response.status}.`);
    // LBank sends numeric JSON decimals on the public API. Preserve their exchange precision on Node 24.
    const data = JSON.parse(await response.text(), (key, value: unknown, context?: { source?: string }) =>
      (key === "price" || key === "qty") && typeof value === "number" ? context?.source : value);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new AppError("Invalid LBank spot trade response.");
    return data;
  } catch (error) {
    if (signal.aborted || (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))) {
      throw new AppError("LBank spot trades timed out. Try again.", 504);
    }
    if (error instanceof AppError) throw error;
    throw new AppError("Could not read LBank spot trades.");
  }
}

function parseTrade(value: unknown, native: boolean): TimedTrade {
  if (!value || typeof value !== "object") throw new AppError("Invalid trade from LBank spot.");
  const row = value as Record<string, unknown>;
  const timeMs = native ? row.timestamp : row.time;
  const quantity = native ? row.quantity : row.qty;
  if (typeof timeMs !== "number" || !Number.isSafeInteger(timeMs) || timeMs < 0
    || typeof row.price !== "string" || (quantity != null && typeof quantity !== "string")
    || (!native && (typeof row.id !== "string" || !row.id))) throw new AppError("Invalid trade from LBank spot.");
  return { timeMs, price: row.price, quantity: quantity ?? null };
}

async function recent(symbol: string, from: number, to: number, nowMs: number, fetcher: typeof fetch, signal: AbortSignal,
  width: 1 | 10, capture?: TradeCapture) {
  const url = new URL("/lbk-api/spot-market-center/trade/list", SPOT_ORIGIN);
  url.searchParams.set("symbol", symbol);
  const body = await read(url, fetcher, signal);
  if (body.code === 50294) {
    // The historical API and the website both report an unknown pair.
    if (capture) capture.unknownPair = true;
    return [];
  }
  if (body.code !== 200 || !Array.isArray(body.data)) throw new AppError("Invalid LBank recent spot trade response.");
  const trades = body.data.map(row => parseTrade(row, true)).reverse();
  if (trades.some((trade, i) => i > 0 && trade.timeMs < trades[i - 1]!.timeMs)) {
    throw new AppError("Invalid LBank recent spot trade order.");
  }
  if (!trades.length) return [];
  // This snapshot has no generation timestamp. Only a later trade proves a past second is complete.
  const coveredFrom = Math.max(from, Math.floor(trades[0]!.timeMs / 1000) + 1);
  const newest = Math.floor(trades.at(-1)!.timeMs / 1000);
  const coveredTo = Math.min(to, newest < Math.floor(nowMs / 1000) ? newest - 1 : newest);
  return aggregateSecondCandles(trades, from, to, nowMs, width, { from: coveredFrom, to: coveredTo }, capture);
}

async function readPage(url: URL, fetcher: typeof fetch, signal: AbortSignal, window?: SpotHistoryWindow,
  capture?: TradeCapture) {
  if (!window) return read(url, fetcher, signal);
  // Retry just this cursor. Replaying several successful pages on every
  // timeout quickly exhausts the request budget for day-long windows.
  for (let attempt = 0; ; attempt++) {
    if (window.pagesLeft <= 0 || performance.now() >= window.deadline) {
      throw new AppError("LBank spot history reached the lookup limit.");
    }
    window.pagesLeft--;
    try {
      const body = await read(url, fetcher, AbortSignal.timeout(12_000));
      if (body.error_code !== 0 && body.error_code !== 10008) throw new AppError("LBank spot history failed.");
      return body;
    } catch (error) {
      if (capture) capture.interrupted = true;
      if (attempt === 2) throw error;
    }
  }
}

export async function getSpotTradeCandles(
  symbol: string, from: number, to: number, nowMs: number, fetcher: typeof fetch = fetch, width: 1 | 10 = 1,
  capture?: TradeCapture, window?: SpotHistoryWindow,
): Promise<Candle[]> {
  const signal = AbortSignal.timeout(12_000);
  const end = Math.min((to + 1) * 1000 - 1, nowMs);
  let cursor = Math.max(0, from * 1000 - 1); // The public API returns trades strictly after this millisecond.
  let coveredTo = to;
  const trades: TimedTrade[] = [];
  const unpageable = new Set<number>();
  for (let page = 0; page < MAX_PAGES && cursor < end; page++) {
    // A concurrent earlier range can discover a permanent gap.
    if (window && from > window.through) return [];
    const url = new URL("https://api.lbank.info/v2/supplement/trades.do");
    url.search = new URLSearchParams({ symbol, size: String(PAGE_SIZE), time: String(cursor) }).toString();
    let body;
    try {
      body = await readPage(url, fetcher, signal, window, capture);
    } catch (error) {
      if (!window || !page) throw error;
      if (capture) capture.truncated = true;
      break;
    }
    if (body.error_code === 10008 && page === 0) {
      if (capture) capture.snapshot = true;
      return recent(symbol, from, window?.through ?? to, nowMs, fetcher,
        window ? AbortSignal.timeout(12_000) : signal, width, capture);
    }
    if (body.result !== "true" || body.error_code !== 0 || !Array.isArray(body.data) || body.data.length > PAGE_SIZE
      || typeof body.ts !== "number" || !Number.isSafeInteger(body.ts) || body.ts <= 0) {
      throw new AppError("Invalid LBank spot trade history response.");
    }
    const snapshotMs = body.ts;
    const ids = new Set<string>();
    const rows = body.data.map(row => {
      const trade = parseTrade(row, false);
      if (ids.has(row.id)) throw new AppError("Duplicate trade ID in LBank spot history.");
      ids.add(row.id);
      return trade;
    });
    if (rows.some((row, i) => row.timeMs <= cursor || row.timeMs > snapshotMs || (i > 0 && row.timeMs < rows[i - 1]!.timeMs))) {
      throw new AppError("Invalid LBank spot trade history order.");
    }
    if (rows.length < PAGE_SIZE || rows.at(-1)!.timeMs > end) {
      trades.push(...rows);
      if (window && from <= window.anchor && window.through > to) {
        // The API has a start cursor but no end parameter. A probe often
        // returns many more prints than the opening minute, sometimes the
        // entire history. A full page can split its final second.
        to = rows.length < PAGE_SIZE ? window.through :
          Math.min(window.through, Math.floor(rows.at(-1)!.timeMs / 1000) - 1);
      }
      const snapshotSecond = Math.floor(snapshotMs / 1000);
      coveredTo = Math.min(to, snapshotSecond < Math.floor(nowMs / 1000) ? snapshotSecond - 1 : snapshotSecond);
      break;
    }
    // A full page may split trades sharing its last timestamp. Read that entire millisecond on the next page.
    const last = rows.at(-1)!.timeMs;
    if (rows[0]!.timeMs === last) {
      const second = Math.floor(last / 1000);
      if (window) {
        // A missing second invalidates stops and targets for the rest of the trade.
        coveredTo = second - 1;
        if (capture) capture.truncated = true;
        break;
      }
      unpageable.add(second);
      if (capture) capture.interrupted = true;
      if (width === 10) trades.push(...rows);
      cursor = (second + 1) * 1000 - 1;
    } else {
      if (width === 10 && page === MAX_PAGES - 1) trades.push(...rows);
      else trades.push(...rows.filter(row => row.timeMs < last));
      cursor = last - 1;
    }
    // Only seconds before the cut are known to be fully covered.
    coveredTo = Math.floor((cursor + 1) / 1000) - 1;
  }
  return aggregateSecondCandles(trades, from, to, nowMs, width, { from, to: coveredTo, skipped: unpageable }, capture);
}
