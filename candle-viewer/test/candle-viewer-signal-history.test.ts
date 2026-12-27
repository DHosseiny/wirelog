import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createSignalHistory } from "../src/candle-viewer/signal-history.js";

const anchor = Date.parse("2026-11-06T16:57:42Z");
const target = anchor / 1000;
const minute = Math.floor(target / 60) * 60;
const later = anchor + 3 * 86_400_000;

interface Fixture {
  spot?: number[];
  futures?: number[];
  binance?: number[];
  binanceFutures?: number[];
  spotSeconds?: boolean;
  minutes?: boolean | "busy";
  reference?: "trades" | "tens";
  failure?: "once" | "persistent";
  failFirstProbe?: boolean;
  spotOutage?: boolean;
  futuresOutage?: boolean;
  spotSnapshot?: "unknown" | "empty";
  spotTimestamp?: number;
  failedRange?: [number, number];
  onSpotPage?: (fromMs: number) => Promise<void>;
  recent?: boolean;
}

function fixture(options: Fixture, now = options.recent ? anchor + 180_000 : later) {
  const requests: string[] = [];
  let minuteAttempts = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), params = url.searchParams;
    const path = url.pathname;
    requests.push(path);
    const rows = (offsets: number[], start: number, end: number) => offsets.map(ms => anchor + ms)
      .filter(ms => start <= ms && ms <= end);
    if (path.endsWith("trades.do")) {
      if (options.spotOutage) return new Response(null, { status: 503 });
      if (options.spotSnapshot) return Response.json({ result: "false", error_code: 10008 });
      const start = Number(params.get("time")) + 1 - anchor;
      if (options.onSpotPage) await options.onSpotPage(start);
      if (options.failedRange && start >= options.failedRange[0] && start < options.failedRange[1]) {
        return new Response(null, { status: 503 });
      }
      if (options.failFirstProbe && requests.filter(p => p === path).length === 1) return new Response(null, { status: 503 });
      const data = rows(options.spot ?? [], Number(params.get("time")) + 1, now).slice(0, 500)
        .map((time, i) => ({ id: String(i), time, price: "2.375", qty: "5" }));
      return Response.json({ result: "true", error_code: 0, ts: options.spotTimestamp ?? now, data });
    }
    if (path.endsWith("/trade/list")) {
      return Response.json(options.spotSnapshot === "unknown" ? { code: 50294 } : { code: 200, data: [] });
    }
    if (path.endsWith("/instrument")) {
      if (options.futuresOutage) return new Response(null, { status: 503 });
      return Response.json({ code: 200, data: [{ instrument: {
        baseCurrency: "1000CARDS", instrumentID: "1000CARDSUSDT", exchangeID: "Exchange",
      }, futuresInstrumentExtend: { multiple: 1000 } }] });
    }
    if (path.endsWith("/market/trades")) {
      const { symbol } = JSON.parse(String(init?.body));
      const list = symbol === "1000CARDSUSDT" ? (options.futures ?? []).map(ms => ({
        ts: String(anchor + ms), size: "1.25", execId: String(ms), price: "2100",
      })).reverse() : [];
      return Response.json({ code: 200, data: { list } });
    }
    if (path === "/peaks.json") {
      return Response.json(options.reference ? { "upbit-spot-listing-cards-2026-11-06": true } : {});
    }
    if (path.startsWith("/charts/")) {
      const mk = { v: "other_perp", y: "CARDSUSDT", q: 0.1,
        tr: options.reference === "trades" ? { t: [-100100, 495300], p: [25, 2], v: [3, 1], ve: 1 } : undefined,
        b: { s: [-10, 10], o: [24, 1], h: [25, 2], l: [23, 1], c: [25, 2], v: [5, 1], ve: 0 } };
      return Response.json({ mk, venue: mk.v, venueLabel: "Other Futures", symbol: mk.y, type: "spot_listing",
        cex: "upbit", tk: "CARDS", us: anchor * 1000, t0: anchor });
    }
    if (path.endsWith("/aggTrades")) {
      const offsets = path.startsWith("/fapi") ? options.binanceFutures : options.binance;
      return Response.json(rows(offsets ?? [], Number(params.get("startTime")), Number(params.get("endTime")))
        .map((time, i) => ({ a: i, T: time, p: "7", q: "11" })));
    }
    if (path.endsWith("/klines") && !path.includes("lbk-api")) {
      const start = Number(params.get("startTime")), end = Number(params.get("endTime"));
      const width = params.get("interval") === "1s" ? 1000 : 60_000;
      const available = width === 1000 ? options.spotSeconds : options.minutes;
      return Response.json(available ? [start, end - width + 1].map(time =>
        [time, "7", "7", "7", "7", "11", time + width - 1, null, 2]) : []);
    }
    const spot = path.includes("lbk-api");
    const end = spot ? Number(params.get("to")) / 1000 - 60 : Number(params.get("startDatetime"));
    const from = end - 60 * (Number(params.get(spot ? "size" : "count")) - 1);
    if (options.failure && spot && end > minute + 45_000 && (options.failure === "persistent" || minuteAttempts++ === 0)) {
      return new Response(null, { status: 503 });
    }
    const times = options.minutes === "busy" ? Array.from({ length: 100 }, (_, i) => end - i * 60) :
      options.minutes ? [from, minute - 60, minute, minute + 60, end].filter(t => t >= from && t <= end) : [];
    if (spot) {
      const klines = times.map(time => ({ t: time * 1000, o: "2", h: "3", l: "1", c: "2.5", v: "5" }));
      return Response.json({ code: 200, data: { symbol: params.get("symbol"), interval: "1m", klines } });
    }
    const data = times.map(time => ({ InstrumentID: params.get("instrumentID"), PeriodID: "1m", BeginTime: time,
      OpenPrice: "2000", HighestPrice: "2500", LowestPrice: "1800", ClosePrice: "2100", Volume: "1.25" }));
    return Response.json({ code: 200, data });
  };
  const read = createSignalHistory(fetcher, () => now, async () => []);
  const status: { lbankUnavailable?: true } = {};
  const lookup = (lbankOnly = false, throughMs?: number) => read("CARDS", anchor, lbankOnly, throughMs, status);
  return { requests, status, lookup };
}

