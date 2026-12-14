import type { Candle } from "./candles.js";
import { decodeListingChart } from "./cryptolisting-chart.js";

const ASSETS = "https://static.cryptolisting.ws";
const INDEX = ASSETS + "/peaks.json";
const CACHE_MS = 5 * 60_000;
const caches = new WeakMap<typeof fetch, Map<string, { value: unknown; expires: number }>>();

async function readAsset(url: string, limit: number, fetcher: typeof fetch, signal: AbortSignal): Promise<unknown> {
  let cache = caches.get(fetcher);
  if (!cache) { cache = new Map(); caches.set(fetcher, cache); }
  const cached = cache.get(url);
  if (cached && performance.now() < cached.expires) return cached.value;
  const response = await fetcher(url, { signal, redirect: "error" });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) { void reader.cancel().catch(() => {}); return; }
    chunks.push(value);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  // The viewer shares a small heap with its chart service. Keep the index and at most two chart documents.
  if (url !== INDEX && !cache.has(url)) {
    const chartKeys = [...cache.keys()].filter(key => key !== INDEX);
    if (chartKeys.length >= 2) cache.delete(chartKeys[0]!);
  }
  cache.set(url, { value, expires: performance.now() + CACHE_MS });
  return value;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export interface ListingReference {
  venue: string;
  venueId?: string;
  symbol: string;
  candles: Candle[];
  url: string;
}

export async function getListingDocuments(coin: string, from: number, to: number, fetcher: typeof fetch = fetch) {
  const signal = AbortSignal.timeout(5_000);
  try {
    const index = object(await readAsset(INDEX, 256 * 1024, fetcher, signal));
    if (!index) return [];
    // The official listingSlug function hex-encodes the UTF-8 bytes of non-ASCII tickers.
    const ticker = coin.toLowerCase();
    const slugTicker = /^[a-z0-9]+$/.test(ticker) ? ticker : "u-" + Buffer.from(ticker).toString("hex");
    const earliest = new Date((from - 3600) * 1000).toISOString().slice(0, 10);
    const latest = new Date((to + 180) * 1000).toISOString().slice(0, 10);
    const slugs = Object.keys(index).filter(slug => {
      const day = slug.slice(-10);
      return day >= earliest && day <= latest && /^[a-z0-9-]{1,150}$/.test(slug) && slug.endsWith(`-${slugTicker}-${day}`);
    }).slice(0, 4);
    const matches = await Promise.all(slugs.map(async slug => {
      try {
        const raw = object(await readAsset(`${ASSETS}/charts/${slug}.json`, 2 * 1024 * 1024, fetcher, signal));
        if (!raw || typeof raw.us !== "number" || !Number.isSafeInteger(raw.us) || raw.tk !== coin
          || typeof raw.cex !== "string" || typeof raw.type !== "string") return;
        const day = new Date(Math.floor(raw.us / 1000)).toISOString().slice(0, 10);
        if (slug !== `${raw.cex.toLowerCase()}-${raw.type.replaceAll("_", "-")}-${slugTicker}-${day}`) return;
        return { raw, detected: raw.us / 1_000_000, slug };
      } catch { /* A missing or malformed optional chart does not affect other matching listings. */ }
    }));
    return matches.filter(match => match !== undefined);
  } catch { return []; } // Optional chart data must not prevent displaying an LBank window.
}

export async function getListingReference(
  coin: string, from: number, to: number, nowMs: number, fetcher: typeof fetch = fetch,
  width: 1 | 10 = 1,
): Promise<ListingReference | undefined> {
  const center = (from + to) / 2;
  const matches = [];
  for (const { raw, detected, slug } of await getListingDocuments(coin, from, to, fetcher)) {
    const tier = object(object(raw.mk)?.a);
    const hourly = (width === 10 || Number.isInteger(detected)) && tier && ["s", "o", "h", "l", "c"].every(k => Array.isArray(tier[k]));
    // Fractional relative OHLC buckets can fit a UTC ten-second candle; individual UTC seconds require trade prints.
    if (detected - (hourly ? 180 : 1) >= to + 1 || detected + (hourly ? 3600 : 10) < from) continue;
    const chart = decodeListingChart(raw, coin, from, to, nowMs, width);
    if (chart && typeof raw.venue === "string") matches.push({ distance: Math.abs(detected - center),
      chart: { ...chart, venueId: raw.venue, url: `https://cryptolisting.ws/listings/${slug}/` } });
  }
  return matches.sort((a, b) =>
    Number(b.chart.candles.length > 0) - Number(a.chart.candles.length > 0) || a.distance - b.distance)[0]?.chart;
}
