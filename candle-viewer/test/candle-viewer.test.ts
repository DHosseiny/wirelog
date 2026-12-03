import test from "node:test";
import assert from "node:assert/strict";
import { aggregateTenSecondCandles, AppError, createCandleService, normalizeCandles, normalizeCoin, parseContracts, parseTarget, resolveContract } from "../src/candle-viewer/candles.js";

const AT = "2026-11-09T13:30";
const TARGET = 1_794_218_400;
const NOW = Date.parse("2026-11-10T12:00:00Z");
const catalogRow = (base = "BTC", multiplier = 1, alias = base) => ({ instrument: { instrumentID: `${base}USDT`, baseCurrency: base, exchangeID: "Exchange" }, futuresInstrumentExtend: { multiple: multiplier, instrumentAlias: alias } });
const bar = (time = TARGET, symbol = "BTCUSDT") => ({ BeginTime: time, InstrumentID: symbol, PeriodID: "1m", OpenPrice: "10.10", HighestPrice: "10.50", LowestPrice: "10.00", ClosePrice: "10.20", Volume: "123.400" });
const bars = (symbol = "BTCUSDT") => Array.from({ length: 40 }, (_, i) => bar(TARGET + (i - 19) * 60, symbol));
const spotBars = () => bars().map(b => ({ t: b.BeginTime * 1000, o: b.OpenPrice, h: b.HighestPrice, l: b.LowestPrice, c: b.ClosePrice, v: b.Volume }));
const ok = (data: unknown) => Response.json({ code: 200, data });

function fakeService(responses: Array<Response | Error>, now = NOW, monotonic = () => 0, options?: Parameters<typeof createCandleService>[3]) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    calls.push({ url: new URL(String(input)), init });
    const next = responses.shift();
    if (!next) throw new Error("Unexpected extra request");
    if (next instanceof Error) throw next;
    return next;
  };
  return { get: createCandleService(fetcher, () => now, monotonic, { windowSize: 40, ...options }), calls };
}

test("wall-clock inputs always use UTC+03:30, including historical summers", () => {
  assert.equal(parseTarget(AT, NOW), TARGET);
  assert.equal(parseTarget(AT + ":37", NOW), TARGET + 37);
  assert.equal(parseTarget("2020-07-01T13:30", NOW), Date.parse("2020-07-01T10:00:00Z") / 1000);
  for (const invalid of ["2026-02-30T13:30", "2026-11-09T25:30", "2026-11-09T13:30:60", "nonsense", "2027-01-01T00:00"]) {
    assert.throws(() => parseTarget(invalid, NOW), (e: unknown) => e instanceof AppError && e.status === 400);
  }
});

test("coin input accepts tickers and USDT pairs without altering multiplier prefixes", () => {
  for (const input of ["btc", " BTC ", "BTCUSDT", "BTC/USDT", "btc_usdt", "$BTC"]) assert.equal(normalizeCoin(input), "BTC");
  assert.equal(normalizeCoin("1000SATS"), "1000SATS");
  assert.equal(normalizeCoin("币安人生"), "币安人生");
  assert.equal(normalizeCoin("$A\u0301भारत/USDT"), "Áभारत");
  assert.equal(normalizeCoin("𐐀".repeat(40)), "𐐀".repeat(40));
  for (const input of ["", "USDT", "BTC?symbol=ETH", "<script>", "\u0345ABC", "A".repeat(41), "ß".repeat(21)]) {
    assert.throws(() => normalizeCoin(input));
  }
});

test("resolve native bundled futures, exact symbols, aliases and absent historical symbols", () => {
  const contracts = parseContracts([catalogRow(), catalogRow("1000000BABYDOGE", 1_000_000, "1MBABYDOGE")]);
  for (const input of ["BABYDOGE", "1000000BABYDOGE", "1MBABYDOGE"]) {
    const match = resolveContract(input, contracts);
    assert.equal(match.symbol, "1000000BABYDOGEUSDT");
    assert.equal(match.coin, "BABYDOGE");
    assert.equal(match.multiplier, 1_000_000);
  }
  assert.equal(resolveContract("BTC", contracts).symbol, "BTCUSDT");
  assert.equal(resolveContract("OLDCOIN", contracts).symbol, "OLDCOINUSDT");
  const ambiguous = parseContracts([catalogRow("1000TEST", 1000), catalogRow("1000000TEST", 1_000_000)]);
  assert.throws(() => resolveContract("TEST", ambiguous), /Several futures/);
  assert.equal(resolveContract("1000TEST", ambiguous).symbol, "1000TESTUSDT");
  assert.equal(parseContracts([catalogRow("1000X", 1)])[0]?.coin, "1000X");
});

