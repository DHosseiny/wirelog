import Big from "big.js";
import type { readBinanceCandles, readBinanceVolume } from "./binance.js";
import { INTERVAL_SECONDS, type Candle, type CandleWindow } from "./candles.js";
import type { getListingReference, ListingReference } from "./cryptolisting.js";
import type { readLbankVolume } from "./lbank-volume.js";

type Market = "spot" | "futures";
type VolumeWindow = Pick<CandleWindow, "coin" | "symbol" | "interval" | "multiplier"> & { market: Market | null };
type Reference = ListingReference & { provider: "CryptoListing.ws" | "Binance" };
interface Readers {
  readReference: typeof getListingReference;
  readBinance: typeof readBinanceCandles;
  lbankVolume: typeof readLbankVolume;
  binanceVolume: typeof readBinanceVolume;
}

function marketId(exchange: "binance" | "lbank", market: Market) {
  return `${exchange}_${market === "spot" ? "spot" : "perp"}`;
}

function pair(symbol: string) {
  return symbol.toUpperCase().replace(/[_-]USDT$/, "USDT");
}

function candleVolumes(candles: Candle[]) {
  const volumes = new Map<number, string>();
  for (const bar of candles) {
    if (!bar.partial && !bar.volumeProxy && bar.volume !== null) volumes.set(bar.time, bar.volume);
  }
  return volumes;
}

export async function fillMissingVolumes(
  bars: Candle[], window: VolumeWindow, reference: Reference | undefined, now: number, readers: Readers,
): Promise<Candle[]> {
  const missing = new Set(bars.filter(bar => bar.volume === null).map(bar => bar.time));
  if (!missing.size) return bars;
  const { coin, interval, multiplier } = window;
  const symbol = reference?.symbol ?? window.symbol;
  const coinPair = `${coin}USDT`;
  if (reference && pair(symbol) !== coinPair) return bars;
  const priceVenue = reference?.provider === "Binance"
    ? marketId("binance", reference.venue === "Binance Futures" ? "futures" : "spot")
    : reference ? reference.venueId : window.market && marketId("lbank", window.market);
  const preferred: Market = priceVenue?.endsWith("_spot") ? "spot" : "futures";
  const recovered = new Map<number, Pick<Candle, "volume" | "volumeSource" | "volumeProxy">>();

  function apply(volumes: Map<number, string>, venue: string | undefined, instrument: string, units: number, label: string) {
    const sameMarket = !!venue && venue === priceVenue && pair(instrument) === pair(symbol);
    for (const [time, quantity] of volumes) {
      if (!missing.delete(time)) continue;
      const volume = units === multiplier ? quantity : new Big(quantity).times(new Big(units).div(multiplier)).toString();
      recovered.set(time, { volume, volumeSource: label, ...(sameMarket ? {} : { volumeProxy: true }) });
    }
  }

  async function binance(market: Market) {
    const venue = marketId("binance", market);
    const label = market === "spot" ? "Binance Spot" : "Binance Futures";
    if (missing.size && !(reference?.provider === "Binance" && venue === priceVenue)) {
      const candles = await readers.readBinance(coin, market, interval, Math.min(...missing), Math.max(...missing), now).catch(() => []);
      apply(candleVolumes(candles), venue, coinPair, 1, label);
    }
    if (missing.size) {
      const volumes = await readers.binanceVolume(coin, market, interval, Math.min(...missing), Math.max(...missing), now).catch(() => new Map());
      apply(volumes, venue, coinPair, 1, `${label} (alternate klines)`);
    }
  }

  async function lbank(market: Market) {
    if (!missing.size) return;
    const venue = marketId("lbank", market);
    // Archive symbols are unbundled. Native LBank windows can use a separate bundled futures contract.
    const useWindowContract = market === window.market && !(reference && priceVenue === venue);
    const instrument = useWindowContract ? window.symbol : market === "spot" ? `${coin.toLowerCase()}_usdt` : coinPair;
    const volumes = await readers.lbankVolume(instrument, market, interval, Math.min(...missing), Math.max(...missing), now).catch(() => new Map());
    apply(volumes, venue, instrument, useWindowContract ? multiplier : 1, `LBank ${market === "spot" ? "Spot" : "Futures"} (public API v3)`);
  }

  const lbankPrice = priceVenue === marketId("lbank", preferred);
  const binancePrice = priceVenue === marketId("binance", preferred);
  if (lbankPrice) await lbank(preferred);
  if (binancePrice) await binance(preferred);

  if (missing.size && reference?.provider !== "CryptoListing.ws" && (interval === "1s" || interval === "10s")) {
    const width = INTERVAL_SECONDS[interval];
    const archive = await readers.readReference(coin, Math.min(...missing), Math.max(...missing) + width - 1, now, undefined,
      interval === "10s" ? 10 : 1).catch(() => undefined);
    if (archive && pair(archive.symbol) === coinPair) {
      apply(candleVolumes(archive.candles), archive.venueId, archive.symbol, 1, `${archive.venue} via CryptoListing.ws`);
    }
  }
  if (!binancePrice && missing.size) await binance(preferred);
  if (!lbankPrice && missing.size) await lbank(preferred);
  if (missing.size) await binance(preferred === "spot" ? "futures" : "spot");
  return bars.map(bar => recovered.has(bar.time) && bar.volume === null ? { ...bar, ...recovered.get(bar.time) } : bar);
}
