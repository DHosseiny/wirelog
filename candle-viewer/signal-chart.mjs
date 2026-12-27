import { createInterface } from "node:readline";
import { once } from "node:events";
import signalData from "../news_panel/static/signal-statistics.js";

const {signalAnchorKind, signalAnchorMicros, signalStatistics, signalPeriodsMs} = signalData;
const DAY_MS = signalPeriodsMs["24h"];

// The listing renderer decodes each column as differences from the previous observation.
function deltas(rows, get) {
  let previous = 0;
  return rows.map(row => {
    const value = get(row);
    const delta = value - previous;
    previous = value;
    return delta;
  });
}

function decimalPlaces(values) {
  let places = 0, largest = 0;
  for (const value of values) {
    if (value == null) continue;
    const [digits, exponent = "0"] = String(value).toLowerCase().split("e");
    places = Math.max(places, (digits.split(".")[1]?.length || 0) - Number(exponent));
    largest = Math.max(largest, Number(value));
  }
  // Keep the scaled prices safe to accumulate in the browser, including very small tokens.
  return largest ? Math.min(places, Math.floor(Math.log10(Number.MAX_SAFE_INTEGER / largest))) : 0;
}

function volumeColumn(rows, field) {
  const ve = decimalPlaces(rows.map(row => row[field]));
  const scale = 10 ** ve;
  const v = deltas(rows, row => Math.round(Number(row[field]) * scale));
  return {v, ve, ...(rows.some(row => row[field] == null) && {missingVolume: true})};
}

function encodeMarket(history, us, baseline) {
  const {trades, seconds, tens, minutes} = history;
  const prices = trades.map(trade => trade.price);
  for (const bars of [seconds, tens, minutes]) {
    for (const bar of bars) prices.push(bar.open, bar.high, bar.low, bar.close);
  }
  const scale = 10 ** decimalPlaces(prices);
  const units = value => Math.round(Number(value) * scale);
  const mk = {v: history.venue, y: history.symbol, q: 1 / scale, pre: [baseline.ms, units(baseline.price)]};
  if (trades.length) {
    mk.tr = {
      t: deltas(trades, trade => Math.round(trade.timeMs * 1000) - us),
      p: deltas(trades, trade => units(trade.price)),
      ...volumeColumn(trades, "quantity"),
    };
  }
  for (const [tier, bars] of [["a", seconds], ["b", tens], ["d", minutes]]) {
    if (!bars.length) continue;
    // Keep exchange-aligned candles at their true offset from a fractional signal time.
    const offsets = deltas(bars, bar => Math.round(bar.time * 1_000_000) - us);
    mk[tier] = {
      s: offsets.map(offset => offset / 1_000_000),
      o: deltas(bars, bar => units(bar.open)), h: deltas(bars, bar => units(bar.high)),
      l: deltas(bars, bar => units(bar.low)), c: deltas(bars, bar => units(bar.close)),
      ...volumeColumn(bars, "volume"),
    };
  }
  return mk;
}

function observations(history, us, short) {
  const points = [];
  for (const [bars, width] of [[history.minutes, 60], [history.tens, 10], [history.seconds, 1]]) {
    for (const bar of bars) {
      const startUs = Math.round(bar.time * 1_000_000) - us;
      points.push({ms: (startUs + width * 1_000_000) / 1000, price: Number(bar.close), start: startUs / 1000,
        extreme: Number(short ? bar.low : bar.high)});
    }
  }
  for (const trade of history.trades) {
    const ms = (Math.round(trade.timeMs * 1000) - us) / 1000;
    points.push({ms, price: Number(trade.price), start: ms, extreme: Number(trade.price), trade: true});
  }
  return points;
}