test("futures request uses public headers, inclusive seconds and exactly 40 candles", async () => {
  const { get, calls } = fakeService([ok([catalogRow()]), ok(bars())]);
  const result = await get("BTC", AT);
  assert.equal(result.market, "futures");
  assert.equal(result.targetTime, TARGET);
  assert.equal(result.from, TARGET - 19 * 60);
  assert.equal(result.to, TARGET + 20 * 60);
  assert.equal(result.candles.length, 40);
  assert.equal(result.candles[19]?.time, TARGET);
  assert.deepEqual(result.missingMinutes, []);
  assert.equal(result.candles[19]?.open, "10.10");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(calls[0]?.init.body, '{"ProductGroup":"SwapU"}');
  const call = calls[1]!;
  assert.equal(call.url.searchParams.get("startDatetime"), String(TARGET + 20 * 60));
  assert.equal(call.url.searchParams.get("type"), "1m");
  assert.equal(call.url.searchParams.get("count"), "40");
  assert.deepEqual(call.init.headers, { source: "4", versionFlage: "true" });
});

for (const { interval, seconds, target } of [
  { interval: "5m", seconds: 300, target: TARGET + 900 },
  { interval: "15m", seconds: 900, target: TARGET + 900 },
  { interval: "1h", seconds: 3600, target: TARGET },
] as const) {
  test(`${interval} candles align to their exchange boundary and stay forming until the next interval`, async () => {
    const window = Array.from({ length: 40 }, (_, i) => target + (i - 19) * seconds);
    const { get, calls } = fakeService([
      ok([catalogRow()]), ok(window.map(time => ({ ...bar(time), PeriodID: interval }))),
    ], (TARGET + 19 * 60 + 30) * 1000);
    const result = await get("BTC", "2026-11-09T13:49", interval);
    assert.equal(result.interval, interval);
    assert.equal(result.market, "futures");
    assert.equal(result.targetTime, target);
    assert.equal(result.targetAvailable, true);
    assert.equal(result.from, target - 19 * seconds);
    assert.equal(result.to, target + 20 * seconds);
    assert.deepEqual(result.candles.map(candle => candle.time), window.slice(0, 20));
    assert.deepEqual(result.missingMinutes, window.slice(20));
    assert.equal(result.candles.at(-1)?.complete, false);
    assert.equal(result.candles.at(-2)?.complete, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.url.searchParams.get("type"), interval);
    assert.equal(calls[1]?.url.searchParams.get("count"), "40");
    assert.equal(calls[1]?.url.searchParams.get("startDatetime"), String(target + 20 * seconds));
  });
}

test("valid futures response missing the target triggers spot with exclusive milliseconds", async () => {
  const { get, calls } = fakeService([ok([catalogRow()]), ok([bar(TARGET - 60)]), ok({ symbol: "btc_usdt", interval: "1m", klines: spotBars() })]);
  const result = await get("BTC", AT);
  assert.equal(result.market, "spot");
  assert.equal(result.fallbackReason, "no-futures-candle");
  assert.equal(result.candles.length, 40);
  assert.equal(result.candles[19]?.time, TARGET);
  assert.equal(calls[2]?.url.searchParams.get("to"), String((TARGET + 21 * 60) * 1000));
  assert.equal(calls[2]?.url.searchParams.get("interval"), "1m");
  assert.equal(calls[2]?.url.searchParams.get("size"), "40");
  assert.equal(calls[2]?.init.headers, undefined);
});

test("a trailing MFI query uses only the requested bars and preserves each exchange cutoff", async () => {
  const endTime = TARGET - 60;
  for (const market of ["futures", "spot"] as const) {
    const data = market === "futures" ? bars() : { symbol: "btc_usdt", interval: "1m", klines: spotBars() };
    const { get, calls } = fakeService([ok([catalogRow()]), ok(data)]);
    const result = await get("BTC", { endTime, count: 15 }, "1m", market);
    assert.equal(result.from, TARGET - 15 * 60);
    assert.equal(result.targetTime, endTime);
    assert.equal(result.to, endTime);
    assert.equal(result.candles.length, 15);
    assert.equal(result.candles.at(-1)?.time, endTime);
    const params = calls[1]!.url.searchParams;
    assert.equal(params.get(market === "futures" ? "count" : "size"), "15");
    if (market === "futures") assert.equal(params.get("startDatetime"), String(endTime));
    else assert.equal(params.get("to"), String(TARGET * 1000));
  }
});