test("the full holding period includes the delay, without adding coarse prices to the LBank series", async () => {
  const through = 86_400_500;
  const spot = [-120, 209, ...Array.from({ length: 12_340 }, (_, i) => (i + 1) * 7000 + 1), through + 5_000];
  const { lookup, requests } = fixture({ spot });
  const result = await lookup(true, through);
  assert.equal(result?.venue, "lbank_spot");
  assert.equal(result.incomplete, undefined);
  assert.deepEqual(result.seconds.map(c => c.time - target), spot.map(t => Math.floor(t / 1000)));
  assert.ok(result.trades.some(t => t.timeMs === anchor + 209));
  assert.ok(result.trades.every(t => t.timeMs < anchor + 61_000));
  assert.equal(result.tens.length + result.minutes.length, 0);
  assert.ok(requests.filter(path => path.endsWith("trades.do")).length < 35);

  const { makeChart } = await import(new URL("../../signal-chart.mjs", import.meta.url).href);
  const row = { ticker: "CARDS", timestamp: new Date(anchor).toISOString(), action: "Listing" };
  const chart = makeChart({ ...row, lbank_only: true, lbank_through_ms: through }, result, later);
  assert.equal(chart.lbank_through_ms, through);
  assert.equal(chart.lbank_coverage_ms, 86_406_000);
  assert.equal(chart.stats.coverage_s, 86_406);
  assert.equal(chart.encours, false);
  assert.equal(chart.mk.b, undefined);
  assert.equal(chart.mk.d, undefined);
  const primary = makeChart(row, result, later);
  assert.equal(primary.stats.coverage_s, 86_400);
  assert.equal(primary.lbank_through_ms, undefined);
});

