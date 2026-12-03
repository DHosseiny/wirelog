import assert from "node:assert/strict";
import test from "node:test";
import { readBinanceCandles, readBinanceVolume } from "../src/candle-viewer/binance.js";

function kline(time: number, width: number, price: string, volume: string | null, trades: number) {
  return [time * 1000, price, price, price, price, volume, (time + width) * 1000 - 1, "0", trades, "0", "0", "0"];
}

test("Binance spot groups traded seconds from the selected second through the end of each ten-second bucket", async () => {
  const bars = await readBinanceCandles("SKY", "spot", "10s", 108, 128, 136_500, async input => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://data-api.binance.vision/api/v3/klines");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      symbol: "SKYUSDT", interval: "1s", limit: "29", startTime: "108000", endTime: "136500",
    });
    return Response.json([kline(108, 1, "9", "0", 0), kline(109, 1, "2", "0.2", 2),
      kline(117, 1, "3", "0.100000000000000001", 1), kline(118, 1, "4", "1", 1),
      kline(127, 1, "3", "0", 0), kline(136, 1, "1", "5", 1)]);
  });
  assert.deepEqual(bars, [
    { time: 108, open: "2", high: "3", low: "2", close: "3", volume: "0.300000000000000001", complete: true },
    { time: 118, open: "4", high: "4", low: "4", close: "4", volume: "1", complete: true },
    { time: 128, open: "1", high: "1", low: "1", close: "1", volume: "5", complete: false },
  ]);
});

test("Binance uses native trade klines for longer intervals on both markets", async () => {
  for (const market of ["spot", "futures"] as const) {
    const bars = await readBinanceCandles("SKY", market, "1m", 60, 120, 180_000, async input => {
      const url = new URL(String(input));
      assert.equal(url.pathname, (market === "spot" ? "/api/v3" : "/fapi/v1") + "/klines");
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        symbol: "SKYUSDT", interval: "1m", limit: "2", startTime: "60000", endTime: "179999",
      });
      return Response.json([kline(60, 60, "2", "7", 1), kline(120, 60, "2", "0", 0)]);
    });
    assert.equal(bars.length, 1);
    assert.equal(bars[0]?.volume, "7");
  }
});

test("positive-count Binance klines keep prices when base volume is absent and preserve an explicit zero", async () => {
  const rows = [kline(60, 60, "2", null, 1), kline(120, 60, "3", "0.000", 1), kline(180, 60, "3", "0", 0)];
  const bars = await readBinanceCandles("SKY", "spot", "1m", 60, 180, 240_000, async () => Response.json(rows));
  assert.deepEqual(bars.map(bar => [bar.time, bar.close, bar.volume]), [[60, "2", null], [120, "3", "0.000"]]);
  await assert.rejects(readBinanceCandles("SKY", "spot", "1m", 60, 60, 240_000,
    async () => Response.json([kline(60, 60, "2", "-1", 1)])), /Invalid Binance/);
});

test("alternate Binance spot sizes need every second of the anchored bucket, including explicit no-trade klines", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => kline(108 + i, 1, "2", i % 10 === 0 ? "0.031" : "0", i % 10 === 0 ? 1 : 0));
  rows[11] = kline(119, 1, "2", null, 1);
  rows.splice(21, 1);
  const volumes = await readBinanceVolume("SKY", "spot", "10s", 108, 128, 150_000, async input => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://api.binance.com/api/v3/klines");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      symbol: "SKYUSDT", interval: "1s", limit: "30", startTime: "108000", endTime: "137999",
    });
    return Response.json(rows);
  });
  assert.deepEqual([...volumes], [[108, "0.031"]]);
});

test("alternate USD-M uses base volume from the pair's perpetual trade klines", async () => {
  const volumes = await readBinanceVolume("SKY", "futures", "1m", 60, 120, 180_000, async input => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://fapi.binance.com/fapi/v1/continuousKlines");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      pair: "SKYUSDT", contractType: "PERPETUAL", interval: "1m", limit: "2", startTime: "60000", endTime: "179999",
    });
    return Response.json([kline(60, 60, "10", "0.000001", 7), kline(120, 60, "10", null, 1)]);
  });
  assert.deepEqual([...volumes], [[60, "0.000001"]]);
  assert.equal((await readBinanceVolume("SKY", "futures", "10s", 100, 110, 200_000,
    async () => assert.fail("USD-M has no alternate subminute native kline"))).size, 0);
});