export function makeChart(row, history, now = Date.now()) {
  if (!history) return null;
  const us = signalAnchorMicros(row);
  const t0 = Math.floor(us / 1000);
  const elapsed = (now * 1000 - us) / 1000;
  const short = row.action === "Delisting";
  const result = signalStatistics(observations(history, us, short), short, elapsed);
  if (!result) return null;
  const {baseline, stats} = result;
  const mk = encodeMarket(history, us, baseline);
  const resolution = history.resolutionSeconds ?? (mk.tr ? 0 : mk.a ? 1 : mk.b ? 10 : 60);
  const throughMs = row.lbank_only ? row.lbank_through_ms : undefined;
  let collecting = elapsed < (row.lbank_only ? throughMs ?? signalPeriodsMs["1h"] : DAY_MS);
  const fine = {};
  if (["lbank_spot", "lbank_perp"].includes(history.venue) && resolution <= 1) {
    const lastSecond = history.seconds.at(-1), lastTrade = history.trades.at(-1);
    const lastUs = Math.max(lastSecond ? Math.round((lastSecond.time + 1) * 1e6) : 0,
      lastTrade ? Math.round(lastTrade.timeMs * 1000) : 0);
    // The usual statistics stop at 24 h from the signal. LBank exits can be
    // later, because a full-day hold starts after the entry delay.
    const endMs = Math.min(elapsed, (lastUs - us) / 1000);
    if (row.lbank_only) stats.coverage_s = endMs / 1000;
    fine.lbank_coverage_ms = Math.min(endMs, stats.coverage_s * 1000);
    if (throughMs !== undefined) {
      fine.lbank_through_ms = throughMs;
      // Don't freeze a live chart just before the candle covering a fractional
      // deadline closes. A quiet market also gets the reader's one-minute tail.
      if (endMs < throughMs && elapsed < throughMs + 61_000) collecting = true;
    }
  }
  return {
    tk: row.ticker, cex: row.exchange,
    type: row.market === "Roadmap" ? "Roadmap" : row.market ? row.market + " " + row.action.toLowerCase() : row.action,
    src: "candle-viewer", venue: history.venue, venueLabel: history.venueLabel, symbol: history.symbol,
    anchor: signalAnchorKind(row), t0, us, short, mk, stats, min_entry_ms: resolution * 1000,
    encours: collecting, ...(collecting && {jusqua_ms: elapsed}), ...fine,
    ...(history.incomplete && {incomplete: true}),
    ...(history.lbankUnavailable && {lbank_unavailable: true}),
    ...(history.lbankUnavailableVerified && !history.incomplete && {lbank_unavailable_verified: true}),
  };
}

if (import.meta.main) {
  const {readSignalHistory} = await import("./dist/src/candle-viewer/signal-history.js");
  async function lookup(row) {
    try {
      if (!row) throw new Error("Invalid signal chart request.");
      const status = {};
      const history = await readSignalHistory(row.ticker, signalAnchorMicros(row) / 1000, row.lbank_only === true,
        row.lbank_through_ms, status);
      return {chart: makeChart(row, history), ...(status.lbankUnavailable && {lbank_unavailable: true})};
    } catch (error) {
      return {error: "Could not load Candle Viewer history. " + error.message};
    }
  }

  // Keep writes serialized even when several large charts finish together.
  let output = Promise.resolve();
  function send(result) {
    output = output.then(async () => {
      if (!process.stdout.write(JSON.stringify(result) + "\n")) await once(process.stdout, "drain");
    });
    return output;
  }
  // A tagged LBank response immediately frees a slot for another coin. Other
  // callers still match responses by position and need the original order.
  let ordered = Promise.resolve();
  const active = new Set();
  for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
    let row;
    try { row = JSON.parse(line); } catch { /* Report a malformed request in its original position. */ }
    const pending = lookup(row);
    const id = row?.lbank_request_id;
    if (row?.lbank_only === true && Number.isSafeInteger(id) && id >= 0) {
      const reply = pending.then(result => send({...result, lbank_request_id: id}));
      active.add(reply);
      reply.then(() => active.delete(reply));
    } else {
      ordered = ordered.then(async () => send(await pending));
    }
  }
  await Promise.all([ordered, ...active]);
}
