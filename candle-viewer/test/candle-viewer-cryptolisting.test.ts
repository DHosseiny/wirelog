import assert from "node:assert/strict";
import test from "node:test";
import { getListingReference } from "../src/candle-viewer/cryptolisting.js";

const origin = "https://static.cryptolisting.ws";
const index = origin + "/peaks.json";
const slug = "upbit-spot-listing-nil-2026-10-27";
const chartUrl = (key: string) => `${origin}/charts/${key}.json`;
const detected = Date.UTC(2026, 9, 27, 23, 59, 59) / 1000;
const now = (detected + 3600) * 1000;

function chart(ticker = "NIL", at = detected) {
  const us = at * 1_000_000 + 500_000;
  return {
    tk: ticker, us, t0: Math.floor(us / 1000), cex: "upbit", type: "spot_listing",
    venue: "binance_perp", venueLabel: "Binance Futures", symbol: ticker + "USDT",
    mk: { v: "binance_perp", y: ticker + "USDT", q: 0.01, tr: {
      t: [-750_000, 750_000, 1_500_000, 1_500_000], p: [100, 1, 3, 4], v: [1, 2, 3, 4], ve: 0,
    } },
  };
}

function fixtures(assets: Record<string, unknown>) {
  const requests: string[] = [];
  const signals = new Set<AbortSignal>();
  const fetcher: typeof fetch = async (input, init) => {
    const key = String(input);
    requests.push(key);
    assert.equal(init?.redirect, "error");
    signals.add(init!.signal!);
    return key in assets ? Response.json(assets[key]) : new Response(null, { status: 404 });
  };
  return { fetcher, requests, signals };
}

test("looks up an indexed coin across UTC midnight and reuses its public assets", async () => {
  const unrelated = "upbit-spot-listing-vanil-2026-10-27";
  const { fetcher, requests, signals } = fixtures({ [index]: { [slug]: [1], [unrelated]: [2] }, [chartUrl(slug)]: chart() });
  const read = () => getListingReference("NIL", detected + 1, detected + 2, now, fetcher);
  const reference = await read();
  assert.ok(reference);
  assert.equal(reference.symbol, "NILUSDT");
  assert.equal(reference.venueId, "binance_perp");
  assert.equal(reference.url, `https://cryptolisting.ws/listings/${slug}/`);
  assert.deepEqual(requests, [index, chartUrl(slug)]);
  assert.equal(signals.size, 1);
  assert.deepEqual(await read(), reference);
  assert.equal(requests.length, 2);
});

test("selects the nearest eligible event using its actual detection timestamp", async () => {
  const other = "bithumb-spot-listing-nil-2026-10-27";
  const { fetcher } = fixtures({ [index]: { [other]: true, [slug]: true },
    [chartUrl(other)]: { ...chart("NIL", detected - 1), cex: "bithumb" }, [chartUrl(slug)]: chart() });
  const result = await getListingReference("NIL", detected, detected + 1, now, fetcher);
  assert.equal(result?.url, `https://cryptolisting.ws/listings/${slug}/`);
  assert.equal(await getListingReference("NIL", detected + 600, detected + 620, now, fetcher), undefined);
});

test("ten-second lookup can use fractional relative OHLC well beyond the raw trade capture", async () => {
  const raw = chart();
  const { fetcher } = fixtures({ [index]: { [slug]: true }, [chartUrl(slug)]: { ...raw, mk: { ...raw.mk,
    a: { s: [602], o: [100], h: [105], l: [98], c: [102], v: [12], ve: 0 } } } });
  const bucket = Math.floor((detected + 602) / 10) * 10;
  assert.equal(await getListingReference("NIL", bucket, bucket + 9, now, fetcher), undefined);
  const result = await getListingReference("NIL", bucket, bucket + 9, now, fetcher, 10);
  assert.deepEqual(result?.candles, [
    { time: bucket, open: "1", high: "1.05", low: "0.98", close: "1.02", volume: "12", complete: true, partial: true },
  ]);
  const priceOnly = fixtures({ [index]: { [slug]: true }, [chartUrl(slug)]: { ...raw, mk: { ...raw.mk,
    a: { s: [602], o: [100], h: [105], l: [98], c: [102] } } } });
  const recovered = await getListingReference("NIL", bucket, bucket + 9, now, priceOnly.fetcher, 10);
  assert.deepEqual(recovered?.candles, [{ ...result.candles[0], volume: null }]);
});

test("prefers a nearby chart with usable seconds to a closer empty capture", async () => {
  const other = "bithumb-spot-listing-nil-2026-10-27";
  const raw = chart();
  const { fetcher } = fixtures({ [index]: { [slug]: true, [other]: true },
    [chartUrl(slug)]: { ...raw, mk: { v: raw.venue, y: raw.symbol, q: raw.mk.q } },
    [chartUrl(other)]: { ...chart("NIL", detected - 1), cex: "bithumb" } });
  const reference = await getListingReference("NIL", detected + 1, detected + 1, now, fetcher);
  assert.equal(reference?.url, `https://cryptolisting.ws/listings/${other}/`);
  assert.equal(reference.candles.length, 1);
});

test("returns source metadata when a nearby indexed chart has no complete seconds", async () => {
  const raw = chart();
  const { fetcher } = fixtures({ [index]: { [slug]: true }, [chartUrl(slug)]: {
    ...raw, mk: { v: raw.venue, y: raw.symbol, q: raw.mk.q },
  } });
  const result = await getListingReference("NIL", detected, detected + 1, now, fetcher);
  assert.equal(result?.venue, "Binance Futures");
  assert.deepEqual(result.candles, []);
});

test("never treats a different ticker in the chart document as a match", async () => {
  const { fetcher } = fixtures({ [index]: { [slug]: true }, [chartUrl(slug)]: chart("OTHER") });
  assert.equal(await getListingReference("NIL", detected, detected + 1, now, fetcher), undefined);
});

test("matches the publisher's UTF-8 ticker slugs and treats unavailable chart data as optional", async () => {
  const unicodeSlug = "binance-futures-listing-u-e7899be69da5-2026-10-27";
  const { requests, fetcher } = fixtures({ [index]: { [unicodeSlug]: true } });
  assert.equal(await getListingReference("牛来", detected, detected + 1, now, fetcher), undefined);
  assert.deepEqual(requests, [index, chartUrl(unicodeSlug)]);
});

test("rejects an oversized body even without a Content-Length header", async () => {
  let cancelled = false;
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); },
    cancel() { cancelled = true; } });
  const fetcher: typeof fetch = async () => new Response(stream);
  assert.equal(await getListingReference("NIL", detected, detected + 10, now, fetcher), undefined);
  assert.ok(cancelled);
});