test("viewer accepts ORBIO spot opens outside the reported range without changing prices", async () => {
  const at = "2026-11-09T03:42";
  const target = parseTarget(at, NOW);
  const klines = [
    { t: target * 1000, o: "0.024811", h: "0.024809", l: "0.024807", c: "0.024807", v: "4029.23" },
    { t: (target + 60) * 1000, o: "0.030826", h: "0.030838", l: "0.030837", c: "0.030838", v: "7703.92" },
  ];
  const responses = (rows = klines) => [ok([]), ok([]), ok({ symbol: "orbio_usdt", interval: "1m", klines: rows })];
  const viewer = { allowSpotOpenOutsideRange: true };
  const result = await fakeService(responses(), NOW, undefined, viewer).get("ORBIO", at);
  assert.equal(result.market, "spot");
  assert.equal(result.targetAvailable, true);
  assert.deepEqual(result.candles, klines.map(row => ({
    time: row.t / 1000, open: row.o, high: row.h, low: row.l, close: row.c, volume: row.v, complete: true,
  })));
  await assert.rejects(fakeService(responses()).get("ORBIO", at), /Invalid candle price range/);
  await assert.rejects(fakeService(responses([{ ...klines[0]!, c: "0.024810" }]), NOW, undefined, viewer).get("ORBIO", at), /Invalid candle price range/);
  await assert.rejects(fakeService([ok([catalogRow()]), ok([{ ...bar(), OpenPrice: "11" }])], NOW, undefined, viewer).get("BTC", AT), /Invalid candle price range/);
});

for (const { interval, seconds } of [
  { interval: "5m", seconds: 300 },
  { interval: "15m", seconds: 900 },
  { interval: "1h", seconds: 3600 },
] as const) {
  test(`${interval} spot fallback uses the following interval as its exclusive cutoff`, async () => {
    const klines = [{ t: TARGET * 1000, o: "10.10", h: "10.50", l: "10.00", c: "10.20", v: "123.400" }];
    const { get, calls } = fakeService([
      ok([catalogRow()]), ok([{ ...bar(TARGET - seconds), PeriodID: interval }]), ok({ symbol: "btc_usdt", interval, klines }),
    ]);
    const result = await get("BTC", AT, interval);
    assert.equal(result.market, "spot");
    assert.equal(result.fallbackReason, "no-futures-candle");
    assert.equal(result.interval, interval);
    assert.equal(result.targetAvailable, true);
    assert.deepEqual(result.candles.map(candle => candle.time), [TARGET]);
    assert.equal(calls[2]?.url.searchParams.get("to"), String((TARGET + 21 * seconds) * 1000));
    assert.equal(calls[2]?.url.searchParams.get("interval"), interval);
    assert.equal(calls[2]?.url.searchParams.get("size"), "40");
  });
}

test("bundled futures use native prices and fall back to the underlying spot coin", async () => {
  const catalog = [catalogRow("1000000BABYDOGE", 1_000_000, "1MBABYDOGE")];
  const native = fakeService([ok(catalog), ok(bars("1000000BABYDOGEUSDT"))]);
  const result = await native.get("BABYDOGE", AT);
  assert.equal(result.symbol, "1000000BABYDOGEUSDT");
  assert.equal(result.multiplier, 1_000_000);
  assert.equal(result.candles[19]?.open, "10.10");
  const fallback = fakeService([ok(catalog), ok([]), ok({ symbol: "babydoge_usdt", interval: "1m", klines: spotBars() })]);
  const spot = await fallback.get("1MBABYDOGE", AT);
  assert.equal(spot.coin, "BABYDOGE");
  assert.equal(spot.symbol, "babydoge_usdt");
  assert.equal(spot.multiplier, 1);
});

test("catalog absence still tries the exact historical futures symbol", async () => {
  const { get, calls } = fakeService([ok([]), ok(bars("OLDUSDT"))]);
  const result = await get("OLD", AT);
  assert.equal(result.market, "futures");
  assert.equal(calls[1]?.url.searchParams.get("instrumentID"), "OLDUSDT");
});

