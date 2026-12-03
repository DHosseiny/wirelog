import Big from "big.js";
import { readBinanceCandles, readBinanceVolume } from "./binance.js";
import { AppError, createCandleService, INTERVAL_SECONDS, normalizeCoin, parseTarget, resolveCandleWindow, TIME_ZONE, type Candle, type CandleInterval, type CandleQueryTime, type CandleWindow } from "./candles.js";
import { getListingReference, type ListingReference } from "./cryptolisting.js";
import { readFuturesSecondCandles } from "./futures-trades.js";
import { calculateMfi, MFI_PERIOD } from "./mfi.js";
import { readLbankVolume } from "./lbank-volume.js";
import { fillMissingVolumes } from "./viewer-volume.js";
import { getSpotTradeCandles } from "./spot-trades.js";

const VIEWER_WINDOW_SIZE = 40;

type ViewerReference = ListingReference & { provider: "CryptoListing.ws" | "Binance" };
type SourceMode = "single" | "multiple";
type ViewerWindow = Omit<CandleWindow, "market"> & {
  market: CandleWindow["market"] | null;
  lbankUnavailable?: true;
  reference?: ListingReference;
  references?: ViewerReference[];
};

function inBundleUnits(bar: Candle, multiplier: number): Candle {
  if (multiplier === 1) return bar;
  return { ...bar, open: new Big(bar.open).times(multiplier).toString(), high: new Big(bar.high).times(multiplier).toString(),
    low: new Big(bar.low).times(multiplier).toString(), close: new Big(bar.close).times(multiplier).toString(),
    volume: bar.volume === null ? null : new Big(bar.volume).times(new Big(1).div(multiplier)).toString() };
}