test("a failed fine-history page ends coverage even when later ranges succeed", async () => {
  // Fill the opening page so that the next page has to re-read the final second.
  const { lookup } = fixture({ spot: [-200, ...Array(497).fill(200), 60_001, 120_500, 4_000_500, 9_000_500, 14_400_500],
    failedRange: [61_000, 3_600_000] });
  const result = await lookup(true, 14_400_000);
  assert.equal(result?.incomplete, true);
  assert.deepEqual(result.seconds.map(c => c.time - target), [-1, 0, 60]);
});

test("idle readers share a dense early stretch without losing or repeating any seconds", async () => {
  const spot = [-200, ...Array.from({ length: 20_000 }, (_, i) => i * 1000 + 1), 86_405_001];
  let active = 0, peak = 0, early = 0, earlyPeak = 0;
  const { lookup, requests } = fixture({ spot, onSpotPage: async start => {
    const dense = start >= 4_000_000 && start < 20_000_000;
    peak = Math.max(peak, ++active);
    if (dense) earlyPeak = Math.max(earlyPeak, ++early);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (dense) early--;
    active--;
  } });
  const result = await lookup(true, 86_400_500);
  assert.ok(result);
  assert.equal(result.incomplete, undefined);
  assert.equal(peak, 4);
  assert.ok(earlyPeak >= 2);
  assert.deepEqual(result.seconds.map(c => c.time - target), spot.map(t => Math.floor(t / 1000)));
  assert.ok(result.seconds.every(c => c.volume === "5"));
  assert.ok(requests.filter(path => path.endsWith("trades.do")).length <= 48);
});

test("long LBank lookups choose the longer market on a precision tie without mixing futures and spot", async () => {
  const { lookup } = fixture({ minutes: true, recent: true,
    spot: [-29, 206, 123_006], futures: [-5000, -89, 46, 62_000, 80_000] });
  const result = await lookup(true, 120_500);
  assert.equal(result?.venue, "lbank_spot");
  assert.deepEqual(result.trades.map(t => t.timeMs - anchor), [-29, 206]);
  assert.deepEqual(result.seconds.map(c => c.time - target), [-1, 0, 123]);
  assert.ok(result.seconds.every(c => c.close === "2.375"));
});

test("a quiet market neither creates a last price nor makes a request for every interval", async () => {
  const { lookup, requests } = fixture({ spot: [-29, 206, 75_100] });
  const result = await lookup(true, 86_400_500);
  assert.equal(result?.seconds.at(-1)?.time, target + 75);
  assert.equal(requests.filter(path => path.endsWith("trades.do")).length, 1);
  const { makeChart } = await import(new URL("../../signal-chart.mjs", import.meta.url).href);
  const row = { ticker: "CARDS", timestamp: new Date(anchor).toISOString(), action: "Listing",
    lbank_only: true, lbank_through_ms: 76_500 };
  assert.equal(makeChart(row, result, anchor + 76_600).encours, true);
  const completed = makeChart(row, result, later);
  assert.equal(completed.encours, false);
  assert.equal(completed.lbank_coverage_ms, 76_000);
  for (const ms of [0, -1, 0.1, 172_800_001]) await assert.rejects(lookup(true, ms), /Invalid LBank/);
});

