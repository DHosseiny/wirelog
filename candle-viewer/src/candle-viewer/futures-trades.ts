import { randomUUID } from "node:crypto";
import { AppError, type Candle } from "./candles.js";
import { aggregateSecondCandles, type TimedTrade } from "./trade-candles.js";

type SnapshotSocket = Pick<WebSocket, "addEventListener" | "binaryType" | "send" | "close">;
const REQUEST_ID = "4000000001";
const MAX_FRAME_BYTES = 256 * 1024;

function snapshotCandles(frame: Record<string, unknown>, symbol: string, from: number, to: number, now: number, width: 1 | 10): Candle[] {
  const rows = frame.d;
  const frameTime = frame.w;
  if (!Array.isArray(rows) || typeof frameTime !== "number" || !Number.isSafeInteger(frameTime) || frameTime <= 0) {
    throw new AppError("Invalid LBank futures trade snapshot.");
  }
  const trades: TimedTrade[] = [];
  const seen = new Map<string, TimedTrade>();
  let previous = 0;
  for (const row of rows) {
    if (!row || row.a !== symbol || typeof row.e !== "string" || !/^\d{1,10}$/.test(row.e)
      || typeof row.f !== "string" || !row.f || (row.b != null && typeof row.b !== "string") || typeof row.c !== "string") {
      throw new AppError("Invalid LBank futures trade.");
    }
    const timeMs = Number(row.e) * 1000;
    if (timeMs < previous || timeMs > frameTime) throw new AppError("Invalid LBank futures trade sequence.");
    previous = timeMs;
    const trade: TimedTrade = { timeMs, quantity: row.b ?? null, price: row.c };
    const existing = seen.get(row.f);
    if (existing) {
      if (existing.timeMs !== timeMs || existing.price !== trade.price
        || (existing.quantity !== null && trade.quantity !== null && existing.quantity !== trade.quantity)) {
        throw new AppError("LBank returned conflicting futures trades for the same ID.");
      }
      existing.quantity ??= trade.quantity;
    } else {
      seen.set(row.f, trade);
      trades.push(trade);
    }
  }
  if (!trades.length) return [];
  // The snapshot contains only the latest trades and may start midway through its oldest second.
  const firstFullSecond = trades[0]!.timeMs / 1000 + 1;
  const snapshotSecond = Math.floor(frameTime / 1000);
  const lastSecond = snapshotSecond < Math.floor(now / 1000) ? snapshotSecond - 1 : snapshotSecond;
  return aggregateSecondCandles(trades, from, to, now, width, { from: firstFullSecond, to: lastSecond });
}

/** One public recent-trades snapshot; the exchange has no historical cursor on this feed. */
export function readFuturesSecondCandles(
  symbol: string, from: number, to: number, now: number,
  socketFactory: (url: string) => SnapshotSocket = url => new WebSocket(url),
  width: 1 | 10 = 1,
): Promise<Candle[]> {
  const url = new URL("wss://uuws.lbank.com/ws/v3");
  for (const name of ["ws_cid", "ws_attempt_id", "ws_client_trace_id"]) url.searchParams.set(name, randomUUID());
  url.searchParams.set("ws_attempt_num", "0");
  url.searchParams.set("ws_schema", "3");

  return new Promise((resolve, reject) => {
    let socket: SnapshotSocket;
    let finished = false;
    const timer = setTimeout(() => finish(new AppError("LBank futures trade history timed out.", 504)), 8_000);
    function finish(result: AppError | Candle[]) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { socket?.close(); } catch { /* Transport may already be closed. */ }
      if (result instanceof AppError) reject(result);
      else resolve(result);
    }
    const disconnected = () => finish(new AppError("Could not read LBank futures trade history."));
    try { socket = socketFactory(url.toString()); } catch { disconnected(); return; }
    socket.binaryType = "arraybuffer";
    socket.addEventListener("error", disconnected);
    socket.addEventListener("close", disconnected);
    socket.addEventListener("open", () => {
      try {
        socket.send(JSON.stringify({ x: 4, y: REQUEST_ID, z: 1, a: { i: symbol }, e: JSON.stringify({ bvc: "202", isUsd: 1 }) }));
      } catch { disconnected(); }
    });
    socket.addEventListener("message", event => {
      if (finished) return;
      try {
        const data: unknown = event.data;
        const raw = typeof data === "string" && data.length <= MAX_FRAME_BYTES ? data
          : data instanceof ArrayBuffer && data.byteLength <= MAX_FRAME_BYTES ? Buffer.from(data).toString("utf8") : undefined;
        if (raw === undefined) throw new AppError("Invalid LBank futures trade frame.");
        if (raw === "ping") { socket.send("pong"); return; }
        if (raw === "pong") return;
        const frame = JSON.parse(raw);
        if (frame.x !== 4 || String(frame.y) !== REQUEST_ID) return;
        if (frame.z !== 3) throw new AppError("LBank rejected the futures trade snapshot.");
        finish(snapshotCandles(frame, symbol, from, to, now, width));
      } catch (error) {
        finish(error instanceof AppError ? error : new AppError("Invalid LBank futures trade snapshot."));
      }
    });
  });
}
