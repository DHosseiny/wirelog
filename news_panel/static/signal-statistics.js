"use strict";

// The Node chart generator and the panel use the same event clock and price rules.
const signalPeriodsMs = {"10s": 10000, "1m": 60000, "5m": 300000, "1h": 3600000, "24h": 86400000};

function signalTimestampMicros(timestamp) {
  if (typeof timestamp !== "string") return NaN;
  const fraction = timestamp.match(/\.(\d+)/)?.[1] || "";
  return Date.parse(timestamp) * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
}

function signalStart(row) {
  if (row.channel !== "coin_listing" && !row.start_at) return row.detected_at || row.timestamp;
  // Saved Coin Listing rows can predate the server's explicit start field.
  const start = row.start_at || row.announcement_at;
  return start && signalTimestampMicros(start) < signalTimestampMicros(row.timestamp) ? start : row.timestamp;
}

function signalAnchorKind(row) {
  if (row.start_at || row.channel === "coin_listing") {
    return signalTimestampMicros(signalStart(row)) < signalTimestampMicros(row.timestamp) ? "announcement" : "telegram";
  }
  return row.detected_at ? "detection" : "telegram";
}

function signalAnchorMicros(row) {
  const micros = signalTimestampMicros(signalStart(row));
  if (!Number.isSafeInteger(micros)) throw new Error("Invalid signal timestamp.");
  return micros;
}

// Supply closes from widest to finest, then trades. Stable sort preserves that
// priority and the order of multiple trades with the same timestamp.
function signalStatistics(points, short, elapsed) {
  points.sort((a, b) => a.ms - b.ms);
  const latest = points.findLast(point => point.ms <= 0);
  const post = points.filter(point => point.ms > 0 && point.ms <= elapsed);
  if (!latest || !post.length) return null;
  // A candle close can repeat a print moments before the signal. Preserve the actual trade time.
  const print = points.findLast(point => point.trade && point.ms <= 0);
  const baseline = print && print.price === latest.price && latest.ms - print.ms <= 1000 ? print : latest;
  const p0 = baseline.price;
  const stats = {p0, coverage_s: Math.min(elapsed, signalPeriodsMs["24h"], points.at(-1).ms) / 1000, short};
  if (baseline.trade) stats.last_before_ms = baseline.ms;
  else stats.last_close_ms = baseline.ms;
  for (const [period, duration] of Object.entries(signalPeriodsMs)) {
    const last = post.findLast(point => point.ms <= duration);
    if (!last || duration > elapsed || duration - last.ms >= 60000) continue;
    if (duration >= 300000) stats["p_" + period] = last.price;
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
  return {baseline, stats};
}

if (typeof module !== "undefined") {
  module.exports = {signalStart, signalAnchorKind, signalAnchorMicros, signalStatistics, signalPeriodsMs};
}
