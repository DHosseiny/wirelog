import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseTarget } from "../src/candle-viewer/candles.js";
import { getMfiAt } from "../src/candle-viewer/mfi-cli.js";
import { createViewerHistory } from "../src/candle-viewer/viewer-history.js";

test("the script reports the selected MFI or the last closed MFI at an exact UTC+03:30 second", async () => {
  const at = "2024-06-01T10:11:08";
  const target = parseTarget(at, undefined, "10s");
  const requests: (string | { endTime: number; count: number })[] = [];
  const binanceEnds: number[] = [];
  const read = createViewerHistory(async (_coin, query) => {
    requests.push(query);
    const to = typeof query === "string" ? target + 200 : query.endTime;
    const count = typeof query === "string" ? 40 : query.count;
    const times = Array.from({ length: count }, (_, i) => to - (count - 1 - i) * 10);
    return {
      coin: "BTC", interval: "10s", symbol: "btc_usdt", timeZone: "+03:30", market: "spot", multiplier: 1,
      targetTime: typeof query === "string" ? target : to, from: times[0]!, to, candles: [], missingMinutes: times,
      targetAvailable: false, fetchedAt: new Date().toISOString(), fallbackReason: null,
    };
  }, async () => undefined, Date.now, async (_coin, _venue, _interval, from, to) => {
    binanceEnds.push(to);
    return Array.from({ length: 1 + (to - from) / 10 }, (_, i) => {
      const time = from + i * 10;
      const price = String(time === target ? 1 : 50 + (time - target) / 10);
      return { time, open: price, high: price, low: price, close: price, volume: "10", complete: true };
    });
  });

  const selected = await getMfiAt("BTC", at, "10s", false, read);
  assert.equal(selected.targetTime, target);
  assert.equal(selected.available, true);
  assert.equal(selected.sourceMode, "multiple");
  assert.equal(selected.volume, "10");
  assert.equal(Object.hasOwn(selected, "volumeSource"), false);
  assert.equal(Object.hasOwn(selected, "volumeProxy"), false);
  assert.ok(selected.mfi !== null && selected.mfi < 100);
  assert.deepEqual(selected.source, { provider: "Binance", venue: "Binance Futures", symbol: "BTCUSDT" });
  requests.length = 0;
  binanceEnds.length = 0;
  const closed = await getMfiAt("BTC", at, "10s", true, {
    sourceMode: "single",
    readHistory: async (coin, time, interval, mode, asOf) => {
      assert.equal(mode, "single");
      return read(coin, time, interval, mode, asOf);
    },
  });
  assert.equal(closed.targetTime, target - 10);
  assert.equal(closed.mfi, 100);
  assert.equal(closed.candleStatus, "closed");
  assert.equal(closed.sourceMode, "single");
  assert.deepEqual(requests, [{ endTime: target - 10, count: 15 }]);
  assert.equal(Math.max(...binanceEnds), target - 10);
});

test("the script identifies an alternate source of volume on the selected price candle", async () => {
  const at = "2024-06-01T10:11";
  const time = parseTarget(at, undefined, "1m");
  const result = await getMfiAt("BTC", at, "1m", false, async () => ({
    coin: "BTC", interval: "1m", symbol: "btc_usdt", timeZone: "+03:30", market: "spot", multiplier: 1,
    targetTime: time, from: time, to: time, missingMinutes: [], targetAvailable: true, fetchedAt: new Date().toISOString(), fallbackReason: null,
    candles: [{ time, open: "1", high: "2", low: "1", close: "2", volume: "74.30", volumeSource: "Binance Spot", volumeProxy: true, complete: true }],
    mfi: { period: 14, points: [{ time, value: null }] },
  }));
  assert.equal(result.source?.venue, "LBank Spot");
  assert.equal(result.volume, "74.30");
  assert.equal(result.volumeSource, "Binance Spot");
  assert.equal(result.volumeProxy, true);
});

test("a missing target has no MFI or source", async () => {
  const at = "2024-06-01T10:11";
  const target = parseTarget(at, undefined, "1m");
  const read = createViewerHistory(async () => ({
    coin: "BTC", interval: "1m", symbol: "btc_usdt", timeZone: "+03:30", market: "spot", multiplier: 1,
    targetTime: target, from: target - 19 * 60, to: target + 20 * 60, candles: [], missingMinutes: [target],
    targetAvailable: false, fetchedAt: new Date().toISOString(), fallbackReason: null,
  }), async () => undefined, Date.now, async () => []);
  const result = await getMfiAt("BTC", at, "1m", false, read);
  assert.equal(result.targetTime, target);
  assert.equal(result.mfi, null);
  assert.equal(result.available, false);
  assert.equal(result.candleStatus, "missing");
  assert.equal(result.source, null);
  assert.equal(result.volume, null);
});

test("the command explains its inputs and rejects an invalid interval before fetching", () => {
  const entry = fileURLToPath(new URL("../src/candle-viewer/mfi-cli.js", import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /UTC\+03:30/);
  assert.match(help.stdout, /--source-mode/);
  const invalid = run("BTC", "2024-01-01T00:00", "2h");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unsupported interval/);
  assert.equal(invalid.stdout, "");
  const invalidMode = run("BTC", "2024-01-01T00:00", "--source-mode", "unknown");
  assert.equal(invalidMode.status, 1);
  assert.match(invalidMode.stderr, /Unsupported source mode/);
});