test("the Node worker releases tagged lookups as they finish, and keeps untagged results in order", () => {
  const worker = fileURLToPath(new URL("../../signal-chart.mjs", import.meta.url));
  const preload = `
    globalThis.fetch = async input => {
      const {pathname, searchParams} = new URL(input);
      if (pathname.endsWith("trades.do")) {
        const symbol = searchParams.get("symbol");
        if (symbol === "missing_usdt") return Response.json({result: "true", error_code: 0, ts: ${later}, data: []});
        if (symbol === "offline_usdt") return new Response(null, {status: 503});
        await new Promise(resolve => setTimeout(resolve, 20));
        const data = [-20, 200, 86_403_010].map((offset, id) =>
          ({id: String(id), price: "2", qty: "5", time: ${anchor} + offset}));
        return Response.json({result: "true", error_code: 0, ts: ${later}, data});
      }
      return Response.json({code: 200, data: []});
    };
    Date.now = () => ${later};
  `;
  const row = { ticker: "CARDS", timestamp: new Date(anchor).toISOString(), action: "Listing",
    lbank_only: true, lbank_through_ms: 86_400_500 };
  const input = [{ ...row, lbank_request_id: 0 }, { ...row, ticker: "USDT", lbank_request_id: 1 },
    { ...row, lbank_request_id: 2, lbank_through_ms: -1 }, row, { ...row, ticker: "USDT" },
    { ...row, ticker: "MISSING", lbank_request_id: 3 }, { ...row, ticker: "OFFLINE", lbank_request_id: 4 }];
  const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), worker],
    { input: input.map(r => JSON.stringify(r)).join("\n") + "\n", encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  const tagged = responses.filter(r => r.lbank_request_id != null);
  assert.deepEqual(tagged.map(r => r.lbank_request_id), [1, 2, 0, 3, 4]);
  assert.deepEqual(tagged[0], { chart: null, lbank_request_id: 1 });
  assert.match(tagged[1].error, /Invalid LBank/);
  assert.equal(tagged[2].chart.lbank_coverage_ms, 86_404_000);
  assert.equal(tagged[2].lbank_unavailable, undefined);
  assert.deepEqual(tagged[3], { chart: null, lbank_unavailable: true, lbank_request_id: 3 });
  assert.deepEqual(tagged[4], { chart: null, lbank_request_id: 4 });
  const untagged = responses.filter(r => r.lbank_request_id == null);
  assert.equal(untagged[0].chart.tk, "CARDS");
  assert.equal(untagged[1].chart, null);
});

test("only complete, mature LBank misses can be remembered", async () => {
  const cases: Fixture[] = [{}, { spotSnapshot: "unknown" }, { minutes: "busy" }, { spot: [12] }, { spot: [-104, 85_000] }];
  for (const options of cases) {
    const { lookup, status } = fixture(options);
    assert.equal(await lookup(true, 86_400_500), null);
    assert.equal(status.lbankUnavailable, true, JSON.stringify(options));
  }
  const recent = fixture({ recent: true });
  assert.equal(await recent.lookup(true, 10_000), null);
  assert.equal(recent.status.lbankUnavailable, undefined);
  const justClosed = fixture({}, anchor + 86_400_000 + 61_000);
  assert.equal(await justClosed.lookup(true, 86_400_000), null);
  assert.equal(justClosed.status.lbankUnavailable, true);
  assert.equal(await justClosed.lookup(true, 86_400_500), null);
  assert.equal(justClosed.status.lbankUnavailable, undefined);
});

test("outages, narrowed probes, truncated pages and uncertain snapshots leave misses retryable", async () => {
  const cases: Fixture[] = [
    { spotOutage: true }, { futuresOutage: true }, { failFirstProbe: true }, { failedRange: [-60_000, -10_000] },
    { spotSnapshot: "empty" }, { minutes: true }, { spotTimestamp: anchor + 60_000 },
    { spot: Array(500).fill(-10_000) }, { spot: Array.from({ length: 4000 }, (_, i) => i + 1) },
  ];
  for (const options of cases) {
    const { lookup, status } = fixture(options);
    assert.equal(await lookup(true, 86_400_500), null);
    assert.equal(status.lbankUnavailable, undefined, JSON.stringify(options).slice(0, 80));
  }
});