export function createViewerHistory(
  readLbank = createCandleService(undefined, undefined, undefined, {
    windowSize: VIEWER_WINDOW_SIZE,
    allowSpotOpenOutsideRange: true,
    secondTrades: {
      spot: (symbol, from, to, now, width) => getSpotTradeCandles(symbol, from, to, now, undefined, width),
      futures: (symbol, from, to, now, width) => readFuturesSecondCandles(symbol, from, to, now, undefined, width),
    },
  }),
  readReference = getListingReference,
  clock = Date.now,
  readBinance = readBinanceCandles,
  lbankVolume = readLbankVolume,
  binanceVolume = readBinanceVolume,
) {
  async function readWindow(input: string, at: CandleQueryTime, interval: CandleInterval, sourceMode: SourceMode): Promise<ViewerWindow> {
    const width = INTERVAL_SECONDS[interval];
    const now = clock();
    let window: ViewerWindow;
    let lbankError: AppError | undefined;
    try {
      window = await readLbank(input, at, interval);
    } catch (error) {
      if (!(error instanceof AppError) || error.status < 500) throw error;
      lbankError = error;
      const coin = normalizeCoin(input);
      const { targetTime, from, to, times } = resolveCandleWindow(at, now, interval, VIEWER_WINDOW_SIZE);
      window = { coin, symbol: `${coin}USDT`, market: null, lbankUnavailable: true, multiplier: 1, interval,
        targetTime, from, to, candles: [], missingMinutes: times,
        timeZone: TIME_ZONE, targetAvailable: false, fallbackReason: null, fetchedAt: new Date(now).toISOString() };
    }

    const single = sourceMode === "single";
    if (single && window.targetAvailable) return window;
    const times = single
      ? Array.from({ length: (window.to - window.from) / width + 1 }, (_, index) => window.from + index * width)
      : window.missingMinutes;
    const requested = new Set(times.filter(time => time >= 0 && time * 1000 <= now));
    if (!requested.size) return window;
    const references: ViewerReference[] = [];
    const takeCandles = (bars: Candle[]) => single ? bars.filter(bar => requested.has(bar.time))
      : bars.filter(bar => requested.delete(bar.time)).map(bar => inBundleUnits(bar, window.multiplier));
    const coversTarget = (reference: ViewerReference) => reference.candles.some(bar => bar.time === window.targetTime);

    if (interval === "1s" || interval === "10s") {
      const reference = await readReference(window.coin, window.from, window.to + width - 1, now, undefined, interval === "10s" ? 10 : 1)
        .catch(() => undefined);
      if (reference) {
        const candles = takeCandles(reference.candles);
        if (!single) window = { ...window, reference: { ...reference, candles } };
        if (candles.length) references.push({ ...reference, candles, provider: "CryptoListing.ws" });
      }
    }

    for (const market of ["futures", "spot"] as const) {
      if (!requested.size || (single && references.some(coversTarget))) break;
      const bars = await readBinance(window.coin, market, interval, Math.min(...requested), Math.max(...requested), now).catch(() => []);
      const candles = takeCandles(bars);
      if (!candles.length) continue;
      const base = encodeURIComponent(window.coin);
      references.push({ provider: "Binance", venue: market === "spot" ? "Binance Spot" : "Binance Futures", symbol: `${window.coin}USDT`,
        url: market === "spot" ? `https://www.binance.com/en/trade/${base}_USDT?type=spot` : `https://www.binance.com/en/futures/${base}USDT`, candles });
    }
    if (single) {
      const selected = references.find(coversTarget) ?? (window.candles.length ? undefined : references[0]);
      if (selected) {
        const { provider, ...reference } = selected;
        return { ...window, market: null, symbol: reference.symbol, multiplier: 1, fallbackReason: null,
          candles: [], missingMinutes: times, targetAvailable: false, references: [selected],
          ...(provider === "CryptoListing.ws" ? { reference } : {}) };
      }
    } else if (references.length) return { ...window, references };
    if (lbankError) throw lbankError;
    return window;
  }

  async function readPrevious(input: string, window: ViewerWindow, reference?: ViewerReference): Promise<Candle[]> {
    const { coin, interval, multiplier } = window;
    const width = INTERVAL_SECONDS[interval];
    const from = window.from - MFI_PERIOD * width;
    const endTime = window.from - width;
    if (endTime < 0) return [];
    if (!reference) {
      if (!window.market) return [];
      const previous = await readLbank(input, { endTime, count: MFI_PERIOD }, interval, window.market);
      return previous.symbol === window.symbol && previous.multiplier === multiplier ? previous.candles : [];
    }
    let bars: Candle[];
    if (reference.provider === "Binance") {
      bars = await readBinance(coin, reference.venue === "Binance Futures" ? "futures" : "spot", interval, from, endTime, clock());
    } else {
      const archive = await readReference(coin, from, endTime + width - 1, clock(), undefined, width === 10 ? 10 : 1);
      bars = archive?.venue === reference.venue && archive.venueId === reference.venueId
        && archive.symbol === reference.symbol ? archive.candles : [];
    }
    return bars.map(bar => inBundleUnits(bar, multiplier));
  }

  return async (input: string, at: string, interval: CandleInterval = "1m", sourceMode: SourceMode = "multiple", asOf = false) => {
    const width = INTERVAL_SECONDS[interval];
    const selection = asOf ? { endTime: parseTarget(at, clock(), interval) - width, count: MFI_PERIOD + 1 } : at;
    let window = await readWindow(input, selection, interval, sourceMode);
    const length = (window.to - window.from) / width + 1;
    const points: { time: number; value: number | null }[] = Array.from({ length }, (_, i) =>
      ({ time: window.from + i * width, value: null }));
    const lookback = asOf ? 0 : MFI_PERIOD;
    // Keep each price and volume series on its own source. A missing or partial candle breaks its run.
    for (const reference of [undefined, ...(window.references ?? [])]) {
      const bars = reference ? reference.candles : window.candles;
      if (!bars.length) continue;
      let history = bars;
      const first = bars.find(bar => bar.time === window.from);
      if (lookback && first && !first.partial) {
        // Fetch earlier history separately so dense trades cannot use up the visible window's page budget.
        const previous = await readPrevious(input, window, reference).catch(() => []);
        history = [...previous.filter(bar => bar.time < window.from), ...bars];
      }
      if (sourceMode === "multiple" && history.some(bar => bar.volume === null)) {
        history = await fillMissingVolumes(history, window, reference, clock(), { readReference, readBinance, lbankVolume, binanceVolume });
        const candles = history.slice(-bars.length);
        if (reference) {
          window = { ...window, references: window.references?.map(ref => ref === reference ? { ...ref, candles } : ref) };
          if (reference.provider === "CryptoListing.ws" && window.reference) window.reference = { ...window.reference, candles };
        } else window = { ...window, candles };
      }
      const byTime = new Map(history.map(bar => [bar.time, bar]));
      const slots = Array.from({ length: lookback + length }, (_, i) =>
        byTime.get(window.from + (i - lookback) * width) ?? null);
      const values = calculateMfi(slots);
      for (const [i, point] of points.entries()) {
        if (byTime.has(point.time)) point.value = values[i + lookback] ?? null;
      }
    }
    return { ...window, mfi: { period: MFI_PERIOD, points } };
  };
}
