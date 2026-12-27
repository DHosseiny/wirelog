import { readBinanceCandles, readBinanceTradeCandles } from "./binance.js";
import { aggregateTenSecondCandles, AppError, candleBucketStart, createCandleService, normalizeCoin, type Candle } from "./candles.js";
import { decodeListingHistory } from "./cryptolisting-chart.js";
import { getListingDocuments } from "./cryptolisting.js";
import { readFuturesSecondCandles } from "./futures-trades.js";
import { readLbankFuturesPrints } from "./lbank-volume.js";
import { getSpotTradeCandles, type SpotHistoryWindow } from "./spot-trades.js";
import type { TimedTrade, TradeCapture } from "./trade-candles.js";

export interface SignalHistory {
  venue: string;
  venueLabel: string;
  symbol: string;
  trades: TimedTrade[];
  seconds: Candle[];
  tens: Candle[];
  minutes: Candle[];
  incomplete?: true;
  lbankUnavailable?: true;
  lbankUnavailableVerified?: true;
  resolutionSeconds?: number;
}

type Market = "spot" | "futures";
type Exchange = "LBank" | "Binance";

function usable(bar: Candle) {
  return bar.complete && !bar.partial && (bar.volume === null || Number(bar.volume) > 0);
}

// Require observations either side of the announcement. A candle crossing it cannot
// establish whether any trades occurred after time zero.
function spans(bars: Candle[], width: number, anchor: number) {
  return bars.some(bar => bar.time + width <= anchor && bar.time + width >= anchor - 60)
    && bars.some(bar => bar.time >= anchor && bar.time <= anchor + 60);
}

function resolution(history: SignalHistory, anchorMs: number) {
  const { trades, seconds, tens, minutes } = history;
  if (trades.some(t => t.timeMs % 1000 !== 0 && Math.abs(t.timeMs - anchorMs) <= 60_000)
    && trades.some(t => t.timeMs <= anchorMs && t.timeMs >= anchorMs - 60_000)
    && trades.some(t => t.timeMs > anchorMs && t.timeMs <= anchorMs + 60_000)) return 0;
  if (spans(seconds, 1, anchorMs / 1000)) return 1;
  if (spans(tens, 10, anchorMs / 1000)) return 10;
  if (spans(minutes, 60, anchorMs / 1000)) return 60;
  return Infinity;
}

function emptyHistory(exchange: Exchange, market: Market, symbol: string): SignalHistory {
  const spot = market === "spot";
  return {
    venue: exchange.toLowerCase() + (spot ? "_spot" : "_perp"),
    venueLabel: exchange + (spot ? " Spot" : " Futures"), symbol,
    trades: [], seconds: [], tens: [], minutes: [],
  };
}

function fineEndMs(source: SignalHistory) {
  const second = source.seconds.at(-1);
  return Math.max(source.trades.at(-1)?.timeMs ?? 0, second ? (second.time + 1) * 1000 : 0);
}

// Keep a single continuous history. A quiet interval with verified coverage is
// fine, but a failed page can conceal a target or stop and ends the series.
async function extendLbankSpot(
  spot: SignalHistory, from: number, window: SpotHistoryWindow,
  read: (from: number, to: number) => Promise<TradeCapture & { seconds: Candle[] }>,
) {
  const to = window.through;
  if (from > to) return;
  const maxRanges = 4;
  const parts: { start: number; seconds: Candle[]; trades: TimedTrade[] }[] = [];
  let active = 0;
  async function range(start: number, end: number) {
    active++;
    const split = [];
    while (start <= end && start <= window.through) {
      const pagesBefore = window.pagesLeft;
      const data = await read(start, end).catch(() => undefined);
      if (!data || data.snapshot || data.coveredTo === undefined || data.coveredTo < start) break;
      // Preserve precise entry and first-minute moves. Later exits use only
      // completed one-second OHLC, keeping the day-long archive compact.
      const trades = spot.trades.length && start <= window.anchor + 60
        ? data.trades.filter(t => t.timeMs < (window.anchor + 61) * 1000) : [];
      parts.push({ start, seconds: data.seconds, trades });
      const span = data.coveredTo + 1 - start;
      start = data.coveredTo + 1;
      if (data.truncated) break;
      // Trading can be concentrated in the first few hours. Let idle readers
      // share the rest of a busy range, only splitting at verified boundaries.
      const remaining = end - start + 1;
      const count = Math.min(maxRanges - active + 1, Math.floor(remaining / span));
      // When the remaining pages may run out, keep reading forward instead
      // of spending those pages on a tail we may never be able to join.
      const pagesNeeded = Math.ceil(remaining / span) * (pagesBefore - window.pagesLeft);
      if (count > 1 && pagesNeeded <= window.pagesLeft) {
        const width = Math.ceil(remaining / count);
        for (let next = start + width; next <= end; next += width) {
          split.push(range(next, Math.min(next + width - 1, end)));
        }
        end = start + width - 1;
      }
    }
    if (start <= end) window.through = Math.min(window.through, start - 1);
    active--;
    await Promise.all(split);
  }
  const width = Math.max(3600, Math.ceil((to - from + 1) / maxRanges));
  const ranges = [];
  for (let start = from; start <= to; start += width) {
    ranges.push(range(start, Math.min(start + width - 1, to)));
  }
  await Promise.all(ranges);
  for (const part of parts.sort((a, b) => a.start - b.start)) {
    if (part.start > window.through) break;
    for (const bar of part.seconds) spot.seconds.push(bar);
    for (const trade of part.trades) spot.trades.push(trade);
  }
  if (window.through < to) spot.incomplete = true;
}