const trade = (a: number, T: number, p: string, q = "0.1") => ({ a, T, p, q });

test("Binance trades with missing quantity retain prices and make the bucket volume unknown", async () => {
  const bars = await readBinanceCandles("SKY", "futures", "10s", 100, 100, 200_000, async () =>
    Response.json([trade(1, 100010, "3"), { a: 2, T: 102050, p: "7" }]));
  assert.deepEqual(bars, [{ time: 100, open: "3", high: "7", low: "3", close: "7", volume: null, complete: true }]);
});

test("Binance futures paginates by aggregate ID when a millisecond spans pages, and clips the continuation", async () => {
  let calls = 0;
  const bars = await readBinanceCandles("SKY", "futures", "1s", 100, 101, 200_000, async input => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://fapi.binance.com/fapi/v1/aggTrades");
    if (calls++ === 0) {
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        symbol: "SKYUSDT", limit: "1000", startTime: "100000", endTime: "101999",
      });
      return Response.json(Array.from({ length: 1000 }, (_, i) => trade(i + 7, i ? 101999 : 100001, "2")));
    }
    assert.deepEqual(Object.fromEntries(url.searchParams), { symbol: "SKYUSDT", limit: "1000", fromId: "1007" });
    return Response.json([trade(1007, 101999, "3"), trade(1008, 102000, "4")]);
  });
  assert.equal(calls, 2);
  assert.deepEqual(bars, [
    { time: 100, open: "2", high: "2", low: "2", close: "2", volume: "0.1", complete: true },
    { time: 101, open: "2", high: "3", low: "2", close: "3", volume: "100", complete: true },
  ]);
});

test("a truncated futures page retains verified seconds and marks an incomplete ten-second quote", async () => {
  for (const interval of ["1s", "10s"] as const) {
    let id = 0;
    const bars = await readBinanceCandles("SKY", "futures", interval, 108, 118, 200_000, async () => {
      if (id === 1000) return new Response(null, { status: 429 });
      return Response.json(Array.from({ length: 1000 }, (_, i) => trade(++id, i ? 118456 : 117999, "3")));
    });
    assert.deepEqual(bars.map(b => [b.time, b.partial]), interval === "1s" ? [[117, undefined]] : [[108, undefined], [118, true]]);
  }
});

test("a dense futures window stops at the page budget without claiming a complete ten-second quote", async () => {
  let requests = 0;
  let id = 0;
  const bars = await readBinanceCandles("SKY", "futures", "10s", 100, 100, 200_000, async () => {
    assert.ok(++requests <= 6);
    return Response.json(Array.from({ length: 1000 }, () => trade(++id, 100005, "2")));
  });
  assert.equal(requests, 6);
  assert.deepEqual(bars, [{ time: 100, open: "2", high: "2", low: "2", close: "2", volume: "600", complete: true, partial: true }]);
});

test("empty futures history and an unlisted Binance symbol return no candles, malformed/rate-limited data rejects", async () => {
  assert.deepEqual(await readBinanceCandles("SKY", "futures", "10s", 100, 110, 49 * 3600_000,
    async () => assert.fail("outside Binance's 48-hour aggregate-trade history")), []);
  assert.deepEqual(await readBinanceCandles("UNKNOWN", "spot", "1s", 100, 110, 200_000,
    async () => Response.json({ code: -1121 }, { status: 400 })), []);
  for (const result of [Response.json([kline(100, 60, "2", "1", 1)]), Response.json([kline(100, 1, "NaN", "1", 1)]),
    Response.json({ message: "bad body" }), new Response(null, { status: 429 })]) {
    await assert.rejects(readBinanceCandles("SKY", "spot", "1s", 100, 110, 200_000, async () => result), /Binance/);
  }
});
