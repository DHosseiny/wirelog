import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/candle-viewer/candles.js";
import { readFuturesSecondCandles } from "../src/candle-viewer/futures-trades.js";

function row(time: number, id: string, price = "10") {
  return { a: "BTCUSDT", b: "0.1", c: price, d: "0", e: String(time), f: id };
}

function snapshot(rows: unknown[], from = 100, to = 110, now = 104_500, frameTime = 104_300, width: 1 | 10 = 1) {
  class Socket extends EventTarget {
    binaryType: BinaryType = "blob";
    closed = false;
    send(data: string) {
      const request = JSON.parse(data);
      assert.deepEqual(request, { x: 4, y: "4000000001", z: 1, a: { i: "BTCUSDT" }, e: '{"bvc":"202","isUsd":1}' });
      const frame = { x: 4, z: 3, y: request.y, w: frameTime, d: rows };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", {
        data: new TextEncoder().encode(JSON.stringify(frame)).buffer,
      })));
    }
    close() { this.closed = true; this.dispatchEvent(new Event("close")); }
  }
  const socket = new Socket();
  const result = readFuturesSecondCandles("BTCUSDT", from, to, now, url => {
    assert.equal(new URL(url).origin, "wss://uuws.lbank.com");
    queueMicrotask(() => socket.dispatchEvent(new Event("open")));
    return socket;
  }, width);
  return { result, socket };
}

test("futures trade snapshot excludes its truncated second, preserves wire order and leaves gaps", async () => {
  const repeated = row(102, "c", "15");
  const { result, socket } = snapshot([row(100, "a"), row(102, "z"), repeated, repeated, row(102, "b", "12"), row(104, "d")]);
  assert.deepEqual(await result, [
    { time: 102, open: "10", high: "15", low: "10", close: "12", volume: "0.3", complete: true },
    { time: 104, open: "10", high: "10", low: "10", close: "10", volume: "0.1", complete: false },
  ]);
  assert.equal(socket.closed, true);
});

test("futures snapshot does not complete a delayed frame's final second or invent deep history", async () => {
  const rows = [row(100, "a"), row(102, "b"), row(104, "c")];
  assert.deepEqual((await snapshot(rows, 90, 110, 106_000).result).map(c => c.time), [102]);
  assert.deepEqual(await snapshot(rows, 60, 80).result, []);
  assert.deepEqual(await snapshot([]).result, []);
});

test("futures snapshots keep prices with absent quantities and reconcile repeat IDs", async () => {
  const repeated = row(104, "e");
  const result = await snapshot([
    row(100, "a"), { ...row(102, "b", "8"), b: undefined }, row(102, "c", "10"), { ...row(102, "d", "7"), b: null },
    { ...repeated, b: null }, repeated, { ...repeated, b: undefined },
  ]).result;
  assert.deepEqual(result.map(bar => [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume]), [
    [102, "8", "10", "7", "7", null], [104, "10", "10", "10", "10", "0.1"],
  ]);
});

test("ten-second input retains known futures prints and identifies truncated boundary buckets only", async () => {
  const { result } = snapshot([row(109, "a"), row(115, "b"), row(118, "c"), row(127, "d"), row(128, "e")],
    108, 137, 140_000, 131_000, 10);
  assert.deepEqual((await result).map(c => [c.time, c.partial]), [[109, true], [115, true], [118, undefined], [127, undefined], [128, true]]);
});

test("malformed snapshots fail and always close their sockets", async () => {
  for (const rows of [
    [row(100, "b"), row(99, "a")], [{ ...row(100, "a"), a: "ETHUSDT" }],
    [row(100, "a"), row(101, "a")], [row(100, "a"), row(120, "future")],
    [row(100, "a"), row(102, "b"), { ...row(102, "b"), b: "0.2" }],
    [row(100, "a"), { ...row(102, "b"), b: "bad" }], [row(100, "a"), { ...row(102, "b"), b: false }],
  ]) {
    const { result, socket } = snapshot(rows);
    await assert.rejects(result, AppError);
    assert.equal(socket.closed, true);
  }
});