export function createSignalHistory(fetcher = fetch, clock = Date.now, futuresSnapshot = readFuturesSecondCandles) {
  const lbank = createCandleService(fetcher, clock, undefined, { allowSpotOpenOutsideRange: true });

  return async function readHistory(input: string, anchorMs: number, lbankOnly = false,
    throughMs?: number, status?: { lbankUnavailable?: true }): Promise<SignalHistory | null> {
    if (status) delete status.lbankUnavailable;
    // Telegram supplies a bare asset. The viewer also accepts a USDT pair, whose
    // suffix would silently turn a ticker such as SUSDT into a different asset.
    if (/USDT$/i.test(input)) return null;
    let coin: string;
    try { coin = normalizeCoin(input); }
    catch (error) {
      if (error instanceof AppError && error.status === 400) return null;
      throw error;
    }
    const now = clock();
    if (!Number.isFinite(anchorMs) || anchorMs <= 0 || anchorMs >= now) return null;
    const target = Math.floor(anchorMs / 1000);
    if (throughMs !== undefined && (!lbankOnly || !Number.isSafeInteger(throughMs) || throughMs < 1 || throughMs > 172_800_000)) {
      throw new AppError("Invalid LBank history duration.", 400);
    }
    // Include a short tail so quiet markets can still verify the requested exit.
    const through = !lbankOnly ? undefined : Math.min(Math.floor(now / 1000) - 1,
      throughMs === undefined ? target + 3599 : Math.floor((anchorMs + throughMs) / 1000) + 60);
    // Six active symbols can share the worker's request budget for 230s.
    // Leave room for retries and encoding within Python's 300s deadline.
    const spotWindow = through === undefined ? undefined :
      { anchor: target, through, deadline: performance.now() + 255_000, pagesLeft: 640 };
    const minute = candleBucketStart(target, 60);
    const lastMinute = Math.min(minute + 86_400, candleBucketStart(Math.floor(now / 1000), 60) - 60);
    const firstMinute = minute - 72 * 60;
    const splitMinute = firstMinute + 760 * 60;
    const lbankSpot = emptyHistory("LBank", "spot", coin.toLowerCase() + "_usdt");
    const lbankFutures = emptyHistory("LBank", "futures", coin + "USDT");
    const binanceSpot = emptyHistory("Binance", "spot", coin + "USDT");
    const binanceFutures = emptyHistory("Binance", "futures", coin + "USDT");
    const direct = [lbankFutures, lbankSpot, binanceFutures, binanceSpot];
    const probed = new Map<SignalHistory, { from: number; to: number; snapshot?: boolean }>();
    let failedProbe = false;

    async function readMinutes(source: SignalHistory, from: number, to: number) {
      if (from > to) return [];
      const market = source.venue.endsWith("_perp") ? "futures" : "spot";
      if (source.venue.startsWith("binance_")) {
        return (await readBinanceCandles(coin, market, "1m", from, to, now, fetcher, 12_000)).filter(usable);
      }
      const window = await lbank(coin, { endTime: to, count: (to - from) / 60 + 1 }, "1m", market);
      if (source === lbankFutures && from === firstMinute) source.symbol = window.symbol;
      if (window.symbol !== source.symbol) return [];
      return window.candles.filter(usable);
    }

    async function prints(source: SignalHistory, from: number, to: number) {
      const capture: TradeCapture = { trades: [] };
      let bars: Candle[];
      if (source === lbankSpot) {
        bars = await getSpotTradeCandles(source.symbol, from, to, now, fetcher, 1, capture, spotWindow);
      } else if (source === lbankFutures) {
        bars = await readLbankFuturesPrints(source.symbol, from, to, now, fetcher, capture);
      } else {
        const market = source === binanceFutures ? "futures" : "spot";
        bars = await readBinanceTradeCandles(coin, market, 1, from * 1000,
          Math.min(now, (to + 1) * 1000 - 1), now, fetcher, capture);
      }
      return { ...capture, seconds: bars.filter(usable) };
    }

    // Probe the announcement first so a busy pre-roll cannot exhaust the readers' page budgets.
    async function probe(source: SignalHistory, to = target + 60) {
      let from = target - 60;
      let window = await prints(source, from, to).catch(() => undefined);
      if (!window || (window.coveredTo !== undefined && window.coveredTo <= target && window.seconds.length)) {
        from = target - (window ? 2 : 10);
        window = await prints(source, from, target + 10).catch(error => {
          failedProbe = true;
          throw error;
        });
      }
      probed.set(source, { from, to: window.coveredTo ?? to, snapshot: window.snapshot });
      if (window.truncated) source.incomplete = true;
      source.seconds = window.seconds;
      if (window.trades.some(t => t.timeMs % 1000 !== 0)) {
        source.trades = source === lbankSpot && spotWindow && !window.snapshot
          ? window.trades.filter(t => t.timeMs < (target + 61) * 1000) : window.trades;
      }
      // Narrowed, interrupted or snapshot-only spot probes can yield useful
      // prices, but an empty result from them cannot rule out a market.
      return from === target - 60 && !window.interrupted && !window.truncated
        && (window.unknownPair || (!window.snapshot && window.coveredTo !== undefined && window.coveredTo >= target + 60));
    }

    const checkedMinutes = new Set<SignalHistory>();
    async function startMinutes(source: SignalHistory) {
      if (checkedMinutes.has(source)) return;
      source.minutes = await readMinutes(source, firstMinute, Math.min(lastMinute, splitMinute - 60));
      checkedMinutes.add(source);
    }

    async function recentFutures() {
      await startMinutes(lbankFutures);
      // The public futures snapshots contain only the latest 100 and 50 executions.
      // Active minutes prove the snapshot has rolled past an older announcement.
      if (!lbankFutures.minutes.length && lastMinute >= minute + 60) return true;
      const later = lbankFutures.minutes.filter(bar => bar.time > target + 60 && Number(bar.volume) > 0).length;
      if (later >= 100) return true;
      // The snapshot costs one request regardless of range. Keep later executions
      // for LBank-only exits, where minute candles cannot extend the series.
      const to = through ?? target + 60;
      const verified = await probe(lbankFutures, to).catch(() => false);
      if (later < 50 && resolution(lbankFutures, anchorMs) > 1) {
        lbankFutures.seconds = (await futuresSnapshot(lbankFutures.symbol, target - 60, to, now)).filter(usable);
      }
      return verified;
    }

    const probes = await Promise.allSettled([probe(lbankSpot), recentFutures()]);
    const candidates: SignalHistory[] = [lbankFutures, lbankSpot];
    const best = () => candidates.reduce((a, b) => resolution(b, anchorMs) < resolution(a, anchorMs) ? b : a);
    // Keep the existing same-job shortcut. A durable miss applies to every
    // duration, so even a short lookup waits for the full day and quote buffer.
    const lbankUnavailable = !failedProbe && probes.every(r => r.status === "fulfilled") && resolution(best(), anchorMs) > 1;
    const duration = Math.max(86_400_000, throughMs ?? 0);
    const verifiedMiss = lbankUnavailable && now - anchorMs >= duration + 61_000
      && probes.every(r => r.status === "fulfilled" && r.value);
    if (spotWindow) {
      // The minute probe identifies the contract and rules out expired snapshots.
      // Its prices must never qualify a market or contribute to a calculation.
      lbankFutures.minutes = [];
      if (probes.every(r => r.status === "rejected")) throw new AppError("Could not retrieve LBank signal history.");
      const covered = probed.get(lbankSpot);
      const spotResolution = resolution(lbankSpot, anchorMs);
      if (covered && spotResolution <= 1 && spotResolution <= resolution(lbankFutures, anchorMs)) {
        if (!covered.snapshot && !lbankSpot.incomplete) {
          await extendLbankSpot(lbankSpot, covered.to + 1, spotWindow,
            (from, to) => prints(lbankSpot, from, to));
        }
        // On a precision tie use the longer verified series, never stitch venues.
        if (fineEndMs(lbankSpot) > fineEndMs(lbankFutures)) candidates.reverse();
      }
    } else if (resolution(best(), anchorMs) > 0) {
      // The archive's minute bars can span an earlier announcement and its 24-hour follow-up.
      const documents = await getListingDocuments(coin, target - 86_400, target + 72 * 60, fetcher);
      const references = documents.map(({ raw }) => decodeListingHistory(raw, coin, now))
        .filter(row => row !== undefined)
        .sort((a, b) => Number(b.venue.endsWith("_perp")) - Number(a.venue.endsWith("_perp")));
      candidates.push(...references);
      if (resolution(best(), anchorMs) > 0) {
        await Promise.allSettled([probe(binanceFutures), probe(binanceSpot)]);
        candidates.push(binanceFutures, binanceSpot);
      }
      if (resolution(best(), anchorMs) > 1) {
        const bars = await readBinanceCandles(coin, "spot", "1s", target - 60, target + 60, now, fetcher, 12_000).catch(() => []);
        if (bars.length) {
          binanceSpot.seconds = bars.filter(usable);
          probed.set(binanceSpot, { from: target - 60, to: target + 60 });
        }
      }
      if (resolution(best(), anchorMs) > 10) {
        const results = await Promise.allSettled(direct.map(startMinutes));
        if (results.every(r => r.status === "rejected")) throw new AppError("Could not retrieve signal market history.");
      }
    }
    const selected = best();
    selected.resolutionSeconds = resolution(selected, anchorMs);
    if (!Number.isFinite(selected.resolutionSeconds)) {
      if (lbankOnly && status && verifiedMiss) status.lbankUnavailable = true;
      return null;
    }
    if (lbankUnavailable) selected.lbankUnavailable = true;
    if (verifiedMiss) selected.lbankUnavailableVerified = true;
    if (failedProbe && selected.resolutionSeconds > 0) selected.incomplete = true;
    if (selected.resolutionSeconds > 0) selected.trades = [];
    if (lbankOnly || !direct.includes(selected)) return selected;

    // Lock every subsequent range to the winning venue and instrument, including volume.
    async function extend<T>(load: () => Promise<T>, empty: (result: T) => boolean) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await load();
          if (!empty(result) || attempt === 1) return result;
        } catch { /* Retry a transient failure once before keeping the available ranges. */ }
      }
      selected.incomplete = true;
      return null;
    }

    async function extendSeconds(from: number, to: number) {
      to = Math.min(to, Math.floor(now / 1000) - 1);
      if (from > to) return;
      if (selected === binanceSpot) {
        const bars = await extend(() => readBinanceCandles(coin, "spot", "1s", from, to, now, fetcher, 12_000),
          rows => !rows.length);
        if (bars) selected.seconds.push(...bars.filter(usable));
        return;
      }
      // Dense trade windows can run out of pages. Resume after the last verified second.
      for (let window = 0; window < 3; window++) {
        const data = await extend(() => prints(selected, from, to), result => !result.seconds.length);
        if (!data) return;
        selected.seconds.push(...data.seconds);
        if (selected.trades.length) selected.trades.push(...data.trades);
        if (data.coveredTo === undefined || data.coveredTo >= to || data.coveredTo < from) return;
        from = data.coveredTo + 1;
      }
      selected.incomplete = true;
    }
    async function fillSeconds() {
      const covered = probed.get(selected);
      if (!covered || selected === lbankFutures || !selected.seconds.length) return;
      const windows = [extendSeconds(target - 180, covered.from - 1)];
      for (let from = covered.to + 1; from < target + 3600; from += 900) {
        windows.push(extendSeconds(from, Math.min(from + 899, target + 3599)));
      }
      await Promise.all(windows);
      selected.trades.sort((a, b) => a.timeMs - b.timeMs);
      selected.seconds.sort((a, b) => a.time - b.time);
    }
    const minuteWindow = (from: number, to: number) => from > to ? [] :
      extend(() => readMinutes(selected, from, to), bars => !bars.length);
    const [older, newer] = await Promise.all([
      selected.minutes.length ? selected.minutes : minuteWindow(firstMinute, Math.min(lastMinute, splitMinute - 60)),
      minuteWindow(splitMinute, lastMinute),
      fillSeconds(),
    ]);
    selected.minutes = [...older ?? [], ...newer ?? []];
    selected.tens = aggregateTenSecondCandles(selected.seconds, now, target).filter(usable);
    return selected;
  };
}

// The v2 spot API permits 200 requests per 10s. Space out all rows and
// concurrent ranges in this worker, leaving capacity for retries and probes.
let nextSpotRequest = 0;
export const readSignalHistory = createSignalHistory(async (url, init) => {
  if (url instanceof URL && url.pathname === "/v2/supplement/trades.do") {
    const now = performance.now();
    const start = Math.max(now, nextSpotRequest);
    nextSpotRequest = start + 60;
    if (start > now) await new Promise(resolve => setTimeout(resolve, start - now));
  }
  return fetch(url, init);
});