test("missing neighbours stay gaps and do not cause a market switch", async () => {
  const { get, calls } = fakeService([ok([catalogRow()]), ok([bar()])]);
  const result = await get("BTC", AT);
  assert.equal(result.market, "futures");
  assert.equal(result.targetAvailable, true);
  assert.equal(result.candles.length, 1);
  assert.equal(result.missingMinutes.length, 39);
  assert.equal(calls.length, 2);
});

test("both markets empty produces a truthful empty window", async () => {
  const { get } = fakeService([ok([]), ok([]), ok({ symbol: "unknown_usdt", interval: "1m", klines: [] })]);
  const result = await get("UNKNOWN", AT);
  assert.equal(result.targetAvailable, false);
  assert.equal(result.candles.length, 0);
  assert.equal(result.missingMinutes.length, 40);
});

test("current minute is marked forming and future candles are excluded", async () => {
  const { get } = fakeService([ok([catalogRow()]), ok(bars())], TARGET * 1000 + 30_000);
  const result = await get("BTC", AT);
  assert.equal(result.candles.length, 20);
  assert.equal(result.candles.at(-1)?.complete, false);
  assert.equal(result.candles.at(-2)?.complete, true);
  assert.equal(result.missingMinutes.length, 20);
});

test("sort, deduplicate and filter timestamps while retaining tiny price strings", () => {
  const tiny = { ...bar(), OpenPrice: "0.00000000000012", HighestPrice: "0.00000000000014", LowestPrice: "0.00000000000011", ClosePrice: "0.00000000000013" };
  const result = normalizeCandles([bar(TARGET + 60), tiny, tiny, bar(TARGET - 660)], "futures", "BTCUSDT", TARGET - 600, TARGET + 600, NOW);
  assert.deepEqual(result.map(b => b.time), [TARGET, TARGET + 60]);
  assert.equal(result[0]?.open, "0.00000000000012");
  assert.equal(result[0]?.volume, "123.400");
});

test("malformed candles, wrong symbols/timeframes and conflicting duplicates fail", () => {
  for (const raw of [[{ ...bar(), HighestPrice: "9" }], [{ ...bar(), Volume: "NaN" }], [{ ...bar(), Volume: "-1" }], [{ ...bar(), BeginTime: TARGET + 1 }], [bar(TARGET, "ETHUSDT")], [{ ...bar(), PeriodID: "5m" }], [bar(), { ...bar(), ClosePrice: "10.30" }], [bar(), { ...bar(), Volume: "10" }]]) {
    assert.throws(() => normalizeCandles(raw, "futures", "BTCUSDT", TARGET - 600, TARGET + 600, NOW), AppError);
  }
});

test("valid LBank candles keep their prices when volume is absent and preserve reported zero", () => {
  const future = { ...bar(), Volume: null };
  const spot = { t: TARGET * 1000, o: "10", h: "12", l: "8", c: "11" };
  const [futuresBar] = normalizeCandles([future], "futures", "BTCUSDT", TARGET, TARGET, NOW);
  const [spotBar] = normalizeCandles([spot], "spot", "btc_usdt", TARGET, TARGET, NOW);
  assert.equal(futuresBar?.close, future.ClosePrice);
  assert.equal(futuresBar?.volume, null);
  assert.equal(spotBar?.close, spot.c);
  assert.equal(spotBar?.volume, null);
  for (const rows of [[spot, { ...spot, v: 0 }], [{ ...spot, v: 0 }, spot]]) {
    assert.equal(normalizeCandles(rows, "spot", "btc_usdt", TARGET, TARGET, NOW)[0]?.volume, "0");
  }
});

test("ten-second aggregates preserve prices and propagate unknown quantities within each bucket", () => {
  const second = { time: TARGET, open: "2", high: "3", low: "1", close: "2", volume: "1", complete: true };
  const result = aggregateTenSecondCandles([
    second, { ...second, time: TARGET + 1, high: "4", volume: null }, { ...second, time: TARGET + 2, close: "3" },
    { ...second, time: TARGET + 10, volume: "0" },
  ], NOW);
  assert.deepEqual(result, [{ ...second, high: "4", close: "3", volume: null }, { ...second, time: TARGET + 10, volume: "0" }]);
});

test("upstream failures never masquerade as absent futures or trigger spot", async () => {
  const timeout = new Error("timeout"); timeout.name = "TimeoutError";
  for (const response of [new Error("offline"), timeout, new Response("bad", { status: 503 }), new Response("not-json"), Response.json({ code: 401 }), ok({ unexpected: [] }), ok([{ ...bar(), InstrumentID: "ETHUSDT" }])]) {
    const { get, calls } = fakeService([ok([catalogRow()]), response]);
    await assert.rejects(get("BTC", AT), AppError);
    assert.equal(calls.length, 2);
  }
});

