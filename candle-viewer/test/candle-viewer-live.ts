import assert from "node:assert/strict";
import { createViewerHistory } from "../src/candle-viewer/viewer-history.js";

const getCandles = createViewerHistory();
for (const example of [
  { coin: "BTC", at: "2026-11-09T13:30", market: "futures", symbol: "BTCUSDT", multiplier: 1 },
  { coin: "QTUM", at: "2026-11-09T13:30", market: "spot", symbol: "qtum_usdt", multiplier: 1 },
  { coin: "BABYDOGE", at: "2026-11-09T13:30", market: "futures", symbol: "1000000BABYDOGEUSDT", multiplier: 1_000_000 },
  { coin: "BTC", at: "2020-11-09T13:30", market: "spot", symbol: "btc_usdt", multiplier: 1 },
]) {
  const result = await getCandles(example.coin, example.at);
  assert.equal(result.market, example.market);
  assert.equal(result.symbol, example.symbol);
  assert.equal(result.multiplier, example.multiplier);
  assert.equal(result.candles.length, 40);
  assert.equal(result.candles[0]?.time, result.from);
  assert.equal(result.candles[19]?.time, result.targetTime);
  assert.equal(result.candles.at(-1)?.time, result.to);
  assert.deepEqual(result.missingMinutes, []);
  console.log(`PASS ${example.coin} ${example.at} UTC+03:30 — ${result.symbol} ${result.market}, ${result.candles.length} candles`);
}