test("primary charts distinguish a durable LBank miss from the existing same-job shortcut", async () => {
  const { makeChart } = await import(new URL("../../signal-chart.mjs", import.meta.url).href);
  const row = { ticker: "CARDS", timestamp: new Date(anchor).toISOString(), action: "Listing" };
  const cases: [Fixture, true | undefined][] = [
    [{}, true], [{ spotSnapshot: "unknown" }, true], [{ minutes: true }, undefined], [{ recent: true }, undefined],
    [{ failFirstProbe: true }, undefined], [{ spotSnapshot: "empty" }, undefined], [{ spot: Array(500).fill(-10_000) }, undefined],
  ];
  for (const [options, verified] of cases) {
    const { lookup } = fixture({ ...options, reference: "trades" });
    const chart = makeChart(row, await lookup(), later);
    assert.equal(chart.lbank_unavailable, true);
    assert.equal(chart.lbank_unavailable_verified, verified);
  }
});

test("LBank-only lookups keep verified one-second prices even when other venues have finer trades", async () => {
  const { lookup, requests } = fixture({ spot: [-1000, 0, 94_000], minutes: true, reference: "trades", binance: [-3, 10] });
  const result = await lookup(true);
  assert.equal(result?.venue, "lbank_spot");
  assert.equal(result.resolutionSeconds, 1);
  assert.deepEqual(result.seconds.map(bar => bar.time - target), [-1, 0, 94]);
  assert.equal(result.trades.length + result.tens.length + result.minutes.length, 0);
  assert.ok(requests.every(path => /\/(?:trades\.do|instrument|KLinelst|market\/trades)$/.test(path)));
});

test("LBank-only lookups preserve bundled futures prints and never extend them with minute prices", async () => {
  const { lookup } = fixture({ recent: true, spot: [-29, 206], minutes: true,
    futures: [-5000, -89, 46, 62_000, 80_000] });
  const result = await lookup(true);
  assert.equal(result?.venue, "lbank_perp");
  assert.equal(result.symbol, "1000CARDSUSDT");
  assert.equal(result.resolutionSeconds, 0);
  assert.deepEqual(result.trades.map(t => t.timeMs - anchor), [-89, 46, 62_000]);
  assert.equal(result.tens.length + result.minutes.length, 0);
});

test("a missing LBank market cannot fall back to minute bars, the archive or Binance", async () => {
  const { lookup, requests } = fixture({ spot: [12], minutes: true, reference: "trades", binance: [-3, 10] });
  assert.equal(await lookup(true), null);
  assert.ok(requests.every(path => /\/(?:trades\.do|instrument|KLinelst|market\/trades)$/.test(path)));
  assert.equal((await lookup())?.lbankUnavailable, true);
  const recoverable = await fixture({ spotOutage: true, reference: "trades" }).lookup();
  assert.equal(recoverable?.venue, "other_perp");
  assert.equal(recoverable.lbankUnavailable, undefined);
  const competing = await fixture({ spot: [-1000, 0], reference: "trades" }).lookup();
  assert.equal(competing?.venue, "other_perp");
  assert.equal(competing.lbankUnavailable, undefined);
});

test("LBank spot prints win, retain offsets and use only the selected instrument for all later windows", async () => {
  const { lookup, requests } = fixture({ spot: [-125_100, -29, 206, 576, 779, 94_003], minutes: true, failure: "once" });
  const result = await lookup();
  assert.equal(result?.venue, "lbank_spot");
  assert.equal(result.resolutionSeconds, 0);
  assert.equal(result.incomplete, undefined);
  assert.equal(result.symbol, "cards_usdt");
  assert.deepEqual(result.trades.map(t => t.timeMs - anchor), [-125_100, -29, 206, 576, 779, 94_003]);
  assert.equal(result.seconds.find(bar => bar.time === target)?.volume, "15");
  assert.equal(result.minutes.at(-1)?.time, minute + 86_400);
  assert.ok(result.minutes.every(bar => bar.volume === "5"));
  assert.equal(requests.filter(path => path.includes("klines")).length, 3);
  assert.ok(!requests.some(path => path.includes("aggTrades") || path.includes("peaks")));
});

