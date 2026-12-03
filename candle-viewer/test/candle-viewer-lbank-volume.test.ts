import assert from "node:assert/strict";
import test from "node:test";
import { readLbankVolume } from "../src/candle-viewer/lbank-volume.js";

const response = (list: unknown[]) => Response.json({ code: 200, data: { list } });

test("alternate native klines return exact base quantity for the requested spot or bundled futures market", async () => {
  for (const [market, symbol] of [["spot", "btc_usdt"], ["futures", "1000000BABYDOGEUSDT"]] as const) {
    const data = await readLbankVolume(symbol, market, "5m", 300, 900, 850_000, async (input, init) => {
      assert.equal(String(input), "https://openapi.lbank.com/api/v3/market/kline");
      assert.equal(init?.method, "POST");
      assert.match(new Headers(init.headers).get("ex-timestamp")!, /^\d{19}$/);
      assert.deepEqual(JSON.parse(String(init.body)), {
        category: market === "spot" ? "spot" : "linear", symbol, interval: "5m", limit: 2,
        ...(market === "spot" ? { endTime: 850_000 } : { startTime: 600_000 }),
      });
      return response([{ timestamp: "300000", qty: "0", amount: "20" },
        { timestamp: "600000", qty: "18.123456789012345678", amount: "456" }]);
    });
    assert.deepEqual([...data], [[300, "0"], [600, "18.123456789012345678"]]);
  }
});

test("missing, off-grid and out-of-window quantities are ignored; duplicate timestamps are ambiguous", async () => {
  const rows = [{ timestamp: "60000", amount: "123" }, { timestamp: "120001", qty: "7" },
    { timestamp: "360000", qty: "500" }, { timestamp: "240000", qty: "-5" }, { timestamp: "300000", qty: "7" }];
  const get = (list: unknown[]) => readLbankVolume("btc_usdt", "spot", "1m", 60, 300, 400_000, async () => response(list));
  assert.deepEqual([...(await get(rows))], [[300, "7"]]);
  await assert.rejects(get([rows[4], rows[4]]), /duplicate/);
});

test("recent trade quantities cover only complete selected-second-anchored buckets on the correct venue", async () => {
  const trade = (ms: number, size: string) => ({ ts: String(ms), size, execId: "" });
  const rows = [trade(138001, "3"), trade(128000, "1"), trade(127999, "0.100000000000000001"),
    trade(118000, "1E-4"), trade(117999, "2"), trade(108000, "2")];
  for (const market of ["spot", "futures"] as const) {
    const symbol = market === "spot" ? "btc_usdt" : "BTCUSDT";
    const data = await readLbankVolume(symbol, market, "10s", 108, 138, 150_000, async (input, init) => {
      assert.equal(String(input), "https://openapi.lbank.com/api/v3/market/trades");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        category: market === "spot" ? "spot" : "linear", symbol, limit: 100,
      });
      return response(rows);
    });
    assert.equal(data.size, 2);
    assert.equal(data.get(118), "0.100100000000000001");
    assert.equal(data.get(128), "1");
    const older = await readLbankVolume(symbol, market, "1s", 60, 100, 150_000, async () => response(rows));
    assert.equal(older.size, 0);
  }
});

test("uncertain trade data cannot provide a bucket total", async () => {
  const valid = { ts: "10000", size: "1", execId: "a" };
  for (const row of [{ ts: "9000", size: null }, { ts: "11000", size: "1" }, valid]) {
    await assert.rejects(readLbankVolume("BTCUSDT", "futures", "1s", 8, 11, 15000,
      async () => response([valid, row])), /Invalid|duplicate/);
  }
});
