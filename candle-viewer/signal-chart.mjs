import { createInterface } from "node:readline";
import { once } from "node:events";

const DAY_MS = 86_400_000;

function anchorMicros(row) {
  const timestamp = row.detected_at || row.timestamp;
  const fraction = timestamp.match(/\.(\d+)/)?.[1] || "";
  const micros = Date.parse(timestamp) * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
  if (!Number.isSafeInteger(micros)) throw new Error("Invalid signal timestamp.");
  return micros;
}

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
    // Keep exchange-aligned candles at their true offset from a fractional detection time.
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
  // Stable order gives priority to the last print, then the finest completed close.
  return points.sort((a, b) => a.ms - b.ms);
}

function statistics(points, baseline, short, elapsed) {
  const p0 = baseline.price;
  const stats = {p0, coverage_s: Math.min(elapsed, DAY_MS, points.at(-1).ms) / 1000, short};
  if (baseline.trade) stats.last_before_ms = baseline.ms;
  else stats.last_close_ms = baseline.ms;
  const post = points.filter(point => point.ms > 0 && point.ms <= elapsed);
  for (const [period, duration] of Object.entries({"10s": 10000, "1m": 60000, "5m": 300000, "1h": 3600000, "24h": DAY_MS})) {
    const last = post.findLast(point => point.ms <= duration);
    if (!last || duration > elapsed || duration - last.ms >= 60000) continue;
    if (duration >= 300000) {
      stats["p_" + period] = last.price;
    }
    if (period === "5m") continue;
    let peak;
    for (const point of post) {
      if (point.ms > duration) break;
      // The high/low of a bar spanning time zero may predate the signal.
      if (point.start < 0) continue;
      if (!peak || (short ? point.extreme < peak.price : point.extreme > peak.price)) {
        peak = {price: point.extreme, pct: (point.extreme / p0 - 1) * 100};
      }
      if (point.trade && point.price === peak.price && peak.at_ms == null) peak.at_ms = point.ms;
    }
    if (peak) stats["peak_" + period] = peak;
  }
  if (stats.peak_1h && stats.p_1h) stats.dd_from_peak_1h_pct = (stats.p_1h / stats.peak_1h.price - 1) * 100;
  return stats;
}

export function makeChart(row, history, now = Date.now()) {
  if (!history) return null;
  const us = anchorMicros(row);
  const t0 = Math.floor(us / 1000);
  const elapsed = (now * 1000 - us) / 1000;
  const short = row.action === "Delisting";
  const points = observations(history, us, short);
  const latest = points.findLast(point => point.ms <= 0);
  if (!latest || !points.some(point => point.ms > 0 && point.ms <= elapsed)) return null;
  // A candle close can repeat a print moments before the signal. Preserve the actual trade time.
  const print = points.findLast(point => point.trade && point.ms <= 0);
  const baseline = print && print.price === latest.price && latest.ms - print.ms <= 1000 ? print : latest;
  const stats = statistics(points, baseline, short, elapsed);
  const mk = encodeMarket(history, us, baseline);
  const resolution = history.resolutionSeconds ?? (mk.tr ? 0 : mk.a ? 1 : mk.b ? 10 : 60);
  return {
    tk: row.ticker, cex: row.exchange,
    type: row.market === "Roadmap" ? "Roadmap" : row.market ? row.market + " " + row.action.toLowerCase() : row.action,
    src: "candle-viewer", venue: history.venue, venueLabel: history.venueLabel, symbol: history.symbol,
    anchor: row.detected_at ? "detection" : "telegram", t0, us, short, mk, stats, min_entry_ms: resolution * 1000,
    encours: elapsed < DAY_MS, ...(elapsed < DAY_MS && {jusqua_ms: elapsed}),
    ...(history.incomplete && {incomplete: true}),
  };
}

if (import.meta.main) {
  const {readSignalHistory} = await import("./dist/src/candle-viewer/signal-history.js");
  async function lookup(line) {
    try {
      const row = JSON.parse(line);
      const history = await readSignalHistory(row.ticker, anchorMicros(row) / 1000);
      return {chart: makeChart(row, history)};
    } catch (error) {
      return {error: "Could not load Candle Viewer history. " + error.message};
    }
  }

  // Python submits small batches. Start each lookup immediately and reply in input order.
  let output = Promise.resolve();
  for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
    const pending = lookup(line);
    output = output.then(async () => {
      if (!process.stdout.write(JSON.stringify(await pending) + "\n")) await once(process.stdout, "drain");
    });
  }
  await output;
}