test("the first minute resumes after a dense probe and a failed extension remains eligible for refresh", async () => {
  const spot = Array.from({ length: 4000 }, (_, i) => -59_940 + i * 16);
  spot.push(42_003);
  const result = await fixture({ spot, minutes: true, failure: "persistent" }).lookup();
  assert.deepEqual(result?.trades.map(t => t.timeMs - anchor), spot);
  assert.equal(result.incomplete, true);
});

test("a failed opening probe retries near time zero before falling back to a coarser market", async () => {
  const spot = [-28_000, -29, 206, 33_000];
  const result = await fixture({ spot, failFirstProbe: true, minutes: true }).lookup();
  assert.equal(result?.venue, "lbank_spot");
  assert.deepEqual(result.trades.map(t => t.timeMs - anchor), spot);
  assert.equal(result.incomplete, undefined);
});

test("futures wins equal timestamp precision including bundled markets, whole-second fills cannot displace finer spot prints", async () => {
  for (const fine of [true, false]) {
    const { lookup } = fixture({ recent: true, spot: [-29, 206], minutes: true,
      futures: fine ? [-5000, -89, 46, 5000] : [-5000, -1000, 1000, 5000] });
    const result = await lookup();
    assert.equal(result?.symbol, fine ? "1000CARDSUSDT" : "cards_usdt");
    assert.ok(result?.minutes.every(bar => bar.volume === (fine ? "1.25" : "5")));
  }
});

test("archive prints beat Binance prints, and Binance seconds beat an archive of only ten-second bars", async () => {
  const printed = await fixture({ binance: [-101, 202], reference: "trades" }).lookup();
  assert.equal(printed?.venue, "other_perp");
  assert.equal(printed.trades[1]?.quantity, "0.4");
  assert.equal(printed.trades[1]?.timeMs, anchor + 395.2);
  assert.equal(printed.seconds.find(bar => bar.time === target)?.close, "2.7");
  const seconds = await fixture({ reference: "tens", spotSeconds: true, minutes: true }).lookup();
  assert.equal(seconds?.venue, "binance_spot");
  assert.equal(seconds.resolutionSeconds, 1);
  assert.equal(seconds.trades.length, 0);
  assert.ok(seconds.minutes.every(b => b.volume === "11"));
  const tens = await fixture({ reference: "tens", minutes: true }).lookup();
  assert.equal(tens?.venue, "other_perp");
  assert.equal(tens.resolutionSeconds, 10);
});

test("Binance trades beat minute history and preserve exchange order for a futures tie", async () => {
  const result = await fixture({ recent: true, minutes: true, binance: [-33, 215], binanceFutures: [-28, 302] }).lookup();
  assert.equal(result?.venue, "binance_perp");
  assert.deepEqual(result.trades.map(t => t.timeMs - anchor), [-28, 302]);
  assert.ok(result.minutes.every(b => b.volume === "11"));
});

test("minute-only selection uses LBank futures and never creates trades or finer bars", async () => {
  const result = await fixture({ minutes: true }).lookup();
  assert.equal(result?.venue, "lbank_perp");
  assert.equal(result.resolutionSeconds, 60);
  assert.equal(result.symbol, "1000CARDSUSDT");
  assert.equal(result.trades.length + result.seconds.length + result.tens.length, 0);
  assert.ok(result.minutes.some(bar => bar.close === "2100"));
});

test("missing and late histories return null while a complete service outage is an error", async () => {
  assert.equal(await fixture({ spot: [15 * 3_600_000] }).lookup(), null);
  assert.equal(await fixture({ spot: [-89, -12], binance: [10, 20] }).lookup(), null);
  const read = createSignalHistory(async () => { throw new Error("offline"); }, () => later);
  for (const ticker of ["USDT", "SUSDT", "A".repeat(41)]) {
    assert.equal(await read(ticker, anchor), null);
  }
  await assert.rejects(read("CARDS", anchor), /Could not retrieve signal market history/);
  await assert.rejects(read("CARDS", anchor, true), /Could not retrieve LBank signal history/);
});