test("mismatched spot envelope and invalid catalog fail explicitly", async () => {
  const spot = fakeService([ok([]), ok([]), ok({ symbol: "eth_usdt", interval: "1m", klines: spotBars() })]);
  await assert.rejects(spot.get("BTC", AT), /different spot/);
  const catalog = fakeService([ok([{ instrument: {} }])]);
  await assert.rejects(catalog.get("BTC", AT), /Invalid contract/);
});

test("invalid input fails before making any network request", async () => {
  const { get, calls } = fakeService([]);
  await assert.rejects(get("BTC", "not-a-date"), AppError);
  assert.equal(calls.length, 0);
});

test("reuse contract metadata but fetch fresh candles on every request", async () => {
  const changed = bars().map(row => ({ ...row, Volume: "999.00" }));
  const { get, calls } = fakeService([ok([catalogRow()]), ok(bars()), ok(changed)]);
  const first = await get("BTC", AT);
  const second = await get("BTC", AT);
  assert.equal(calls.filter(call => call.url.pathname.endsWith("/instrument")).length, 1);
  assert.equal(calls.filter(call => call.url.pathname.endsWith("/KLinelst")).length, 2);
  assert.equal(first.candles[19]?.volume, "123.400");
  assert.equal(second.candles[19]?.volume, "999.00");
});

test("contract metadata expires after five monotonic minutes", async () => {
  let elapsed = 0;
  const { get, calls } = fakeService([ok([catalogRow()]), ok(bars()), ok(bars()), ok([catalogRow()]), ok(bars())], NOW, () => elapsed);
  await get("BTC", AT);
  elapsed = 299_999;
  await get("BTC", AT);
  assert.equal(calls.length, 3);
  elapsed = 300_000;
  await get("BTC", AT);
  assert.equal(calls.length, 5);
  assert.equal(calls[3]?.url.pathname, "/cfd/agg/v1/instrument");
});

test("concurrent loads share a contract lookup", async () => {
  const { get, calls } = fakeService([ok([catalogRow()]), ok(bars()), ok(bars())]);
  const results = await Promise.all([get("BTC", AT), get("BTC", AT)]);
  assert.equal(calls.filter(call => call.url.pathname.endsWith("/instrument")).length, 1);
  assert.ok(results.every(result => result.candles.length === 40));
});

test("a failed contract lookup can be retried by a later request", async () => {
  const { get, calls } = fakeService([new Error("offline"), ok([catalogRow()]), ok(bars())]);
  await assert.rejects(get("BTC", AT), AppError);
  assert.equal((await get("BTC", AT)).candles.length, 40);
  assert.equal(calls.length, 3);
});

test("expired contract data is not silently used if refresh fails", async () => {
  let elapsed = 0;
  const { get, calls } = fakeService([ok([catalogRow()]), ok(bars()), new Error("offline")], NOW, () => elapsed);
  await get("BTC", AT);
  elapsed = 300_000;
  await assert.rejects(get("BTC", AT), AppError);
  assert.equal(calls.length, 3);
});

test("pinned futures never substitute spot for a missing candle", async () => {
  const { get, calls } = fakeService([
    ok([catalogRow()]), ok([]), ok({ symbol: "btc_usdt", interval: "1m", klines: spotBars() }),
  ]);
  const result = await get("BTC", AT, "1m", "futures");
  assert.equal(result.market, "futures");
  assert.equal(result.targetAvailable, false);
  assert.equal(calls.length, 2);
});

test("pinned spot uses spot even when futures candles exist", async () => {
  const paths: string[] = [];
  const request: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    return path.endsWith("/instrument") ? ok([catalogRow()])
      : path.endsWith("/KLinelst") ? ok(bars())
      : ok({ symbol: "btc_usdt", interval: "1m", klines: spotBars() });
  };
  const result = await createCandleService(request, () => NOW)("BTC", AT, "1m", "spot");
  assert.equal(result.market, "spot");
  assert.deepEqual([result.from, result.to], [TARGET - 10 * 60, TARGET + 10 * 60]);
  assert.equal(result.candles.length, 21);
  assert.equal(result.fallbackReason, null);
  assert.equal(paths.some(path => path.endsWith("/KLinelst")), false);
});
