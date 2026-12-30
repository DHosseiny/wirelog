"use strict";

const main = document.querySelector("main");
const hosted = window.wirelogHosted;
const tiles = {tree: "T", blockbeats: "B", odaily: "O", bitget: "Bᵍ"};
const statusNames = {
  queued: "Queued", fetching: "Fetching", export_queued: "Export queued",
  exporting: "Exporting", waiting_google: "Awaiting Google", completed: "Completed",
  failed: "Failed", interrupted: "Interrupted",
};
const active = new Set(["queued", "fetching", "export_queued", "exporting"]);
const offsetLabel = "+03:30";
const displayZone = "UTC" + offsetLabel;
const displayOffsetMs = 210 * 60 * 1000;
const state = {
  config: null, google: {}, enabled: new Set(), groups: {}, target: "1000",
  mode: "count", start_date: "", end_date: "",
  open: "", route: null, version: 0, timer: null, notice: null, busy: false,
};
const number = value => new Intl.NumberFormat().format(value);
const byId = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[c]);
const query = value => encodeURIComponent(value);
const src = id => state.config.sources.find(source => source.id === id);
const label = (source, id) => source?.filters.find(f => f.id === id)?.label || id;

function date(ms, format) {
  return new Intl.DateTimeFormat("en-GB", {...format, timeZone: "UTC", hourCycle: "h23"})
    .format(new Date(ms + displayOffsetMs));
}
function today() {
  return new Date(Date.now() + displayOffsetMs).toISOString().slice(0, 10);
}
function rangeLabel(job) {
  const format = new Intl.DateTimeFormat("en-GB", {dateStyle: "medium", timeZone: "UTC"});
  return format.formatRange(new Date(job.start_date + "T00:00:00Z"), new Date(job.end_date + "T00:00:00Z"));
}
function timestampMs(value) {
  // Both archived UTC and offset-aware publisher rows identify the same absolute instant.
  return typeof value === "number" ? value
    : /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
}
function postTimestamp(value) {
  const ms = timestampMs(value);
  return Number.isFinite(ms) ? new Date(ms + displayOffsetMs).toISOString().replace("Z", offsetLabel) : value;
}
function message(error) { return error instanceof Error ? error.message : "The request failed."; }
function announce(text) {
  clearTimeout(state.notice);
  const el = byId("notice");
  el.textContent = text; el.hidden = false;
  state.notice = setTimeout(() => { el.hidden = true; }, 6500);
}
function failure(el, error) {
  if (el) el.innerHTML = `<p class="error-box" role="alert">${esc(message(error))}</p>`;
}
async function request(path, data) {
  if (hosted) return hosted.request(path, data);
  const options = data === undefined ? {} : {
    method: "POST", headers: {"Content-Type": "application/json", "X-Wirelog": "1"}, body: JSON.stringify(data),
  };
  const response = await fetch(path, {cache: "no-store", ...options});
  let result;
  try { result = await response.json(); }
  catch { throw new Error(`The local service returned HTTP ${response.status}.`); }
  if (!response.ok) {
    const details = result.detail;
    const hint = typeof details === "string" ? details : Array.isArray(details) ? details[0]?.msg : null;
    throw new Error(hint || `The local service returned HTTP ${response.status}.`);
  }
  return result;
}
function sheetStatus(google) {
  state.google = google;
  const dot = byId("google-dot");
  const connected = Boolean(hosted || google.connected);
  dot.classList.toggle("on", connected);
  dot.parentElement.title = hosted ? "GitHub connected"
    : google.connected ? "Google Sheets connected" : "Set up Google Sheets";
}
function route() {
  const [path, qs = ""] = location.hash.slice(1).split("?");
  const [section, id] = (path || "new").split("/");
  const params = new URLSearchParams(qs);
  const offset = Number(params.get("offset") || 0);
  return {section, id, params, offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0};
}
function stamp(status) {
  return `<span class="status ${esc(status)}">${esc(statusNames[status] || status)}</span>`;
}
function title(heading, description = "", extra = "") {
  return `<div class="view-head"><div><h1>${esc(heading)}</h1>${description ? `<p>${esc(description)}</p>` : ""}</div>${extra}</div>`;
}
function pageLink(base, offset) { return `${base}${offset ? `?offset=${offset}` : ""}`; }
function pager(base, offset, limit, total) {
  if (!total) return "";
  const previous = offset > 0 ? `<a href="${esc(pageLink(base, Math.max(0, offset - limit)))}">Previous</a>` : `<span class="unavailable">Previous</span>`;
  const next = offset + limit < total ? `<a href="${esc(pageLink(base, offset + limit))}">Next</a>` : `<span class="unavailable">Next</span>`;
  return `<div class="pager"><span class="caption">${number(Math.min(offset + 1, total))}–${number(Math.min(offset + limit, total))} of ${number(total)}</span><div class="actions">${previous}${next}</div></div>`;
}
function poll(version, fn, delay = 3500) {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    if (version === state.version) fn();
  }, delay);
}
function headerNav(section) {
  for (const link of document.querySelectorAll("[data-nav]")) {
    if (link.dataset.nav === (section === "job" ? "history" : section)) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}
function emptyHistory() {
  return `<div class="history-empty"><span class="empty-icon" aria-hidden="true">≡</span><div><h3>No jobs yet</h3><p class="caption">Start a job to see its progress and saved results here.</p></div></div>`;
}
function jobLabel(id) { return /^\d+$/.test(id) ? id : id.slice(0, 8); }
function jobsTable(data, base, offset, limit, pagination) {
  if (!data.jobs.length) return emptyHistory();
  let rows = "";
  for (const job of data.jobs) {
    const href = `#job/${query(job.id)}`;
    const sources = Object.keys(job.filters).map(id => src(id)?.name || id).join(", ");
    const reason = job.reason ? `<small class="history-reason" title="${esc(job.reason)}">${esc(job.reason)}</small>` : "";
    const messages = job.start_date
      ? `${job.ready ? number(job.result_count) : "—"}<span class="subtime">${esc(rangeLabel(job))}</span>`
      : job.target == null ? "—" : number(job.target);
    rows += `<tr><td><a href="${href}">${esc(jobLabel(job.id))}</a></td><td>${esc(date(job.created, {day: "numeric", month: "short", year: "numeric"}))}<span class="subtime">${esc(date(job.created, {hour: "2-digit", minute: "2-digit"}))}</span></td><td>${esc(sources) || "—"}</td><td>${messages}</td><td>${stamp(job.status)}${reason}</td><td><a class="job-open" aria-label="Open job ${esc(jobLabel(job.id))}" href="${href}">Open</a></td></tr>`;
  }
  return `<div class="table-wrap"><table class="history-table"><thead><tr><th>Job ID</th><th>Created (${displayZone})</th><th>Sources</th><th>Messages</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>${pagination ? pager(base, offset, limit, data.total) : ""}`;
}
async function loadHistory(version, compact = false) {
  const offset = compact ? 0 : state.route.offset;
  const limit = compact ? 4 : 20;
  try {
    const data = await request(`/api/jobs?offset=${offset}&limit=${limit}`);
    if (version !== state.version) return;
    if (!data.jobs.length && offset > 0) { location.hash = "history"; return; }
    byId("jobs-table").innerHTML = jobsTable(data, "#history", offset, limit, !compact);
    if (!compact) byId("history-count").textContent = `${number(data.total)} ${data.total === 1 ? "job" : "jobs"}`;
    poll(version, () => loadHistory(version, compact), data.jobs.some(j => active.has(j.status)) ? (hosted ? 10000 : 3500) : 15000);
  } catch (error) {
    if (version === state.version) {
      failure(byId("jobs-table"), error);
      poll(version, () => loadHistory(version, compact), 7000);
    }
  }
}

function sourceRow(source) {
  const chosen = state.groups[source.id], enabled = state.enabled.has(source.id);
  const names = chosen.map(id => label(source, id)).join(", ");
  const open = state.open === source.id && enabled;
  const options = source.filters.map(f => `<label class="choice"><input type="checkbox" data-choice="${esc(source.id)}" value="${esc(f.id)}" ${chosen.includes(f.id) ? "checked" : ""}>${esc(f.label)}</label>`).join("");
  const selection = chosen.length > 1 ? `${chosen.length} selected` : names;
  const shortcuts = source.id === "blockbeats" ? `<div class="filter-shortcuts"><button type="button" class="filter-action" data-tabs="all" ${chosen.length === source.filters.length ? "disabled" : ""}>Select all tabs</button><button type="button" class="filter-action" data-tabs="crypto" ${chosen.length === 1 && chosen[0] === "crypto" ? "disabled" : ""}>Reset to Crypto</button></div>` : "";
  const scope = source.filters.length === 1
    ? `<span class="scope-static">${esc(names)}</span>`
    : `<button class="scope-button" type="button" data-expand="${esc(source.id)}" id="toggle-${esc(source.id)}" aria-expanded="${open}" aria-controls="group-${esc(source.id)}" aria-label="Publisher filters for ${esc(source.name)}: ${esc(names)}" ${enabled ? "" : "disabled"}>${esc(selection)}<span class="edit-label" aria-hidden="true">${open ? "Close" : "Edit"}</span></button>`;
  return `<div class="source ${enabled ? "" : "off"}"><div class="source-line"><label class="source-toggle"><input data-source="${esc(source.id)}" type="checkbox" ${enabled ? "checked" : ""}><span class="brand-tile ${esc(source.id)}" aria-hidden="true">${esc(tiles[source.id] || source.name[0])}</span><strong>${esc(source.name)}</strong></label>${scope}</div>
    ${open ? `<div class="filter-set" id="group-${esc(source.id)}" role="group" aria-label="${esc(source.name)} publisher filters"><div class="choices">${options}</div>${shortcuts}</div>` : ""}
    ${enabled && source.id === "blockbeats" && (open || chosen.includes("pro")) ? `<p class="filter-note" style="margin:0 0 12px 30px">BlockBeats provides only the public preview for subscriber-only posts in any tab.</p>` : ""}</div>`;
}
function syncSources() {
  byId("sources").innerHTML = state.config.sources.map(sourceRow).join("");
  byId("selected-count").textContent = `${state.enabled.size} selected`;
  byId("start-job").disabled = !state.enabled.size || state.busy;
}
function collectionFields() {
  if (state.mode === "count") {
    return `<label class="field-name" for="target">Message count</label><div class="number-box"><input type="number" id="target" name="target" min="1" step="1" required value="${esc(state.target)}" aria-describedby="target-desc"><span>messages</span></div>
      <p class="caption" id="target-desc">Combined total across selected sources.</p>`;
  }
  const max = today();
  return `<div class="date-fields">
      <label class="field-name" for="start-date">Start date<input type="date" id="start-date" name="start_date" required max="${max}" value="${esc(state.start_date)}" aria-describedby="date-desc"></label>
      <label class="field-name" for="end-date">End date<input type="date" id="end-date" name="end_date" required min="${esc(state.start_date)}" max="${max}" value="${esc(state.end_date)}" aria-describedby="date-desc"></label>
    </div><p class="caption" id="date-desc">Includes both dates in ${displayZone}. Today ends when you start the job.</p>`;
}
function newJob(version) {
  main.innerHTML = title("New job", "Collect messages across your selected news feeds.") +
    `<form id="job-form"><div class="layout"><section class="panel"><div class="panel-head"><h2>News sources</h2><span class="counter" id="selected-count"></span></div><div id="sources"></div></section>
    <aside class="panel settings"><h2>Job settings</h2>
    <fieldset class="collection-mode"><legend class="field-name">Collect by</legend>
      <label><input type="radio" name="mode" value="count" ${state.mode === "count" ? "checked" : ""}> Message count</label>
      <label><input type="radio" name="mode" value="range" ${state.mode === "range" ? "checked" : ""} ${state.config.date_range === true ? "" : 'disabled aria-describedby="range-unavailable"'}> Date range</label>
    </fieldset>${state.config.date_range === true ? "" : '<p class="caption range-unavailable" id="range-unavailable">Restart Wirelog to enable date ranges.</p>'}<div id="collection-fields">${collectionFields()}</div>
    <div class="deliverables"><div><span>Sort order</span><strong>Newest first</strong></div><div><span>Output</span><strong>Google Sheet + raw files</strong></div></div>
    <button class="primary wide" type="submit" id="start-job">Start job</button><div id="job-error"></div></aside></div></form>
    <div class="section-head"><h2>Recent jobs</h2><a class="text-link" href="#history">View history</a></div><section class="panel" id="jobs-table" aria-label="Recent jobs"><p class="loading">Loading jobs…</p></section>`;
  syncSources();
  loadHistory(version, true);
}
function historyPage(version) {
  main.innerHTML = title("Job history", "Open a collection to inspect its progress, messages and downloads.",
    `<a class="button primary" href="#new">New job</a>`) +
    `<section class="panel"><div class="panel-head"><h2>All jobs</h2><span class="counter" id="history-count"></span></div><div id="jobs-table" class="history-list"><p class="loading">Loading jobs…</p></div></section>`;
  loadHistory(version);
}

const signalHeaders = ["Message text", "Detected time", "Message timestamp", "Exchange name", "Ticker",
  "Latest trade time", "Previous trade times", "Listing/Delisting", "Market", "Currency"];
const peakColumns = {"Peak 10 s": "10s", "Peak 1 min": "1m", "Peak 1 h": "1h", "Peak 24 h": "24h"};
const metricHeaders = ["Price at detection", "Retrace from 1 h peak", ...Object.keys(peakColumns), "After 5 min", "After 1 h", "After 24 h"];
const defaultTickerLimit = "first_two";
const signals = {count: "20", exchange: "", market: "", action: "Listing", tickerCount: "", tickerLimit: defaultTickerLimit,
  includeMissingCharts: true, delayMs: 500, durationMinutes: 20,
  trailingSeconds: 60, trailingBasis: "price", trailingSource: "shadows", tpSource: "shadows", profitMethod: "average",
  result: null, visibleRows: [], pending: null, loading: false, error: ""};
const signalFilterFields = {"signal-exchange": "exchange", "signal-market": "market",
  "signal-action": "action", "signal-ticker-count": "tickerCount", "signal-ticker-limit": "tickerLimit",
  "signal-include-missing-charts": "includeMissingCharts"};
const maxDurationMinutes = 24 * 60;
const maxTakeProfitPercent = 300;
const maxTrailingStopPercent = 50;
const signalCalculationSliceMs = 8;
const signalRowBatch = 40;
const signalCharts = {session: null, mounted: new Map(), measurementsById: new Map(), failed: new Set(),
  summaryFrame: null, lbankFrame: null, restored: false, refreshingPlots: false, saving: Promise.resolve()};
// Each pair shares its controls, but has separate inputs, exits and in-flight calculations.
const portfolio = {prefix: "signal"};
const lbankPortfolio = {prefix: "signal-lbank"};
const portfolios = [portfolio, lbankPortfolio];
const signalCacheKey = "wirelog.listingSignals";
// A table change invalidates every saved lookup, including the last-view snapshot.
const signalFields = ["id", "text", "timestamp", "exchange", "action", "ticker", "ticker_count", "market",
  "currency", "announcement_url", "newlistings_url", "detected_at", "trade_times"];
// Older lookups can preview individual rows, but their cursors skip newer sources or chart types.
const signalSchema = [signalHeaders, metricHeaders, signalFields, "chart_key"];
const previousSignalSchema = [...signalSchema, defaultTickerLimit, "include_missing_charts", "coin_listing"];
const startTimeSchema = [...previousSignalSchema, "feed_detection", "coin_listing_start"];
const subminuteSchema = [...startTimeSchema, "subminute"];
const previousSignalVersion = JSON.stringify(subminuteSchema);
const lbankSignalVersion = JSON.stringify([...subminuteSchema, "lbank"]);
const signalCacheVersion = JSON.stringify([...subminuteSchema, "lbank", "published_chart_key"]);
const readableSignalVersions = new Set([previousSignalVersion, lbankSignalVersion, signalCacheVersion]);
const previewSignalVersions = new Set([
  JSON.stringify([...signalSchema, "2"]),
  JSON.stringify([...signalSchema, defaultTickerLimit]),
  JSON.stringify([...signalSchema, defaultTickerLimit, "include_missing_charts"]),
  JSON.stringify(previousSignalSchema),
  JSON.stringify([...previousSignalSchema, "feed_detection"]),
  JSON.stringify(startTimeSchema),
]);
const signalFeeds = ["listing", "delisting", "coin_listing"];
const signalLookups = new Map();
let signalTableSave = Promise.resolve();
let previousSignalRows = [];

function validSignalRows(rows) {
  return Array.isArray(rows) && rows.every(row => Number.isSafeInteger(row?.id) && row.id > 0 &&
    ["Listing", "Delisting"].includes(row.action) && signalFields.every(field => Object.hasOwn(row, field)) &&
    (row.published_chart_key == null || (!row.chart_key && typeof row.published_chart_key === "string" &&
      /^cl1-[a-f0-9]{24}$/.test(row.published_chart_key))) &&
    (row.lbank_chart_key == null || (typeof row.lbank_chart_key === "string" && /^lb1-[a-z0-9-]{1,116}$/.test(row.lbank_chart_key))) &&
    (row.lbank_miss_key == null || /^lbm1-(listing|delisting)-[1-9][0-9]*-[a-f0-9]{24}$/.test(row.lbank_miss_key)) &&
    ((row.exchange !== "Coinbase" && !Object.hasOwn(row, "chart_key")) ||
      (typeof row.chart_key === "string" && /^[a-z0-9-]{1,120}$/.test(row.chart_key))));
}

// Keep the last table visible. The next Load signals must check every old row for LBank.
function savedSignalRows(rows, version) {
  return version === previousSignalVersion ? rows.map(row => ({...row, lbank_chart_pending: true})) : rows;
}

function validSignalDuration(minutes) {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= maxDurationMinutes;
}

// History starts at the signal. The holding period starts at the delayed entry.
function lbankThroughMs() {
  if (!Number.isFinite(signals.delayMs) || !validSignalDuration(signals.durationMinutes)) return null;
  const end = Math.ceil(signals.delayMs + signals.durationMinutes * 60000);
  return end <= 2 * maxDurationMinutes * 60000 ? end : null;
}

function signalLookupSource() {
  return hosted ? state.config.repository ?? null : "local";
}

function signalLookupKey({exchange, action, tickerCount, market = "", tickerLimit = defaultTickerLimit,
    includeMissingCharts = true} = signals) {
  return signalCacheKey + "." + JSON.stringify([signalLookupSource(), exchange, action, tickerCount, market, tickerLimit, includeMissingCharts]);
}

function signalPostCount(rows) {
  return new Set(rows.map(signalPost)).size;
}

function firstSignalPosts(rows, count) {
  const posts = new Set();
  const end = rows.findIndex(row => posts.add(signalPost(row)).size > count);
  return end < 0 ? rows : rows.slice(0, end);
}

function reuseAnnouncementTimes(rows, saved) {
  const notices = new Map();
  for (const row of saved) {
    if (row.channel === "coin_listing" && row.announcement_url && Number.isFinite(signalTimestampMicros(row.announcement_at))) {
      notices.set(row.announcement_url, row.announcement_at);
    }
  }
  if (!notices.size) return rows;
  return rows.map(row => {
    if (row.channel !== "coin_listing" || row.announcement_at || !notices.has(row.announcement_url)) return row;
    const restored = {...row, announcement_at: notices.get(row.announcement_url), start_at: null};
    restored.start_at = signalStart(restored);
    return restored;
  });
}

function mergeSignalRows(rows) {
  // Cached pages and fresh results may contain different reports of one event.
  // Server timestamps are UTC. On a tie prefer the dedicated Telegram feed.
  const events = new Map();
  for (const row of reuseAnnouncementTimes(rows, rows)) {
    const key = JSON.stringify([row.exchange, row.ticker.toLowerCase().normalize(), row.action, row.market, row.timestamp.slice(0, 10)]);
    const current = events.get(key);
    const earlier = !current || (Date.parse(row.timestamp) - Date.parse(current.timestamp) ||
        Number(row.channel === "coin_listing") - Number(current.channel === "coin_listing") ||
        row.id - current.id) <= 0;
    const winner = earlier ? row : current, other = earlier ? current : row;
    // A feed link can arrive in a later refresh than the first Telegram report.
    // Coin Listing charts follow their own announcement or Telegram clock.
    if (winner.action === "Listing" && other?.detected_at && !other.detected_source &&
        (!winner.detected_at || winner.detected_source || (!winner.newlistings_url && other.newlistings_url))) {
      const merged = {...winner, detected_at: other.detected_at, newlistings_url: other.newlistings_url};
      delete merged.detected_source;
      if (winner.channel !== "coin_listing") {
        delete merged.lbank_miss_key;
        if (other.lbank_miss_key) merged.lbank_miss_key = other.lbank_miss_key;
        for (const prefix of ["", "lbank_"]) {
          if (!prefix && !winner.chart_key) continue;
          for (const field of [prefix + "chart_key", prefix + "chart_pending"]) {
            delete merged[field];
            if (other[field]) merged[field] = other[field];
          }
        }
      }
      events.set(key, merged);
    } else {
      events.set(key, winner);
    }
  }
  return [...events.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp) ||
    (a.action === b.action ? 0 : a.action === "Listing" ? -1 : 1) ||
    Number(a.channel === "coin_listing") - Number(b.channel === "coin_listing") || b.id - a.id ||
    (a.ticker_position ?? 1) - (b.ticker_position ?? 1));
}

function savedLookup(key, preview = false) {
  let entry = signalLookups.get(key);
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    if (stored && (!entry || stored.savedAt >= entry.savedAt)) entry = stored;
  } catch { /* Storage is optional. */ }
  if (previewSignalVersions.has(entry?.version)) {
    // Older lookups never verified the resolution of generated charts.
    return preview && validSignalRows(entry.rows) ? {...entry, rows: entry.rows.filter(row => !row.chart_key)} : null;
  }
  if (readableSignalVersions.has(entry?.version) && validSignalRows(entry.rows)) {
    return {...entry, rows: savedSignalRows(entry.rows, entry.version)};
  }
  if (preview) return null;
  signalLookups.delete(key);
  try { localStorage.removeItem(key); } catch { /* Storage is optional. */ }
  return null;
}

function rememberLookup(key, rows, runId, exhausted, resumeAfter, lbankThroughMs, version = signalCacheVersion) {
  if (!validSignalRows(rows)) return;
  const entry = {rows, runId, exhausted, resumeAfter, lbankThroughMs, version, savedAt: Date.now()};
  signalLookups.set(key, entry);
  try { localStorage.setItem(key, JSON.stringify(entry)); } catch { /* Keep the in-memory copy. */ }
  return entry;
}

function signalSettings() {
  const {delayMs, durationMinutes, trailingSeconds, trailingBasis, trailingSource, tpSource, profitMethod} = signals;
  return {delayMs, durationMinutes, trailingSeconds, trailingBasis, trailingSource, tpSource, profitMethod};
}

// Cache the completed plots separately from the table. The calculation version,
// table revision, row order and both price sources must still match on reopen.
const signalPlotKey = "signals-plots-v1";
const signalCalculationVersion = "first-trade-v2";
const peakFields = ["signal-peak", ...Object.values(peakColumns).map(period => "signal-peak-" + period)]
  .flatMap(prefix => ["median", "count", "profit"].map(field => prefix + "-" + field));
const plotNames = ["profit", "tp", "trailing"];

function plotSignature() {
  const {result, visibleRows} = signals;
  if (!result?.savedAt || result.preview || signals.pending || !visibleRows.length || !lbankThroughMs()) return null;
  return JSON.stringify([signalCalculationVersion, signalCacheVersion, result.savedAt, result.lbankThroughMs, signalSettings(),
    visibleRows.map(row => [signalCoinKey(row), row.timestamp, row.exchange, row.market, row.action, row.chart_day,
      signalMeasurementKey(row), row.lbank_chart_key, row.lbank_miss_key, row.chart_pending, row.lbank_chart_pending])]);
}

function schedulePlotSave() {
  const cache = window.wirelogSignalCache;
  if (!cache || signalCharts.saveQueued || cache.available?.() === false) return;
  // Target and stop controls can update both portfolios in the same turn.
  signalCharts.saveQueued = true;
  Promise.resolve().then(() => {
    signalCharts.saveQueued = false;
    if (!signalCharts.session || signalCharts.restored || portfolios.some(group => group.loading) ||
        portfolios.some(({calculation: c}) => !c?.empty && (!c?.profit || !c.tp || c.trailing === undefined))) return;
    const scope = signalLookupSource(), signature = plotSignature();
    if (!scope || !signature) return;
    let recheck = false;
    const metrics = [];
    for (const row of signals.visibleRows) {
      const key = signalMeasurementKey(row);
      const main = signalCharts.measurementsById.get(key);
      if (main === undefined || signalCharts.failed.has(key)) return;
      if (!main || main.transient || row.chart_pending || row.lbank_chart_pending) recheck = true;
      if (row.lbank_chart_key) {
        const extra = signalMeasurementKey(row, row.lbank_chart_key);
        const price = signalCharts.measurementsById.get(extra);
        if (price === undefined || signalCharts.failed.has(extra)) return;
        if (!price || price.transient) recheck = true;
      }
      metrics.push(main?.metrics ?? null);
    }
    // Keep every second and its trade count. Never persist executable HTML,
    // live chart objects, or the reduced path used for drawing the SVG.
    const groups = portfolios.map(({prefix, calculation, exits}) => ({
      displayedCount: exits?.displayedCount ?? 0,
      summaries: plotNames.map(name => byId(prefix + "-" + name + "-summary").textContent),
      profit: calculation.profit ?? null, tp: calculation.tp ?? null, trailing: calculation.trailing ?? null,
    }));
    const peaks = peakFields.map(id => byId(id).textContent);
    signalCharts.saving = signalCharts.saving.then(() =>
      cache.put(scope, signalPlotKey, {signature, recheck, metrics, peaks, groups})).catch(() => {});
  });
}

function validSignalPlots(saved, signature) {
  const texts = (values, n) => Array.isArray(values) && values.length === n && values.every(v => typeof v === "string");
  const count = n => Number.isInteger(n) && n >= 0 && n <= signals.visibleRows.length;
  const points = (values, n) => Array.isArray(values) && values.length === n &&
    values.every(p => count(p?.tradeCount) && (p.tradeCount ? Number.isFinite(p.profit) : p.profit === null));
  return saved?.signature === signature && typeof saved.recheck === "boolean" && texts(saved.peaks, peakFields.length) &&
    (saved.recheck || !signals.visibleRows.some(row => row.chart_pending || row.lbank_chart_pending)) &&
    Array.isArray(saved.metrics) && saved.metrics.length === signals.visibleRows.length &&
    saved.metrics.every(row => saved.recheck && row === null || Array.isArray(row) && row.length === metricHeaders.length &&
      row.every(metric => typeof metric?.label === "string" && typeof metric.value === "string")) &&
    Array.isArray(saved.groups) && saved.groups.length === portfolios.length &&
    saved.groups.every(g => count(g?.displayedCount) && texts(g.summaries, plotNames.length) &&
      (g.displayedCount ? points(g.profit, signals.durationMinutes * 60 + 1) &&
        points(g.tp, maxTakeProfitPercent + 1) && (g.trailing === null || points(g.trailing, maxTrailingStopPercent + 1)) :
        plotNames.every(name => g[name] === null)));
}

function renderSavedPlots(saved) {
  signalCharts.savedMetrics = saved.metrics;
  populateSignalMetrics();
  peakFields.forEach((id, i) => { byId(id).textContent = saved.peaks[i]; });
  updateProfitHeadings();
  portfolios.forEach(({prefix}, i) => {
    const {summaries, profit, tp, trailing, displayedCount} = saved.groups[i];
    plotNames.forEach((name, j) => {
      byId(prefix + "-" + name + "-summary").textContent =
        (saved.recheck ? "Saved preview · " : "") + summaries[j];
    });
    if (profit) renderSignalProfitChart(byId(prefix + "-profit-plot"), profit, signals.delayMs, signals.visibleRows);
    if (tp) renderSignalTakeProfitChart(byId(prefix + "-tp-plot"), tp, signals.profitMethod);
    if (trailing) renderSignalTrailingProfitChart(byId(prefix + "-trailing-plot"), trailing, displayedCount,
      signals.profitMethod, signals.trailingBasis);
  });
  portfolio.loading = lbankPortfolio.loading = saved.recheck ? "Refreshing saved charts" : "";
  updateChartProgress(portfolio);
  updateLbankHistoryHint();
}

function restoreSignalSettings(saved) {
  if (Number.isFinite(saved.delayMs) && saved.delayMs >= 0) signals.delayMs = saved.delayMs;
  if (validSignalDuration(saved.durationMinutes)) signals.durationMinutes = saved.durationMinutes;
  signals.trailingSeconds = saved.trailingSeconds === 1 ? 1 : 60;
  signals.trailingBasis = saved.trailingBasis === "profit" ? "profit" : "price";
  signals.trailingSource = saved.trailingSource === "close" ? "close" : "shadows";
  signals.tpSource = saved.tpSource === "close" ? "close" : "shadows";
  signals.profitMethod = saved.profitMethod === "median" ? "median" : "average";
}

// Keep the full lookup and its selected slice together. A large table can
// exceed Web Storage limits even when the small hosted pointer still fits.
function rememberSignalTable(key, entry, count) {
  const scope = signalLookupSource();
  if (!entry || !scope || (hosted && !entry.runId)) return;
  const ref = {key, runId: entry.runId, count, ...signalSettings()};
  if (hosted) {
    try { localStorage.setItem(signalCacheKey + ".last." + scope, JSON.stringify(ref)); }
    catch { /* The full backup can still restore this table. */ }
  }
  const cache = window.wirelogSignalCache;
  if (cache) {
    // A small refresh must not finish writing ahead of a larger prior lookup.
    signalTableSave = signalTableSave.then(() => cache.put(scope, "signals-last-v1", {ref, entry})).catch(() => {});
  }
}

function restoreSignalTable(ref, backup) {
  if (!Number.isSafeInteger(ref?.count) || ref.count < 1 || typeof ref.key !== "string" ||
      !ref.key.startsWith(signalCacheKey + ".[" + JSON.stringify(signalLookupSource()) + ",")) return;
  const [, exchange, action, tickerCount, market, tickerLimit, includeMissingCharts] =
    JSON.parse(ref.key.slice(signalCacheKey.length + 1));
  const filters = {exchange, action, tickerCount, market, tickerLimit, includeMissingCharts};
  if (![exchange, action, tickerCount, market, tickerLimit].every(value => typeof value === "string") ||
      typeof includeMissingCharts !== "boolean" || signalLookupKey(filters) !== ref.key) return;
  let cached = savedLookup(ref.key);
  if (backup) {
    if (backup.runId !== ref.runId || !Number.isFinite(backup.savedAt) ||
        !readableSignalVersions.has(backup.version) || !validSignalRows(backup.rows) ||
        cached?.savedAt > backup.savedAt || signals.result?.savedAt > backup.savedAt) return;
    // A tab snapshot only holds the selected posts. Restore all history for
    // the next incremental lookup even if we keep that tab's current filters.
    signalLookups.set(ref.key, backup);
    cached = {...backup, rows: savedSignalRows(backup.rows, backup.version)};
  }
  if (!cached || cached.runId !== ref.runId || (signals.result && (signals.result.savedAt || 0) >= cached.savedAt)) return;
  Object.assign(signals, filters, {count: String(ref.count)});
  restoreSignalSettings(ref);
  signals.result = {rows: firstSignalPosts(cached.rows, ref.count), runId: ref.runId, requested: ref.count,
    savedAt: cached.savedAt, resumeAfter: cached.resumeAfter, lbankThroughMs: cached.lbankThroughMs,
    loadedExchange: exchange, loadedMarket: market, loadedAction: action, loadedTickerCount: tickerCount,
    loadedTickerLimit: tickerLimit, loadedIncludeMissingCharts: includeMissingCharts};
  signals.error = "";
  signalCharts.measurementsById.clear();
}

function cacheSignals(freshLookup = false) {
  if (!signals.result || signals.result.preview) return;
  if (hosted) {
    // Keep a changed chart control with the same completed lookup. A filtered
    // preview must never replace a different search or advance its cursors.
    if (!freshLookup && !signals.pending && signals.result.savedAt) {
      const key = signalLookupKey();
      const entry = savedLookup(key);
      if (entry?.savedAt === signals.result.savedAt) rememberSignalTable(key, entry, signals.result.requested);
    }
    return;
  }
  const snapshot = JSON.stringify({...signals.result, version: signalCacheVersion,
    exchange: signals.exchange, market: signals.market, action: signals.action, tickerCount: signals.tickerCount,
    tickerLimit: signals.tickerLimit, includeMissingCharts: signals.includeMissingCharts,
    ...signalSettings()});
  try { sessionStorage.setItem(signalCacheKey, snapshot); } catch { /* Storage is optional. */ }
  if (freshLookup) {
    try { localStorage.setItem(signalCacheKey, snapshot); } catch { /* Keep the tab's copy. */ }
  }
}

function restoreLocalSignals() {
  let tab, latest;
  try { tab = JSON.parse(sessionStorage.getItem(signalCacheKey)); } catch { /* Storage is optional. */ }
  try { latest = JSON.parse(localStorage.getItem(signalCacheKey)); } catch { /* Storage is optional. */ }
  // Keep the tab's current filters unless another tab completed a newer query.
  const saved = (latest?.savedAt || 0) > (tab?.savedAt || 0) ? latest : tab;
  if (!Number.isSafeInteger(saved?.requested) || saved.requested < 1 || !Array.isArray(saved.rows)) return;
  if (signals.result && (!saved.savedAt || signals.result.savedAt >= saved.savedAt)) return;
  if (readableSignalVersions.has(saved.version) && validSignalRows(saved.rows)) {
    saved.rows = savedSignalRows(saved.rows, saved.version);
    signals.result = saved;
    signals.tickerLimit = saved.tickerLimit || defaultTickerLimit;
    signals.includeMissingCharts = saved.includeMissingCharts !== false;
    const key = signalLookupKey({exchange: saved.loadedExchange, market: saved.loadedMarket,
      action: saved.loadedAction, tickerCount: saved.loadedTickerCount, tickerLimit: saved.loadedTickerLimit,
      includeMissingCharts: saved.loadedIncludeMissingCharts});
    const cached = savedLookup(key);
    if (!cached || (cached.exhausted === undefined && cached.rows.length === saved.rows.length)) {
      signalLookups.set(key, {rows: saved.rows, exhausted: signalPostCount(saved.rows) < saved.requested,
        resumeAfter: saved.resumeAfter, lbankThroughMs: saved.lbankThroughMs, version: saved.version, savedAt: 0});
    }
  } else {
    try { sessionStorage.removeItem(signalCacheKey); } catch { /* Storage is optional. */ }
    try { localStorage.removeItem(signalCacheKey); } catch { /* Storage is optional. */ }
  }
  signals.count = String(saved.requested);
  signals.exchange = saved.exchange || "";
  signals.market = saved.market || "";
  signals.action = saved.action ?? signals.action;
  signals.tickerCount = saved.tickerCount || "";
  restoreSignalSettings(saved);
  signals.error = "";
  signalCharts.measurementsById.clear();
}

function signalPost(row) {
  const channel = row.channel === "coin_listing" ? "coin_listing" :
    row.action === "Delisting" ? "DelistingsFeed" : "NewListingsFeed";
  return `${channel}/${query(row.id)}`;
}

function signalCoinKey(row) {
  return `${signalPost(row)}/${row.ticker}`;
}

function signalMeasurementKey(row, key) {
  const source = key ? "lbank/" + key : row.chart_key || row.published_chart_key || signalCoinKey(row);
  return JSON.stringify([source, row.ticker, row.exchange, row.market, row.action, row.timestamp,
    row.chart_day, signalAnchorKind(row), signalStart(row)]);
}

function matchesTickerPosition(row, selection) {
  if (row.ticker_count === 1 || selection === "all") return true;
  const position = row.ticker_position ?? 1;
  return selection === "first_two" ? position <= 2 : position === Number(selection);
}

function needsTickerLookup() {
  if (!signals.result || signals.tickerCount === "single") return false;
  const loaded = signals.result.loadedTickerLimit ?? defaultTickerLimit;
  const selected = signals.tickerLimit;
  // Switching between individual positions can leave no rows visible until the new lookup.
  return loaded !== selected && loaded !== "all" &&
    !(loaded === "first_two" && (selected === "1" || selected === "2"));
}

function signalMessage(row) {
  const announcement = external(row.announcement_url);
  const slug = signalChartSlug(row);
  const newTab = 'target="_blank" rel="noopener noreferrer"';
  const arrow = announcement
    ? `<a class="signal-action" href="${esc(announcement.href)}" ${newTab} aria-label="Open announcement" title="Open announcement">↗</a>`
    : "";
  const chartLink = slug
    ? `<a class="signal-action" href="https://cryptolisting.ws/listings/${slug}/" ${newTab} aria-label="Open chart on CryptoListing.ws" title="Open chart on CryptoListing.ws">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="#555" aria-hidden="true">
          <rect x="1" y="14.4" width="5.8" height="9.6" rx="2.6"/>
          <rect x="9.1" y="8.4" width="5.8" height="15.6" rx="2.6"/>
          <rect x="17.2" y="0" width="5.8" height="24" rx="2.6"/>
        </svg></a>`
    : "";
  const position = esc(row.ticker_position ?? 1);
  const prefix = row.ticker_count > 1
    ? `<span class="signal-position" title="Coin ${position} of ${esc(row.ticker_count)}">#${position}</span> ` : "";
  return prefix + `<a class="signal-message" href="https://t.me/${signalPost(row)}" ${newTab} title="Open message in Telegram">${esc(row.text)}</a> ` +
    `<span class="signal-actions">${arrow}${chartLink}<button class="signal-action signal-copy" type="button" data-copy-message aria-label="Copy message text" title="Copy message text">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
        <rect x="5.5" y="5.5" width="8" height="9" rx="1.5"/><path d="M10.5 3.5V3a1.5 1.5 0 0 0-1.5-1.5H3A1.5 1.5 0 0 0 1.5 3v7A1.5 1.5 0 0 0 3 11.5h.5"/>
      </svg></button></span>`;
}

function signalTime(value) {
  const suffix = typeof value === "string" && value.match(/(\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i);
  const ms = suffix ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return "—";
  // Keep the source's fractional digits, including any finer than a JavaScript millisecond.
  return postTimestamp(ms).slice(0, 19).replace("T", " ") + (suffix[1] || "");
}

function metricPlaceholder(state) {
  const label = state === "loading" ? "Loading chart data" : "Chart metric unavailable";
  const text = state === "loading" ? "…" : "—";
  return `<span class="signal-metric-state" title="${label}" aria-label="${label}">${text}</span>`;
}

function formatPeakTime(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const tenths = Math.round(ms / 100);
  const hours = Math.floor(tenths / 36000), minutes = Math.floor(tenths / 600) % 60;
  const seconds = (tenths % 600) / 10;
  return [hours && `${hours} h`, minutes && `${minutes} min`, seconds && `${seconds} s`].filter(Boolean).join(" ");
}

function median(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function updatePeakMedian(idPrefix, times, measurements) {
  const time = median(times);
  byId(`${idPrefix}-median`).textContent = time === null ? "—" : formatPeakTime(time);
  byId(`${idPrefix}-count`).textContent = `${number(times.length)} peak ${times.length === 1 ? "time" : "times"}`;
  const profit = byId(`${idPrefix}-profit`);
  if (!measurements || time === null || signals.delayMs === null) {
    profit.textContent = "—";
  } else if (time < signals.delayMs) {
    profit.textContent = "— (peak before entry)";
  } else {
    const returns = measurements.map(chart => chart && peakReturn(chart, time, signals.delayMs)).filter(Number.isFinite);
    const total = returns.reduce((sum, value) => sum + value, 0);
    const average = returns.length ? profitPercent.format(total / returns.length) : "—";
    profit.textContent = `${average} (${returns.length}/${measurements.length})`;
  }
}

function signalProfitPoint(returns) {
  const tradeCount = returns.length;
  if (!tradeCount) return {profit: null, tradeCount};
  const profit = signals.profitMethod === "median" ? median(returns.slice())
    : returns.reduce((sum, value) => sum + value, 0) / tradeCount;
  return {profit, tradeCount};
}

function signalTakeProfitPoints(trades) {
  return Array.from({length: maxTakeProfitPercent + 1}, (_, percent) => {
    const target = percent / 100;
    const returns = [];
    for (const trade of trades) {
      const peakProfit = signals.tpSource === "close" ? trade.peakCloseProfit : trade.peakProfit;
      // Allow for rounding when a quoted price lands exactly on a whole-percent target.
      const profit = peakProfit + 4 * Number.EPSILON >= target ? target : trade.timeoutProfit;
      if (Number.isFinite(profit)) returns.push(profit);
    }
    return signalProfitPoint(returns);
  });
}

function trailingReturns() {
  const stops = () => Array.from({length: maxTrailingStopPercent + 1}, () => []);
  return {price: stops(), profit: stops()};
}

// A single trade can exit only once at each threshold. Keep those results
// separately so changing the selection just combines the participating trades.
function tradeStops() {
  return {price: [], profit: []};
}

function collectStops(returns, stops) {
  for (const basis of ["price", "profit"]) {
    const values = stops[basis];
    for (let i = 0; i < values.length; i++) returns[basis][i].push(values[i]);
  }
}

function trailingTrade(chart) {
  return {short: chart.short, bestProfit: 0, nextPriceStop: 0, nextProfitStop: 0};
}

function recordTrailingExits(stops, trade, profit, mode) {
  if (trade.nextPriceStop > maxTrailingStopPercent && trade.nextProfitStop > maxTrailingStopPercent) return;
  const atDeadline = mode === "timeout";
  if (!atDeadline && profit > trade.bestProfit) {
    trade.bestProfit = profit;
    return;
  }
  function closeStops(returns, nextStop, basis) {
    const drawdown = atDeadline ? Infinity : 100 * (trade.bestProfit - profit) / basis;
    // Smaller stops fire first. Allow for rounding at exact percentage boundaries.
    const last = Math.min(maxTrailingStopPercent, Math.floor(drawdown + 1e-10));
    for (; nextStop <= last; nextStop++) {
      const exit = mode === "shadows" ? trade.bestProfit - basis * nextStop / 100 : profit;
      returns[nextStop] = exit;
    }
    return nextStop;
  }
  const bestPriceRatio = 1 + (trade.short ? -trade.bestProfit : trade.bestProfit);
  trade.nextPriceStop = closeStops(stops.price, trade.nextPriceStop, bestPriceRatio);
  if (atDeadline || trade.bestProfit > 0) {
    trade.nextProfitStop = closeStops(stops.profit, trade.nextProfitStop, trade.bestProfit);
  }
}

// Give the browser time to handle input and paint between groups of trades.
function yieldToBrowser() {
  if (window.scheduler?.postTask) return window.scheduler.postTask(() => {});
  return new Promise(resolve => setTimeout(resolve, 0));
}

function reportCalculation(group, label, done, total) {
  const now = performance.now();
  if (done && now < group.nextReport) return;
  group.nextReport = now + 250;
  group.calculating = label ? `${label} · ${number(done)} of ${number(total)}` : "";
  updateChartProgress(group);
}

// Prices are timestamped in microseconds. Add whole seconds on that clock
// so a fractional fill cannot move an exact closing print past a boundary.
function afterEntry(entryMs, seconds) {
  return (Math.round(entryMs * 1000) + seconds * 1_000_000) / 1000;
}

function recordShadowExits(stops, {chart, entryMs, timeoutProfit}, {holdingSeconds}, seconds) {
  const trade = trailingTrade(chart);
  for (const {best, worst, close} of chart.shadowCandles(entryMs, afterEntry(entryMs, holdingSeconds), seconds)) {
    // The order of the high and low is unknown. Test the existing stop first.
    if (worst <= trade.bestProfit) recordTrailingExits(stops, trade, worst, "shadows");
    if (best > trade.bestProfit) {
      trade.bestProfit = best;
      // Only the close is known to follow the new peak.
      if (close < best) recordTrailingExits(stops, trade, close, "shadows");
    }
  }
  if (Number.isFinite(timeoutProfit)) recordTrailingExits(stops, trade, timeoutProfit, "timeout");
}

async function showTrailingChart(group) {
  const {exits, prefix, calculation} = group;
  if (!exits) return;
  calculation.trailing = undefined;
  const {trailing, duration, displayedCount, coverage} = exits;
  const seconds = signals.trailingSeconds;
  const byInterval = trailing[signals.trailingSource];
  const plot = byId(prefix + "-trailing-plot");
  const summary = byId(prefix + "-trailing-summary");
  if (!byInterval[seconds]) {
    summary.textContent = "Calculating trailing stops…";
    if (exits.pendingInterval === seconds) return;
    exits.pendingInterval = seconds;
    const returns = trailingReturns();
    let done = 0;
    reportCalculation(group, "Calculating stops", 0, exits.trades.length);
    let yieldAt = performance.now() + signalCalculationSliceMs;
    for (const trade of exits.trades) {
      if (!trade.shadows[seconds]) {
        const stops = tradeStops();
        recordShadowExits(stops, trade, exits, seconds);
        trade.shadows[seconds] = stops;
        saveTrade(trade.chart);
      }
      collectStops(returns, trade.shadows[seconds]);
      done++;
      if (performance.now() >= yieldAt) {
        reportCalculation(group, "Calculating stops", done, exits.trades.length);
        await yieldToBrowser();
        if (group.exits !== exits || exits.pendingInterval !== seconds) return;
        yieldAt = performance.now() + signalCalculationSliceMs;
      }
    }
    byInterval[seconds] = returns;
  }
  if (exits.pendingInterval != null) reportCalculation(group, "");
  exits.pendingInterval = null;
  const stops = byInterval[seconds][signals.trailingBasis];
  if (!stops.some(returns => returns.length)) {
    plot.textContent = "";
    summary.textContent = "No eligible trade has a priced stop or timed exit at this interval.";
    calculation.trailing = null;
    schedulePlotSave();
    return;
  }
  const interval = signals.trailingSeconds === 60 ? "1-minute" : "1-second";
  const rule = signals.trailingBasis === "profit"
    ? "Once a trade shows a profit, the stop allows it to give back the selected percentage of its peak profit."
    : "The stop trails the best price since entry by the selected percentage.";
  const sampling = signals.trailingSource === "shadows"
    ? `Each ${interval} candle tests the active stop before updating it from the high or low. Hits exit at the stop price.`
    : `Stops update at each ${interval} close after entry.`;
  const source = signals.trailingSource === "shadows" ? "highs and lows" : "closes";
  summary.textContent = group === lbankPortfolio
    ? `${coverage} Stops use ${source} grouped into ${interval} intervals.`
    : `${rule} ${sampling} Open trades close after ${duration}. ` +
      `Each point shows the ${signals.profitMethod} return before fees for trades with a priced exit.`;
  calculation.trailing = stops.map(signalProfitPoint);
  renderSignalTrailingProfitChart(plot, calculation.trailing, displayedCount, signals.profitMethod, signals.trailingBasis);
  schedulePlotSave();
}

function showTakeProfitChart(group) {
  const {exits, prefix} = group;
  if (!exits) return;
  const {trades, duration, coverage} = exits;
  const source = signals.tpSource === "close" ? "1-second closes" : "candle highs and lows";
  byId(prefix + "-tp-summary").textContent = group === lbankPortfolio
    ? `${coverage} Targets use ${source}. Trades that miss the target close at the time limit.`
    : `Targets use ${source} after entry. Each trade closes at its target or ${duration} after entry. ` +
      `Each point shows the ${signals.profitMethod} return before fees across participating coins.`;
  group.calculation.tp = signalTakeProfitPoints(trades);
  renderSignalTakeProfitChart(byId(prefix + "-tp-plot"), group.calculation.tp, signals.profitMethod);
  schedulePlotSave();
}

function updateProfitHeadings() {
  const label = signals.profitMethod === "median" ? "Median" : "Average";
  byId("signal-tp-heading").textContent = `${label} profit by take-profit target`;
  byId("signal-trailing-heading").textContent = `${label} profit by trailing stop`;
}

function showTargetAndStopCharts(groups = portfolios) {
  if (!signals.visibleRows.length) return;
  updateProfitHeadings();
  return Promise.all(groups.map(group => {
    showTakeProfitChart(group);
    return showTrailingChart(group);
  }));
}

// The measured source object belongs to one event, price source and clock.
// Replacing a history therefore invalidates its calculations without affecting
// the other coins, even when the exchange or ticker name is shared.
const calculatedTrades = new WeakMap();
const peakReturns = new WeakMap();

// Persist the latest calculation window for each verified price file and
// event clock. Serialize one coin at a time, keeping chart rendering independent
// from storage speed. Only the changed intervals need new stop calculations.
const tradeWrites = new Map();
let writingTrades = false;
function saveTrade(chart) {
  const cache = window.wirelogSignalCache;
  const store = cache?.tradeStore?.(chart);
  if (!store || !cache.available()) return;
  tradeWrites.set(store, calculatedTrades.get(chart));
  if (writingTrades) return;
  writingTrades = true;
  Promise.resolve().then(async () => {
    try {
      for (const [source, entry] of tradeWrites) {
        tradeWrites.delete(source);
        const {trade, delayMs, last, holdEntry} = entry;
        // JSON represents missing quotes as null. Zero remains a priced exit.
        const data = trade && {...trade, closes: Array.from(trade.closes),
          starts: trade.starts && Array.from(trade.starts)};
        await cache.put(source.scope, source.key, {revision: source.revision, calculation: signalCalculationVersion,
          delayMs, last, holdEntry, trade: data});
      }
    } finally { writingTrades = false; }
  });
}

function readTrade(chart, delayMs, last, holdEntry) {
  const store = window.wirelogSignalCache?.tradeStore?.(chart);
  if (!store?.saved) return;
  const saved = store.saved;
  store.saved = null;
  if (saved.calculation !== signalCalculationVersion || saved.delayMs !== delayMs ||
      saved.last !== last || saved.holdEntry !== holdEntry) return;
  const trade = saved.trade;
  if (trade === null) return null;
  const validStops = stops => [stops?.profit, stops?.price].every(values =>
    Array.isArray(values) && values.length <= maxTrailingStopPercent + 1 && values.every(Number.isFinite));
  if (!Number.isFinite(trade?.entryMs) || trade.entryMs < delayMs ||
      !Number.isFinite(trade.peakProfit) || !Number.isFinite(trade.peakCloseProfit) ||
      !(Number.isFinite(trade.timeoutProfit) || (!holdEntry && trade.timeoutProfit === null)) ||
      !trade.shadows || typeof trade.shadows !== "object" ||
      ![1, 60].every(s => validStops(trade.closeStops?.[s]) &&
        (trade.shadows[s] === undefined || validStops(trade.shadows[s])))) return;
  const {closes, starts} = trade;
  if (!Array.isArray(closes) || !closes.length || closes.length > last + 1 ||
      !closes.every(p => (!holdEntry && p === null) || Number.isFinite(p))) return;
  if (starts == null ? closes.length !== last + 1 :
      !Array.isArray(starts) || starts.length !== closes.length || starts[0] !== 0 ||
      !starts.every((s, i) => Number.isInteger(s) && s <= last && (!i || starts[i - 1] < s))) return;
  return {...trade, starts: starts && Uint32Array.from(starts), closes: Float64Array.from(closes, p => p ?? NaN)};
}

function peakReturn(chart, time, delayMs) {
  if (!chart.profitAt) return null;
  let cached = peakReturns.get(chart);
  if (cached?.delayMs !== delayMs) {
    cached = {delayMs, values: new Map()};
    peakReturns.set(chart, cached);
  }
  // Filter changes can move a median to a fractional millisecond. Use the
  // original history at that exact instant instead of rounding to a close.
  if (!cached.values.has(time)) cached.values.set(time, chart.profitAt(time, delayMs));
  return cached.values.get(time);
}

function calculateTrade(chart, delayMs, last, holdEntry) {
  // The delay is a lower bound. Start the entire holding period at the
  // actual fill so waiting for a trade cannot earn a return or hit a stop.
  const entryMs = chart.entryAt?.(delayMs);
  if (!Number.isFinite(entryMs)) return null;
  const outcome = chart.takeProfitWindow?.(entryMs, afterEntry(entryMs, last));
  // Keep the same LBank cohort across every second, target and stop.
  if (!outcome || (holdEntry && !Number.isFinite(outcome.timeoutProfit))) return null;
  const closeStops = {1: tradeStops(), 60: tradeStops()};
  const perSecond = trailingTrade(chart), perMinute = trailingTrade(chart);
  const quote = {nextMs: -Infinity, endMs: Infinity};
  let peak = 0, testedClose, profit, priced;
  const closes = new Float64Array(last + 1).fill(NaN);
  let changes = 0;
  for (let second = 0; second <= last; second++) {
    const exitMs = afterEntry(entryMs, second);
    if (exitMs > quote.endMs) break;
    if (exitMs >= quote.nextMs) {
      profit = chart.profitAt(exitMs, entryMs, quote);
      priced = Number.isFinite(profit);
    }
    // Holding the entry in a quiet LBank interval contributes zero to the
    // chart, but is not a new close that could trigger a stop.
    if (priced) closes[second] = profit;
    else if (holdEntry && exitMs < quote.nextMs) closes[second] = 0;
    if (!second || !Object.is(closes[second], closes[second - 1])) changes++;
    if (!priced || second === 0) continue;
    const mode = second === last ? "timeout" : "close";
    // A long candle can supply many identical closes. The first repeat
    // after a new high still matters for a zero-percent trailing stop.
    if (profit !== testedClose || second === last) {
      testedClose = profit > perSecond.bestProfit ? undefined : profit;
      recordTrailingExits(closeStops[1], perSecond, profit, mode);
      peak = Math.max(peak, profit);
    }
    if (second % 60 === 0) recordTrailingExits(closeStops[60], perMinute, profit, mode);
  }
  // Keep long flat stretches as runs. Dense series keep one double per
  // second instead, with no rounding, sampling or shortened coverage.
  const trade = {...outcome, entryMs, peakCloseProfit: peak, closeStops, shadows: {}};
  if ((changes + 1) * 12 >= closes.byteLength) return {...trade, closes};
  const starts = new Uint32Array(changes + 1);
  const values = new Float64Array(changes + 1);
  let n = 0;
  for (let i = 0; i < closes.length; i++) {
    if (i && Object.is(closes[i], closes[i - 1])) continue;
    starts[n] = i;
    values[n++] = closes[i];
  }
  return {...trade, starts: starts.subarray(0, n), closes: values.subarray(0, n)};
}

function measuredTrade(chart, delayMs, last, holdEntry) {
  if (!chart) return null;
  let cached = calculatedTrades.get(chart);
  if (!cached || cached.delayMs !== delayMs || cached.last !== last || cached.holdEntry !== holdEntry) {
    const saved = readTrade(chart, delayMs, last, holdEntry);
    const trade = saved === undefined ? calculateTrade(chart, delayMs, last, holdEntry) : saved;
    cached = {delayMs, last, holdEntry, trade};
    calculatedTrades.set(chart, cached);
    // When shadows are selected, save once the first stop interval is ready.
    if (saved === undefined && (!trade || signals.trailingSource === "close")) saveTrade(chart);
  }
  return cached.trade;
}

function addExitReturns({starts, closes}, totals, counts) {
  // Preserve table-order addition, including the distinction between an
  // unpriced second and a genuine flat return.
  for (let i = 0; i < closes.length; i++) {
    const profit = closes[i];
    if (Number.isNaN(profit)) continue;
    const end = starts ? starts[i + 1] ?? totals.length : i + 1;
    for (let s = starts ? starts[i] : i; s < end; s++) {
      totals[s] += profit;
      counts[s]++;
    }
  }
}

async function updateSignalProfitCharts(group, measurements, delayMs, durationMinutes, waiting = 0) {
  const {prefix} = group;
  const lbank = group === lbankPortfolio;
  const plot = byId(prefix + "-profit-plot");
  const summary = byId(prefix + "-profit-summary");
  const tpPlot = byId(prefix + "-tp-plot");
  const tpSummary = byId(prefix + "-tp-summary");
  const trailingPlot = byId(prefix + "-trailing-plot");
  const trailingSummary = byId(prefix + "-trailing-summary");
  const calculation = {};
  group.calculation = calculation;
  if (group.calculating) reportCalculation(group, "");
  const keepPreview = group.rendered && measurements.length;
  group.exits = null;
  if (!keepPreview) {
    group.rendered = false;
    plot.textContent = tpPlot.textContent = trailingPlot.textContent = "";
  }
  if (!Number.isFinite(delayMs)) {
    summary.textContent = tpSummary.textContent = trailingSummary.textContent = "Enter a valid trade delay.";
    return;
  }
  if (!validSignalDuration(durationMinutes)) {
    summary.textContent = tpSummary.textContent = trailingSummary.textContent = "Enter a whole number of minutes from 1 to 1,440.";
    return;
  }
  if (lbank && !lbankThroughMs()) {
    summary.textContent = tpSummary.textContent = trailingSummary.textContent =
      "LBank history supports up to 48 hours including the entry delay. Shorten the delay or duration.";
    return;
  }
  if (!measurements.length) {
    let message = waiting ? "Loading chart data…" : "No displayed signal is eligible for calculations.";
    if (group === lbankPortfolio) {
      message = waiting ? "Waiting for the first usable LBank chart…" :
        signals.result?.progress && signals.pending ? "Waiting for LBank histories…" :
        group.failed ? "No usable LBank charts loaded. Retry the failed downloads." :
        signals.visibleRows.some(row => row.lbank_chart_pending && !row.lbank_chart_key)
        ? "LBank history is missing for these signals. Choose Load signals to check again."
        : "No displayed coins have eligible LBank trades or 1-second candles around the signal start.";
    }
    summary.textContent = tpSummary.textContent = trailingSummary.textContent = message;
    if (!waiting) {
      calculation.empty = true;
      schedulePlotSave();
    }
    return;
  }
  const duration = durationMinutes === 1 ? "1 minute" : `${number(durationMinutes)} minutes`;
  const unit = signals.visibleRows.length > signalPostCount(signals.visibleRows) ? "coins" : "signals";
  const holdingSeconds = durationMinutes * 60;
  if (!keepPreview) summary.textContent = tpSummary.textContent = trailingSummary.textContent = "Calculating profits…";
  // Process one price history at a time, keeping the original summation order
  // at each second. A full day across hundreds of rows takes many frames.
  const totals = new Float64Array(holdingSeconds + 1);
  const counts = new Uint32Array(holdingSeconds + 1);
  const closeStops = {1: trailingReturns(), 60: trailingReturns()};
  const trades = [];
  let processed = 0, fullCount = 0;
  reportCalculation(group, "Calculating returns", 0, measurements.length);
  let yieldAt = performance.now() + signalCalculationSliceMs;
  for (const chart of measurements) {
    const trade = measuredTrade(chart, delayMs, holdingSeconds, lbank);
    if (trade) {
      // Compare histories covering the whole hold. Retain a partial curve
      // only until the first complete trade arrives, without a second pass.
      const full = Number.isFinite(trade.timeoutProfit);
      if (full && !fullCount && trades.length) {
        totals.fill(0);
        counts.fill(0);
      }
      if (full || !fullCount) addExitReturns(trade, totals, counts);
      if (full) fullCount++;
      // Shorter histories can still establish a target or stop hit.
      collectStops(closeStops[1], trade.closeStops[1]);
      collectStops(closeStops[60], trade.closeStops[60]);
      trades.push({chart, ...trade});
    }
    processed++;
    if (performance.now() >= yieldAt) {
      reportCalculation(group, "Calculating returns", processed, measurements.length);
      await yieldToBrowser();
      if (group.calculation !== calculation) return;
      yieldAt = performance.now() + signalCalculationSliceMs;
    }
  }
  reportCalculation(group, "");
  if (!trades.length) {
    calculation.empty = true;
    schedulePlotSave();
    group.rendered = false;
    plot.textContent = tpPlot.textContent = trailingPlot.textContent = "";
    if (lbank) {
      summary.textContent = tpSummary.textContent = trailingSummary.textContent =
        `0 of ${number(measurements.length)} ${unit} have LBank prices at entry and after ${duration}. An entry requires a recorded trade at or after the delay.`;
      return;
    }
    summary.textContent = tpSummary.textContent = trailingSummary.textContent =
      waiting ? "Waiting for a chart with entry and exit prices…" :
        `No eligible signal has both an entry price and a later price within ${duration}.`;
    return;
  }

  const points = Array.from(counts, (tradeCount, second) =>
    ({profit: tradeCount ? totals[second] / tradeCount : null, tradeCount}));
  const total = lbank ? measurements.length : measurements.length + waiting;
  const count = `${number(fullCount)} of ${number(total)} ${unit}`;
  const coverage = `${count} ${trades.length === 1 ? "has" : "have"} LBank prices at entry and after ${duration}.`;
  summary.textContent = lbank
    ? `${coverage} Each second uses the last available price, starting at entry.`
    : fullCount
    ? `Equal-weight return before fees · ${count} with prices through ${duration} after entry. Each trade contributes after its first price update.`
    : `Partial history · No trade covers ${duration} after entry. Each second averages available returns before fees.`;
  calculation.profit = points;
  renderSignalProfitChart(plot, points, delayMs, signals.visibleRows);
  group.rendered = true;
  group.exits = {trades, trailing: {close: closeStops, shadows: {}}, holdingSeconds, duration, coverage,
    displayedCount: lbank ? trades.length : total};
  return showTargetAndStopCharts([group]);
}

function cancelSignalSummaries() {
  if (signalCharts.summaryFrame != null) cancelAnimationFrame(signalCharts.summaryFrame);
  if (signalCharts.lbankFrame != null) cancelAnimationFrame(signalCharts.lbankFrame);
  signalCharts.summaryFrame = null;
  signalCharts.lbankFrame = null;
  signalCharts.refreshingPlots = false;
  for (const group of portfolios) {
    clearTimeout(group.preview?.timer);
    group.preview = null;
    group.loading = "";
    group.calculating = "";
    group.failed = 0;
    group.calculation = null;
    group.exits = null;
    group.rendered = false;
  }
}

function eligibleSignalRows() {
  return signals.visibleRows
    .filter(row => !(row.exchange === "Upbit" && row.action === "Listing" && row.ticker?.toUpperCase() === "RITUAL"));
}

function updatePortfolio(group, rows, flush = false) {
  const lbank = group === lbankPortfolio;
  const prices = [];
  let waiting = 0, failed = 0;
  for (const row of rows) {
    if (lbank && row.lbank_miss_key && !row.lbank_chart_key) continue;
    const key = signalMeasurementKey(row, lbank && row.lbank_chart_key);
    const measurement = signalCharts.measurementsById.get(key);
    if (measurement === undefined) {
      waiting++;
      continue;
    }
    if (signalCharts.failed.has(key)) failed++;
    // Keep unavailable primary rows in the displayed count. LBank counts
    // only its own eligible prices, including those from a primary chart.
    const price = lbank && !row.lbank_chart_key ? measurement?.lbank : measurement;
    if (!lbank || price) prices.push(price);
  }
  group.loading = waiting ? `${number(rows.length - waiting)} of ${number(rows.length)} rows checked` : "";
  group.failed = failed;
  updateChartProgress(group);
  if (!lbank) updatePeakSummaries(prices, waiting);

  // A slow market must not block the rest. Recalculate in table order at
  // growing batch sizes, after a pause in arrivals and when all rows settle.
  const previous = group.preview;
  if (previous && prices.length === previous.prices.length &&
      prices.every((chart, i) => chart === previous.prices[i]) && (prices.length || !!waiting === previous.waiting)) {
    // The last row may have no eligible LBank data, leaving the points unchanged.
    if (previous.waiting && !waiting) schedulePlotSave();
    previous.waiting = !!waiting;
    return;
  }
  if (waiting && previous && prices.length) {
    if (previous.busy) {
      previous.dirty = true;
      return;
    }
    // Coalesce a burst of local hits before drawing the first primary
    // preview. Do not postpone it indefinitely as more rows arrive.
    const first = !lbank && !previous.prices.length;
    if (!flush && (first || prices.length < previous.prices.length * 4)) {
      if (first && previous.timer != null) return;
      clearTimeout(previous.timer);
      previous.timer = setTimeout(() => {
        if (group.preview === previous) updatePortfolio(group, eligibleSignalRows(), true);
      }, first ? 300 : 1500);
      return;
    }
  }
  clearTimeout(previous?.timer);
  const preview = group.preview = {prices, waiting: !!waiting, busy: prices.length > 0};
  updateSignalProfitCharts(group, prices, signals.delayMs, signals.durationMinutes, waiting).finally(() => {
    preview.busy = false;
    if (group.preview === preview && preview.dirty) updatePortfolio(group, eligibleSignalRows());
  });
}

function updateChartProgress(group) {
  const {prefix, loading, calculating, failed} = group;
  const progress = group === lbankPortfolio && signals.result?.progress;
  const status = [];
  if (progress) status.push(`${number(progress.done)} of ${number(progress.total)} histories checked`);
  if (loading) status.push(loading);
  if (calculating) status.push(calculating);
  if (failed) status.push(`${number(failed)} chart ${failed === 1 ? "download" : "downloads"} failed`);
  const text = status.length ? "Preliminary · " + status.join(" · ") : "";
  if (group === portfolio) {
    const header = byId("signal-chart-progress");
    header.hidden = !text;
    header.textContent = text ? "Signal charts · " + status.join(" · ") : "";
  }
  for (const chart of plotNames) {
    const note = byId(`${prefix}-${chart}-progress`);
    if (!note) continue;
    note.textContent = text;
    if (group === portfolio) note.parentElement.hidden = !text;
    byId(`${prefix}-${chart}-retry`).hidden = !failed;
  }
}

function updateLbankHistoryHint() {
  updateChartProgress(lbankPortfolio);
  const end = lbankThroughMs();
  const extend = end > (signals.result?.lbankThroughMs || 0);
  const retry = signals.visibleRows.some(row => row.lbank_chart_pending);
  const loading = signals.pending?.lbankThroughMs >= end;
  for (const chart of plotNames) {
    const hint = byId(`signal-lbank-${chart}-history`);
    if (!hint) continue;
    hint.hidden = !end || (!extend && !retry);
    hint.textContent = loading ? "Checking LBank history…" :
      extend ? "Load signals for the full duration" : "Retry incomplete LBank history";
    hint.disabled = loading || signals.loading;
  }
}

function updateSignalSummaries(reset = true) {
  if (!reset) signalCharts.summaryFrame = null;
  if (!reset && signalCharts.refreshingPlots) {
    // Keep the entire saved preview until its replacement has all the inputs.
    // Replacing it with the first few arrivals would drop most coins on screen.
    const checked = signals.visibleRows.filter(row => signalCharts.measurementsById.has(signalMeasurementKey(row)) &&
      (!row.lbank_chart_key || signalCharts.measurementsById.has(signalMeasurementKey(row, row.lbank_chart_key)))).length;
    if (checked < signals.visibleRows.length) {
      for (const group of portfolios) {
        group.loading = `Refreshing saved charts · ${number(checked)} of ${number(signals.visibleRows.length)} rows checked`;
        updateChartProgress(group);
      }
      return;
    }
    reset = true;
  }
  if (reset) cancelSignalSummaries();
  const rows = eligibleSignalRows();
  for (const group of portfolios) updatePortfolio(group, rows);
}

function updatePeakSummaries(measurements, waiting) {
  const groups = new Map(Object.values(peakColumns).map(period => [period, []]));
  const allTimes = [];
  for (const measurement of measurements) {
    if (!measurement) continue;
    for (const [period, time] of Object.entries(measurement.peakTimes)) groups.get(period).push(time);
    allTimes.push(...new Set(Object.values(measurement.peakTimes)));
  }
  const settled = waiting ? null : measurements;
  updatePeakMedian("signal-peak", allTimes, settled);
  for (const [period, times] of groups) updatePeakMedian(`signal-peak-${period}`, times, settled);
}

function updateSignalMetrics(detail, metrics, state = "unavailable", reset = false) {
  // The price queue covers the full selection, including rows not yet in the table.
  if (!detail) return;
  const cells = detail.previousElementSibling.querySelectorAll(".signal-metric");
  cells.forEach((cell, index) => {
    const metric = metrics?.[index];
    if (!metric) {
      if (!reset && (cell.dataset.state === state || (state === "loading" && cell.dataset.state === "ready"))) return;
      cell.dataset.state = state;
      cell.innerHTML = metricPlaceholder(state);
      return;
    }

    // Keep per-chart labels such as "Low 10 s" visible in their shared columns.
    const label = metric.label !== metricHeaders[index] ? `<small class="signal-metric-label">${esc(metric.label)}</small>` : "";
    const direction = ["up", "down"].includes(metric.direction) ? metric.direction : "";
    const value = `<strong class="signal-metric-value" data-direction="${direction}">${esc(metric.value)}</strong>`;
    const sub = metric.detail ? `<small class="signal-metric-detail">${esc(metric.detail)}</small>` : "";
    cell.dataset.state = "ready";
    cell.innerHTML = `<span class="signal-copy signal-metric-data" role="button" tabindex="0" title="Copy text">${[label, value, sub].filter(Boolean).join("\n")}</span>`;
  });
}

function signalRow(row, index) {
  const start = signalStart(row);
  const at = postTimestamp(start).slice(0, 19);
  const coinListing = row.channel === "coin_listing";
  const params = new URLSearchParams({coin: row.ticker, at, interval: "1m"});
  const href = esc(`${hosted ? "#candles" : "./candles/"}?${params}`);
  const schedule = row.trade_times;
  const tradingTime = t => (schedule.qualifiers?.[t] === "on_or_after" ? "From " : "") + signalTime(t);
  const latest = schedule?.current?.map(tradingTime).join("\n") || (schedule ? "Time pending" : "—");
  const previous = schedule?.previous?.map(tradingTime).join("\n") || "—";
  const cells = [row.text, signalTime(coinListing ? start : row.detected_at), signalTime(row.timestamp), row.exchange, row.ticker,
    latest, previous, row.action, row.market || "—", row.currency || "—"];
  const chartId = `signal-chart-${index}`;
  const metrics = metricHeaders.map(() =>
    `<td class="signal-metric-cell"><a class="signal-chart-link" href="${href}" tabindex="-1" aria-hidden="true"></a><span class="signal-metric" data-state="loading">${metricPlaceholder("loading")}</span></td>`
  ).join("");
  const provider = row.chart_key ? "Candle Viewer" : "CryptoListing.ws";
  const toggle = `<button class="signal-action signal-toggle" type="button" data-signal-chart="${index}" aria-controls="${chartId}" aria-expanded="false"
    aria-label="${provider} chart for ${esc(row.ticker)}" title="Show or hide ${provider} chart">
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg></button>`;
  return "<tr>" + cells.map((value, i) => {
    const access = i === 4 ? `aria-label="Open 1-minute chart for ${esc(row.ticker)} at ${esc(at)} ${displayZone}"` : 'tabindex="-1" aria-hidden="true"';
    const content = i === 0 ? `<div class="signal-summary">${toggle}<div>${signalMessage(row)}</div></div>`
      : `<span class="signal-copy" role="button" tabindex="0" title="Copy text">${esc(value)}</span>`;
    let source = "";
    if (i === 1 && coinListing) {
      const label = signalAnchorKind(row) === "announcement" ? "Announcement" : "Telegram";
      const hint = row.announcement_at ? `Announcement published ${signalTime(row.announcement_at)} ${displayZone}`
        : "Announcement time unavailable";
      source = `<small class="signal-detection-source" title="${esc(hint)}">${label}</small>`;
    } else if (i === 1 && row.detected_source === "CryptoListing.ws" && value !== "—") {
      source = '<small class="signal-detection-source">CryptoListing.ws</small>';
    } else if (i === 1 && row.chart_key && !row.detected_at) {
      source = '<small class="signal-detection-source">Chart uses Telegram post time</small>';
    }
    return `<td><a class="signal-chart-link" href="${href}" ${access}></a>${content}${source}</td>`;
  }).join("") + metrics + `</tr><tr class="signal-chart-row" id="${chartId}" hidden><td colspan="${cells.length + metricHeaders.length}"><div class="signal-chart-mount"></div></td></tr>`;
}

function signalTable(rows) {
  if (!rows.length) return "";
  const headers = [...signalHeaders, ...metricHeaders];
  if (rows.some(row => row.channel === "coin_listing")) {
    headers[1] = "Signal start";
    headers[signalHeaders.length] = "Price at start";
  }
  function candleSource(chart, source) {
    return `<label for="signal-${chart}-source">Candle price
      <select id="signal-${chart}-source">
        <option value="close"${source === "close" ? " selected" : ""}>Close</option>
        <option value="shadows"${source === "shadows" ? " selected" : ""}>Shadows</option>
      </select>
    </label>`;
  }
  function chartPlots(chart) {
    const main = "signal-" + chart, lbank = "signal-lbank-" + chart;
    return `<div class="lbank-header" hidden><span class="caption" id="${main}-progress"></span>
        <button type="button" data-retry-downloads="primary" id="${main}-retry" hidden>Retry failed downloads</button></div>
      <p id="${main}-summary" class="caption"></p><div id="${main}-plot" class="profit-chart-body"></div>
      <section class="lbank-comparison" aria-labelledby="${main}-heading ${lbank}-heading">
        <div class="lbank-header"><h3 id="${lbank}-heading">LBank only</h3>
          <span class="caption">Millisecond trades and 1-second candles</span>
          <span class="caption" id="${lbank}-progress"></span>
          <button type="button" data-retry-downloads id="${lbank}-retry" hidden>Retry failed downloads</button>
          <button type="submit" form="signals-form" id="${lbank}-history" hidden></button></div>
        <p id="${lbank}-summary" class="caption"></p><div id="${lbank}-plot" class="profit-chart-body"></div>
      </section>`;
  }
  function summary(prefix, label, title) {
    return `<p title="${title}">${label}<br>
      <strong id="${prefix}-median">—</strong> · <span id="${prefix}-count">0 peak times</span><br>
      <span title="Average return from the delayed entry to this peak time, long for listings and short for delistings. The count shows priced coins out of eligible coins.">Average profit <strong id="${prefix}-profit">—</strong></span></p>`;
  }
  return `<p class="caption" id="signal-chart-progress" hidden></p>
    <div class="caption signal-peak-summaries">
    ${summary("signal-peak", "Total best peak time", "Median across all four Peak columns, counting each distinct peak time once per row")}
    ${Object.entries(peakColumns).map(([header, period]) => summary(`signal-peak-${period}`,
      `Total best peak time (${header.replace("Peak ", "")})`, `Median elapsed time in the ${header} column for eligible signals`)).join("")}
    </div>
    <div class="table-wrap results-scroll panel signal-scroll" role="region" aria-label="Listing signals" tabindex="0">
    <table class="signals-table"><thead><tr>${headers.map(h => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead>
    <tbody>${rows.slice(0, signalRowBatch).map(signalRow).join("")}</tbody></table></div>
    <section class="panel signal-profit-chart" aria-labelledby="signal-trailing-heading">
    <div class="panel-head"><h2 id="signal-trailing-heading">Profit by trailing stop</h2>
    <div class="profit-chart-controls">
    <label for="signal-trailing-basis">Stop basis
      <select id="signal-trailing-basis">
        <option value="price"${signals.trailingBasis === "price" ? " selected" : ""}>Best price</option>
        <option value="profit"${signals.trailingBasis === "profit" ? " selected" : ""}>Peak profit</option>
      </select>
    </label>
    <label for="signal-trailing-interval">Interval
      <select id="signal-trailing-interval">
        <option value="1"${signals.trailingSeconds === 1 ? " selected" : ""}>1 second</option>
        <option value="60"${signals.trailingSeconds === 60 ? " selected" : ""}>1 minute</option>
      </select>
    </label>
    ${candleSource("trailing", signals.trailingSource)}</div></div>
    ${chartPlots("trailing")}</section>
    <section class="panel signal-profit-chart" aria-labelledby="signal-profit-heading">
    <div class="panel-head"><h2 id="signal-profit-heading">Portfolio profit by exit time</h2></div>
    ${chartPlots("profit")}</section>
    <section class="panel signal-profit-chart" aria-labelledby="signal-tp-heading">
    <div class="panel-head"><h2 id="signal-tp-heading">Profit by take-profit target</h2>
    <div class="profit-chart-controls">${candleSource("tp", signals.tpSource)}</div></div>
    ${chartPlots("tp")}</section>`;
}

function populateSignalMetrics(start = 0, reset = false) {
  for (let i = start; i < signals.visibleRows.length; i++) {
    const detail = byId(`signal-chart-${i}`);
    if (!detail) break;
    const key = signalMeasurementKey(signals.visibleRows[i]);
    // An expanded chart kept across a refresh still displays its own measurements.
    const retained = signalCharts.mounted.get(detail);
    if (retained && "measurement" in retained) signalCharts.measurementsById.set(key, retained.measurement);
    const measurement = signalCharts.measurementsById.get(key);
    if (measurement !== undefined || reset) {
      updateSignalMetrics(detail, measurement?.metrics, measurement === undefined ? "loading" : "unavailable", reset);
    } else if (signalCharts.savedMetrics) {
      updateSignalMetrics(detail, signalCharts.savedMetrics[i]);
    }
  }
}

function renderSignalTable(rows) {
  const results = byId("signals-results");
  results.innerHTML = signalTable(rows);
  if (rows.length <= signalRowBatch) return;
  // Each row has 19 cells with links and controls. Build the next batch
  // near the end of the scroll area without disturbing the live charts.
  const scroller = results.querySelector(".signal-scroll");
  let shown = signalRowBatch;
  function appendRows() {
    if (!scroller.isConnected || shown >= rows.length) return;
    const start = shown;
    const batch = rows.slice(start, start + signalRowBatch);
    scroller.querySelector("tbody").insertAdjacentHTML("beforeend",
      batch.map((row, i) => signalRow(row, start + i)).join(""));
    shown += batch.length;
    populateSignalMetrics(start);
  }
  scroller.addEventListener("scroll", () => {
    if (scroller.scrollTop + 2 * scroller.clientHeight >= scroller.scrollHeight) appendRows();
  });
  scroller.addEventListener("focusin", event => {
    if (event.target.closest("tr")?.nextElementSibling?.id === `signal-chart-${shown - 1}`) appendRows();
  });
}

function matchesSignalExchange(exchange, selection) {
  if (selection === "non-upbit") return exchange !== "Upbit";
  return !selection || exchange === selection;
}

function matchesTickerCount(row, selection) {
  if (!selection) return true;
  let count = row.ticker_count;
  if (count == null) {
    // Older saved rows store the original headline and only the first ticker.
    const tickers = row.text?.trimStart().match(/^\$[^\s,・]+(?:,[ \t]*\$[^\s,・]+)*/)?.[0];
    count = tickers ? new Set(tickers.split(/,[ \t]*/)).size : 0;
  }
  return selection === "single" ? count === 1 : count > 1;
}

function syncSignalTickerLimit(rows) {
  const picker = byId("signal-ticker-limit");
  picker.parentElement.hidden = signals.tickerCount === "single";
  // Extend the initial choices for longer headlines, even if only one chart was loaded.
  const max = rows.reduce((n, row) => Math.max(n, row.ticker_count || 1), 10);
  const choices = Array.from({length: max}, (_, i) => i + 1);
  const selected = Number(signals.tickerLimit);
  if (selected > max) choices.push(selected);
  const options = choices.map(n => `<option value="${n}">${n}</option>`);
  options.splice(2, 0, '<option value="first_two">1 &amp; 2</option>');
  picker.innerHTML = options.join("") + '<option value="all">All</option>';
  picker.value = signals.tickerLimit;
}

function matchingSignalRows(rows) {
  return rows.filter(row => matchesSignalExchange(row.exchange, signals.exchange) &&
    !signalCharts.measurementsById.get(signalMeasurementKey(row))?.minuteOnly &&
    (signals.includeMissingCharts || !row.chart_key) &&
    (!signals.market || row.market === signals.market) &&
    (!signals.action || row.action === signals.action) && matchesTickerCount(row, signals.tickerCount) &&
    matchesTickerPosition(row, signals.tickerLimit));
}

function cachedSignalPreview(count) {
  if (signalPostCount(signals.visibleRows) >= count) return firstSignalPosts(signals.visibleRows, count);
  const keys = new Set(signalLookups.keys());
  try {
    for (let i = 0; i < localStorage.length; i++) keys.add(localStorage.key(i));
  } catch { /* Storage is optional. */ }
  const prefix = signalCacheKey + ".[" + JSON.stringify(signalLookupSource()) + ",";
  const entries = [...keys].filter(key => key?.startsWith(prefix)).map(key => savedLookup(key, true))
    .filter(Boolean).sort((a, b) => a.savedAt - b.savedAt);
  const matches = matchingSignalRows(previousSignalRows).concat(entries.flatMap(entry => matchingSignalRows(entry.rows)));
  return firstSignalPosts(mergeSignalRows(matches), count);
}

function samePrimaryRow(a, b) {
  const primary = ({lbank_chart_key, lbank_chart_pending, lbank_miss_key, ...row}) => JSON.stringify(row);
  return a === b || primary(a) === primary(b);
}

function updateSignalResults(refresh = false, recalculate = false) {
  const rows = signals.result?.rows || [];
  syncSignalTickerLimit(rows);
  const visible = matchingSignalRows(rows);
  const sameRows = signalCharts.session && visible.length === signals.visibleRows.length &&
    visible.every((row, i) => samePrimaryRow(row, signals.visibleRows[i]));
  if (sameRows && !refresh) {
    // A checkpoint changes only supplementary chart links. Leave the table,
    // expanded frames and in-flight primary requests in place.
    const changed = visible.filter((row, i) => row.lbank_chart_key !== signals.visibleRows[i].lbank_chart_key ||
      row.lbank_miss_key !== signals.visibleRows[i].lbank_miss_key ||
      row.lbank_chart_pending !== signals.visibleRows[i].lbank_chart_pending ||
      (recalculate && row.lbank_chart_pending && row.lbank_chart_key));
    signals.visibleRows = visible;
    if (signalCharts.restored && (changed.length || recalculate)) resumeSignalPrices();
    else {
      if (changed.length) preloadLbankCharts(changed, signalCharts.session.signal);
      if (recalculate && visible.length) updateSignalSummaries();
      else if (changed.length) updatePortfolio(lbankPortfolio, eligibleSignalRows());
    }
  }
  if (!sameRows || refresh) {
    const nextSession = visible.length ? new AbortController() : null;
    if (nextSession && signalCharts.session && !refresh && !recalculate) {
      window.wirelogSignalChart.retainRows?.(visible, signalCharts.session.signal, nextSession.signal);
    }
    // Keep an expanded chart's range when a fresh lookup returns the same rows.
    const reopen = closeSignalCharts(sameRows);
    signalCharts.session = nextSession;
    if (!sameRows) renderSignalTable(visible);
    signals.visibleRows = visible;
    if (visible.length) {
      populateSignalMetrics(0, sameRows);
      updateSignalSummaries();
      preloadSignalCharts(visible, !refresh && !recalculate);
    }
    for (const {index, detail} of reopen) mountSignalChart(index, detail);
  }
  updateSignalStatus();
}

async function preloadSignalCharts(rows, reopening) {
  const {signal} = signalCharts.session;
  const cache = window.wirelogSignalCache;
  const signature = reopening && cache && !signalCharts.measurementsById.size &&
    cache.available?.() !== false && plotSignature();
  if (signature) {
    // Expanding a single row can still request its own interactive chart.
    // Defer all other price reads until a calculation input changes.
    signalCharts.restored = true;
    const saved = await cache.get(signalLookupSource(), signalPlotKey).catch(() => null);
    if (signal.aborted || !signalCharts.restored) return;
    if (signature === plotSignature() && validSignalPlots(saved, signature)) {
      renderSavedPlots(saved);
      if (!saved.recheck) return;
      signalCharts.refreshingPlots = true;
    }
    signalCharts.restored = false;
  }
  loadSignalPrices(rows, signal);
}

function resumeSignalPrices() {
  if (signalCharts.refreshingPlots) {
    updateSignalSummaries();
    return true;
  }
  if (!signalCharts.restored) return false;
  signalCharts.restored = false;
  updateSignalSummaries();
  loadSignalPrices(signals.visibleRows, signalCharts.session.signal);
  return true;
}

function loadSignalPrices(rows, signal) {
  // A filter changes the row indices, not the underlying price histories.
  // Keep the original measurements (including a confirmed unavailable price)
  // so an unchanged trade keeps its cached calculations and exact timestamps.
  const primary = [], indices = [], supplements = [];
  rows.forEach((row, i) => {
    if (!signalCharts.measurementsById.has(signalMeasurementKey(row))) {
      primary.push(row);
      indices.push(i);
    }
    if (row.lbank_chart_key && !signalCharts.measurementsById.has(signalMeasurementKey(row, row.lbank_chart_key))) {
      supplements.push(row);
    }
  });
  if (!primary.length && !supplements.length) return;
  hosted?.prepareChartPacks?.(rows);
  if (primary.length) preloadPrimaryCharts(primary, signal, indices);
  if (supplements.length) preloadLbankCharts(supplements, signal);
}

function preloadPrimaryCharts(rows, signal, indices) {
  // All rows contribute to the portfolio. Only expanded rows need a live iframe.
  window.wirelogSignalChart.preload(rows, signal, (i, measurement, failed) => {
    if (signal.aborted) return;
    const index = indices ? indices[i] : i;
    const mounted = signalCharts.mounted.get(byId(`signal-chart-${index}`));
    if (mounted && "measurement" in mounted) return;
    recordSignalMeasurement(index, measurement, failed);
  });
}

function scheduleLbankUpdate() {
  if (signalCharts.summaryFrame != null || signalCharts.lbankFrame != null) return;
  signalCharts.lbankFrame = requestAnimationFrame(() => {
    signalCharts.lbankFrame = null;
    if (signalCharts.refreshingPlots) updateSignalSummaries(false);
    else updatePortfolio(lbankPortfolio, eligibleSignalRows());
  });
}

async function preloadLbankCharts(rows, signal) {
  if (signal.aborted || !rows.some(row => row.lbank_chart_key)) return;
  function record(index, measurement, failed) {
    if (signal.aborted) return;
    const row = rows[index];
    const key = signalMeasurementKey(row, row.lbank_chart_key);
    const previous = signalCharts.measurementsById.get(key);
    if (failed) signalCharts.failed.add(key);
    else signalCharts.failed.delete(key);
    // Keep an existing series visible if the new download fails.
    signalCharts.measurementsById.set(key, measurement ?? previous ?? null);
    scheduleLbankUpdate();
  }
  try {
    await window.wirelogSignalChart.preloadLbank(rows, signal, record);
  } catch {
    // The batch may have reported some rows before it failed.
  }
  if (signal.aborted) return;
  rows.forEach((row, i) => {
    if (row.lbank_chart_key && !signalCharts.measurementsById.has(signalMeasurementKey(row, row.lbank_chart_key))) {
      record(i, null, true);
    }
  });
}

function retryChartDownloads(primaryOnly) {
  const signal = signalCharts.session?.signal;
  if (!signal || signal.aborted) return;
  const primary = [], supplements = [], indices = [];
  signals.visibleRows.forEach((row, index) => {
    if (!primaryOnly && row.lbank_miss_key && !row.lbank_chart_key) return;
    const supplement = !primaryOnly && row.lbank_chart_key;
    const key = signalMeasurementKey(row, supplement);
    if (!signalCharts.failed.delete(key)) return;
    if (!signalCharts.measurementsById.get(key)) signalCharts.measurementsById.delete(key);
    if (supplement) supplements.push(row);
    else {
      primary.push(row);
      indices.push(index);
      updateSignalMetrics(byId(`signal-chart-${index}`), null, "loading");
    }
  });
  const rows = eligibleSignalRows();
  if (primary.length) updatePortfolio(portfolio, rows);
  updatePortfolio(lbankPortfolio, rows);
  if (primary.length) preloadPrimaryCharts(primary, signal, indices);
  preloadLbankCharts(supplements, signal);
}

function closeSignalCharts(keepExpanded = false) {
  const reopen = [];
  cancelSignalSummaries();
  signalCharts.session?.abort();
  signalCharts.session = null;
  signalCharts.restored = false;
  signalCharts.savedMetrics = null;
  for (const key of signalCharts.failed) {
    if (!signalCharts.measurementsById.get(key)) signalCharts.measurementsById.delete(key);
  }
  signalCharts.failed.clear();
  for (const [detail, mount] of signalCharts.mounted) {
    if (keepExpanded && !detail.hidden) {
      if (mount.ready && !signals.visibleRows[mount.index].chart_pending &&
          !detail.querySelector(".signal-chart-mount").dataset.chartRetry) continue;
      reopen.push({index: mount.index, detail});
    }
    removeSignalChart(detail);
  }
  return reopen;
}

function removeSignalChart(detail) {
  const mount = signalCharts.mounted.get(detail);
  if (!mount) return;
  mount.controller.abort();
  signalCharts.mounted.delete(detail);
  detail.querySelector(".signal-chart-mount").replaceChildren();
}

function recordSignalMeasurement(index, measurement, failed = false) {
  const key = signalMeasurementKey(signals.visibleRows[index]);
  if (signalCharts.failed.has(key) === failed && signalCharts.measurementsById.get(key) === measurement) return;
  if (failed) signalCharts.failed.add(key);
  else signalCharts.failed.delete(key);
  signalCharts.measurementsById.set(key, measurement);
  // An older preview or a published chart unavailable during collection
  // can first reveal its resolution when the browser fetches it.
  if (measurement?.minuteOnly) {
    updateSignalResults();
    return;
  }
  updateSignalMetrics(byId(`signal-chart-${index}`), measurement?.metrics);
  if (signalCharts.restored) return;
  // Cached charts can all arrive together. Sort the peak times once per frame.
  signalCharts.summaryFrame ??= requestAnimationFrame(() => updateSignalSummaries(false));
}

async function mountSignalChart(index, detail) {
  if (signalCharts.mounted.has(detail)) return;
  const row = signals.visibleRows[index];
  const key = signalMeasurementKey(row);
  const container = detail.querySelector(".signal-chart-mount");
  const controller = new AbortController();
  const mount = {index, controller, ready: false};
  signalCharts.mounted.set(detail, mount);
  try {
    await window.wirelogSignalChart.mount(container, row, controller.signal, true, measurement => {
      if (controller.signal.aborted) return;
      mount.measurement = measurement;
      recordSignalMeasurement(index, measurement);
    });
    mount.ready = true;
  } catch (error) {
    if (!controller.signal.aborted) {
      if (!signalCharts.measurementsById.has(key)) recordSignalMeasurement(index, null);
      failure(container, error);
      container.dataset.chartRetry = "true";
    }
  }
}

async function toggleSignalChart(button) {
  const index = Number(button.dataset.signalChart);
  const detail = byId(button.getAttribute("aria-controls"));
  const expanding = detail.hidden;
  button.setAttribute("aria-expanded", String(expanding));
  detail.hidden = !expanding;
  if (expanding) await mountSignalChart(index, detail);
  else removeSignalChart(detail);
}

function updateSignalStatus() {
  updateLbankHistoryHint();
  const button = byId("load-signals");
  button.disabled = signals.loading;
  button.textContent = signals.loading ? "Loading…" : signals.error ? "Retry" : "Load signals";
  byId("signal-count").disabled = signals.loading;
  for (const id of Object.keys(signalFilterFields)) byId(id).disabled = signals.loading;
  const status = byId("signals-status");
  status.classList.toggle("error-box", Boolean(signals.error));
  if (signals.error) status.textContent = signals.error;
  else if (signals.result?.progress && signals.pending) {
    const {done, total} = signals.result.progress;
    status.textContent = `Showing ${number(signalPostCount(signals.visibleRows))} signals · Checking LBank history (${number(done)}/${number(total)})…`;
  } else if (signals.loading) status.textContent = hosted ? "Collecting signals through GitHub Actions…" : "Collecting signals from Telegram…";
  else if (signals.result?.preview) {
    const count = signalPostCount(signals.visibleRows);
    status.textContent = `Showing ${number(count)} cached ${count === 1 ? "signal" : "signals"}`;
    if (signals.pending) status.textContent += " · Checking for more matches…";
  } else if (signals.result) {
    const {rows, requested, loadedExchange, loadedMarket, loadedAction, loadedTickerCount} = signals.result;
    const {exchange, market, action, tickerCount} = signals;
    const count = signalPostCount(rows);
    const visibleCount = signalPostCount(signals.visibleRows);
    const filters = [];
    if (exchange && exchange !== loadedExchange) filters.push(exchange);
    if (market && market !== loadedMarket) filters.push(market);
    if (action && action !== loadedAction) filters.push(action + "s");
    if (tickerCount && tickerCount !== loadedTickerCount) filters.push(tickerCount + "-ticker");
    if (!signals.includeMissingCharts && signals.result.loadedIncludeMissingCharts !== false) filters.push("CryptoListing.ws only");
    if (filters.length && !visibleCount) {
      status.textContent = "No matching signals in the loaded results. Use Load signals to fetch them.";
      return;
    }
    const scope = (loadedExchange ? loadedExchange + " " : "") + (loadedMarket ? loadedMarket + " " : "") +
      (loadedTickerCount ? loadedTickerCount + "-ticker " : "") +
      (loadedAction ? loadedAction.toLowerCase() + " " : "");
    const total = `${number(count)} ${scope}${count === 1 ? "signal" : "signals"}`;
    const filtered = visibleCount < count || filters.length;
    const summary = filtered ? [`Showing ${number(visibleCount)} of ${total}`, ...filters].join(" · ") : total;
    if (count < requested) {
      status.textContent = (filtered ? summary + ". " : "") +
        `Found ${number(count)} of ${number(requested)} requested ${scope}signals with charts in the available history.`;
    } else {
      status.textContent = `${summary} · Newest first`;
    }
    if (signals.visibleRows.length > visibleCount) status.textContent += ` · ${number(signals.visibleRows.length)} coin rows`;
    if (signals.pending) {
      const progress = signals.pending.retryMode === "only" ? "Retrying incomplete LBank histories…" :
        signals.pending.refreshCharts ? "Updating charts…" : "Checking for new posts…";
      status.textContent += (count < requested ? " " : " · ") + progress;
    } else if (needsTickerLookup()) {
      status.textContent += " · Use Load signals to fetch the selected ticker positions.";
    } else if (signals.includeMissingCharts && signals.result.loadedIncludeMissingCharts === false) {
      status.textContent += " · Use Load signals to include Candle Viewer charts.";
    }
  } else status.textContent = "";
}

function syncSignalMarket() {
  const market = byId("signal-market");
  market.parentElement.hidden = signals.exchange !== "Coinbase";
  if (market.parentElement.hidden) signals.market = "";
  market.value = signals.market;
}

// A refresh can be just a few LBank patches on top of hundreds of posts.
// Only an exact, complete saved lookup can replace that archive base.
function cachedSignalBase(query) {
  const key = signalLookupKey({exchange: query.exchange || "", market: query.market || "",
    action: query.action || "", tickerCount: query.ticker_count || "",
    tickerLimit: String(query.ticker_limit ?? defaultTickerLimit),
    includeMissingCharts: query.include_missing_charts !== false});
  const entry = savedLookup(key, true);
  if (entry?.runId === query.base_run && entry.version === query.schema &&
      signalPostCount(entry.rows) === query.cached_count) return entry.rows;
}

async function signalsPage(version) {
  if (signals.pending) return renderSignalsPage();
  const scope = signalLookupSource();
  if (!hosted) restoreLocalSignals();
  else if (scope && !signals.result) {
    try { restoreSignalTable(JSON.parse(localStorage.getItem(signalCacheKey + ".last." + scope))); }
    catch { /* Fall back to the full backup or archive. */ }
  }
  const opened = signals.result;
  if (opened || !hosted) renderSignalsPage();
  else main.innerHTML = title("Listing Signals") + '<p class="caption" role="status">Opening the last saved signals…</p>';
  const cache = window.wirelogSignalCache;
  if (scope && cache && cache.available?.() !== false) {
    // A previous successful Web Storage write can be older than the full
    // backup. Keep its immediate preview while checking for a newer table.
    const selection = () => JSON.stringify([signalLookupKey(), signals.count, signalSettings()]);
    const original = selection();
    const saved = await cache.get(scope, "signals-last-v1").catch(() => null);
    if (version !== state.version || signals.pending || signals.result !== opened || selection() !== original) return;
    if (saved?.entry) {
      try { restoreSignalTable(saved.ref, saved.entry); } catch { /* Ignore damaged backups. */ }
      if (signals.result !== opened) {
        if (opened) closeSignalCharts();
        renderSignalsPage();
      }
    }
  }
  if (hosted) {
    const initial = signals.result, initialKey = signalLookupKey(), initialCount = signals.count;
    try {
      const saved = await hosted.latestSignals(signals.result?.runId, cachedSignalBase);
      if (version !== state.version || signals.pending || signals.result !== initial ||
          signalLookupKey() !== initialKey || signals.count !== initialCount ||
          Number(saved?.runId) < Number(initial?.runId)) return;
      if (previewSignalVersions.has(saved?.query?.schema) && validSignalRows(saved.rows)) {
        previousSignalRows = saved.rows.filter(row => !row.chart_key);
      }
      if (readableSignalVersions.has(saved?.query?.schema) && validSignalRows(saved.rows)) {
        const {runId, query} = saved;
        const rows = mergeSignalRows(savedSignalRows(saved.rows, query.schema));
        signals.count = String(query.count || signalPostCount(rows) || 20);
        signals.exchange = query?.exchange || "";
        signals.market = query?.market || "";
        signals.action = query?.action || "";
        signals.tickerCount = query?.ticker_count || "";
        signals.tickerLimit = String(query.ticker_limit ?? defaultTickerLimit);
        signals.includeMissingCharts = query.include_missing_charts !== false;
        const key = signalLookupKey();
        let cached = savedLookup(key);
        if (cached?.runId !== runId || cached?.exhausted === undefined) {
          const newerOnly = signalFeeds.some(feed => query["after_" + feed]) && !signalFeeds.some(feed => query["before_" + feed]);
          cached = rememberLookup(key, rows, runId, signalPostCount(rows) < query.count || Boolean(newerOnly),
            saved.resume_after ?? saved.empty_after, query.lbank_through_ms, query.schema);
        }
        rememberSignalTable(key, cached, Number(signals.count));
        signals.result = {rows: firstSignalPosts(rows, query.count), runId, requested: query.count,
          savedAt: cached?.savedAt, lbankThroughMs: query.lbank_through_ms, loadedExchange: signals.exchange,
          loadedMarket: signals.market, loadedAction: signals.action, loadedTickerCount: signals.tickerCount,
          loadedTickerLimit: signals.tickerLimit, loadedIncludeMissingCharts: signals.includeMissingCharts};
        signals.error = "";
        signalCharts.measurementsById.clear();
      }
    } catch (error) {
      if (version !== state.version) return;
      announce(`Could not open the saved signals. ${message(error)}`);
    }
    if (initial && signals.result === initial) return;
    if (initial) closeSignalCharts();
    renderSignalsPage();
  }
}

function renderSignalsPage() {
  main.innerHTML = title("Listing Signals", "Expand a row for its chart. Click a message to open Telegram, another field to copy it, or empty space to view 1-minute candles.") +
    `<div class="signal-controls"><form id="signals-form" class="signals-form"><div><label class="field-name" for="signal-count">Signal count</label>
    <div class="number-box"><input type="number" id="signal-count" min="1" step="1" required value="${esc(signals.count)}"></div></div>
    <div><label class="field-name" for="signal-exchange">Exchange</label><select id="signal-exchange"></select></div>
    <div hidden><label class="field-name" for="signal-market">Market</label><select id="signal-market">
      <option value="">All</option><option value="Roadmap">Roadmap</option>
    </select></div>
    <div><label class="field-name" for="signal-action">Signal type</label><select id="signal-action">
      <option value="">All</option><option value="Listing">Listings</option><option value="Delisting">Delistings</option>
    </select></div>
    <div><label class="field-name" for="signal-ticker-count">Ticker count</label><select id="signal-ticker-count">
      <option value="">All</option><option value="single">Single ticker</option><option value="multi">Multi ticker</option>
    </select></div>
    <div><label class="field-name" for="signal-ticker-limit">Ticker position</label><select id="signal-ticker-limit"></select></div>
    <label class="choice"><input type="checkbox" id="signal-include-missing-charts">Include signals without CryptoListing.ws charts</label>
    <button class="primary" id="load-signals" type="submit">Load signals</button></form>
    <div><label class="field-name" for="signal-delay">Trade delay (ms)</label>
    <div class="number-box"><input type="number" id="signal-delay" aria-describedby="signal-entry-rule" min="0" step="any" required value="${esc(signals.delayMs)}"></div></div>
    <div><label class="field-name" for="signal-duration">Trade duration (min)</label>
    <div class="number-box"><input type="number" id="signal-duration" min="1" max="${maxDurationMinutes}" step="1" required value="${esc(signals.durationMinutes)}"></div></div>
    <div><label class="field-name" for="signal-profit-method">TP &amp; Trailing SL profit</label>
    <select id="signal-profit-method">
      <option value="average">Average</option><option value="median">Median</option>
    </select></div></div>
    <p id="signal-entry-rule" class="caption">Entry uses the first recorded trade at or after the delay. The holding period starts at that trade. Signals without a qualifying trade are excluded from returns.</p>
    <p id="signals-status" class="caption" role="status"></p><div id="signals-results"></div>`;
  const filter = byId("signal-exchange");
  filter.innerHTML = '<option value="">All exchanges</option>' + state.config.signal_exchanges
    .map(exchange => `<option value="${esc(exchange)}">${esc(exchange)}</option>`).join("");
  for (const [id, field] of Object.entries(signalFilterFields)) {
    const input = byId(id);
    if (input.type === "checkbox") input.checked = signals[field];
    else input.value = signals[field];
  }
  byId("signal-profit-method").value = signals.profitMethod;
  syncSignalMarket();
  updateSignalResults();
}

async function loadSignals(retryOnly = false) {
  if (signals.loading) return;
  const throughMs = lbankThroughMs();
  // The chart button belongs to the displayed lookup even if the form has
  // since been edited or the table has been filtered locally.
  const base = retryOnly && throughMs && throughMs <= signals.result?.lbankThroughMs ? signals.result : null;
  const selection = base ? {exchange: base.loadedExchange, action: base.loadedAction, market: base.loadedMarket,
    tickerCount: base.loadedTickerCount, tickerLimit: base.loadedTickerLimit,
    includeMissingCharts: base.loadedIncludeMissingCharts} : signals;
  const count = base ? base.requested : Number(byId("signal-count").value);
  if (!Number.isSafeInteger(count) || count < 1) {
    signals.error = "Enter a positive whole number.";
    updateSignalStatus();
    return;
  }
  if (!base) signals.count = String(count);
  signals.error = "";
  let fresh = false;
  const key = signalLookupKey(selection);
  if (signals.pending?.key === key && signals.pending.count === count && signals.pending.lbankThroughMs === throughMs) return;
  const cached = savedLookup(key);
  const rows = cached?.rows || [];
  // Other queries can supply matching rows immediately, but only an exact lookup
  // can prove how much history was checked or serve as the archived base run.
  const preview = cached ? [] : cachedSignalPreview(count);
  const cachedCount = signalPostCount(rows);
  const incomplete = rows.filter(row => row.lbank_chart_pending);
  const retryMode = incomplete.length && throughMs && throughMs <= cached.lbankThroughMs &&
    cached.version === signalCacheVersion && (!hosted || cached.runId) ? (base ? "only" : "refresh") : null;
  const requestThrough = retryMode ? cached.lbankThroughMs : throughMs;
  // A retry can reuse both the saved feed cursors and the primary charts.
  // Older schemas and longer durations still require a new coverage check.
  const refreshCharts = !retryMode && ((cached && cached.version !== signalCacheVersion) ||
    rows.some(row => row.chart_pending || row.lbank_chart_pending) ||
    (rows.length > 0 && throughMs > (cached.lbankThroughMs || 0)));
  const pending = {key, count, refreshCharts, retryMode, lbankThroughMs: throughMs};
  signals.pending = pending;
  // Older caches have no exhaustion flag. Check their history once in the background.
  signals.loading = retryMode !== "only" && (cached ? cachedCount < count && cached.exhausted === false : !preview.length);
  if (signals.loading) updateSignalStatus();
  try {
    const {exchange, market, action, tickerCount, tickerLimit, includeMissingCharts} = selection;
    const scope = {requested: count, loadedExchange: exchange, loadedMarket: market, loadedAction: action,
      loadedTickerCount: tickerCount, loadedTickerLimit: tickerLimit, loadedIncludeMissingCharts: includeMissingCharts};
    const params = new URLSearchParams({count});
    if (exchange) params.set("exchange", exchange);
    if (market) params.set("market", market);
    if (action) params.set("action", action);
    if (tickerCount) params.set("ticker_count", tickerCount);
    if (tickerLimit !== defaultTickerLimit) params.set("ticker_limit", tickerLimit);
    if (!includeMissingCharts) params.set("include_missing_charts", "false");
    if (requestThrough) params.set("lbank_through_ms", requestThrough);
    const fullPath = `/api/signals?${params}`;
    if (cached || preview.length) {
      // Show the saved slice immediately while checking for changes.
      signals.result = {...scope, rows: cached ? firstSignalPosts(rows, count) : preview, preview: !cached,
        runId: cached?.runId, lbankThroughMs: cached?.lbankThroughMs, savedAt: Date.now()};
      updateSignalResults();
    }
    if (cached && !refreshCharts) {
      if (cachedCount) params.set("cached_count", cachedCount);
      for (const row of rows) {
        const channel = row.channel === "coin_listing" ? row.channel : row.action.toLowerCase();
        if (!params.has("after_" + channel)) params.set("after_" + channel, row.id);
        if (!cached.exhausted) params.set("before_" + channel, row.id);
      }
      for (const channel of signalFeeds) {
        const cursor = cached.resumeAfter?.[channel];
        if (!cursor) continue;
        if (cursor > Number(params.get("after_" + channel))) params.set("after_" + channel, cursor);
        // All of this channel's newest reports may have lost to earlier copies.
        // Keep its older history available when expanding the cached lookup.
        if (!cached.exhausted && !params.has("before_" + channel)) params.set("before_" + channel, cursor + 1);
      }
      if (rows.length && signalFeeds.some(feed => (feed === "coin_listing" || !action || feed === action.toLowerCase()) &&
          !params.has("after_" + feed))) {
        params.set("oldest", rows.at(-1).timestamp);
      }
      if (hosted && rows.length && cached.runId) params.set("base_run", cached.runId);
      if (hosted && retryMode) params.set("lbank_retry", retryMode);
    }
    const lookup = (path, full = false) => hosted ? hosted.request(path, undefined, signalCacheVersion, page => {
      if (signals.pending !== pending || !page.lbank_progress || !validSignalRows(page.rows)) return;
      const partial = rows.length && !refreshCharts && !full ?
        mergeSignalRows([...rows, ...page.rows]) : reuseAnnouncementTimes(page.rows, rows);
      signals.result = {...scope, rows: firstSignalPosts(partial, count), preview: true, progress: page.lbank_progress};
      const refresh = refreshCharts && !pending.hasPreview;
      pending.hasPreview = true;
      signals.loading = false;
      if (refresh) signalCharts.measurementsById.clear();
      if (state.route.section === "signals" && byId("load-signals")) updateSignalResults(refresh);
    }) : request(path);
    const path = `/api/signals?${params}`;
    let next;
    if (!hosted && retryMode) {
      const [page, patch] = await Promise.all([
        retryMode === "only" ? {rows: [], resume_after: cached.resumeAfter} : lookup(path),
        request("/api/signals/lbank", {rows: incomplete, lbank_through_ms: requestThrough}),
      ]);
      next = {...page, rows: [...page.rows, ...patch.rows], retry_count: patch.rows.length};
    } else {
      next = await lookup(path);
    }
    if (signals.pending !== pending) return;
    let merged = rows.length && !refreshCharts ? mergeSignalRows([...rows, ...next.rows]) : reuseAnnouncementTimes(next.rows, rows);
    fresh = !cached || refreshCharts;
    // A duplicate spanning the cache boundary can consume the last requested
    // post. Refill from all feeds before declaring history exhausted.
    const additions = next.retry_count ? next.rows.slice(0, -next.retry_count) : next.rows;
    if (!fresh && retryMode !== "only" && !cached.exhausted && signalPostCount(merged) < count &&
        signalPostCount(merged) < cachedCount + signalPostCount(additions)) {
      next = await lookup(fullPath, true);
      if (signals.pending !== pending) return;
      merged = reuseAnnouncementTimes(next.rows, merged);
      fresh = true;
    }
    // A successful lookup that couldn't fill the request reached the end of history.
    const exhausted = retryMode === "only" ? cached.exhausted :
      signalPostCount(merged) < count || (!refreshCharts && cached?.exhausted === true);
    // Keep an unchanged archive from growing a chain of empty refreshes.
    const unchanged = !fresh && cached.exhausted === exhausted && merged.length === rows.length &&
      merged.every((row, i) => row === rows[i] || (retryMode && JSON.stringify(row) === JSON.stringify(rows[i])));
    const resumeAfter = next.resume_after ?? next.empty_after;
    const requestedThrough = unchanged ? cached.lbankThroughMs : requestThrough;
    const savedRun = unchanged ? cached.runId : next.runId;
    const entry = rememberLookup(key, merged, savedRun, exhausted, resumeAfter, requestedThrough);
    rememberSignalTable(key, entry, count);
    if (fresh && !pending.hasPreview) signalCharts.measurementsById.clear();
    signals.result = {...scope, rows: firstSignalPosts(merged, count), runId: next.runId, resumeAfter,
      lbankThroughMs: requestedThrough, savedAt: entry?.savedAt ?? Date.now()};
    cacheSignals(true);
  } catch (error) {
    if (signals.pending === pending) signals.error = message(error);
  } finally {
    if (signals.pending === pending) {
      signals.pending = null;
      signals.loading = false;
      if (state.route.section === "signals" && byId("load-signals")) {
        updateSignalResults(fresh && !pending.hasPreview && !signals.error, !signals.error);
      }
    }
  }
}

function external(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url : null;
  } catch { return null; }
}
function linkTimestamp(value) {
  const url = external(value);
  if (!url) return NaN;
  const {hostname, pathname} = url;
  // Decode the time bits before converting a 64-bit post ID to a JS number.
  if (/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(hostname)) {
    const match = pathname.match(/^\/(?:\w+|i\/web)\/status(?:es)?\/([1-9]\d{14,18})(?:\/|$)/);
    if (match) return Number(BigInt(match[1]) >> 22n) + 1288834974657;
  } else if (/^(?:www\.)?discord(?:app)?\.com$/.test(hostname)) {
    const match = pathname.match(/^\/channels\/(?:\d+|@me)\/\d+\/([1-9]\d{14,18})\/?$/);
    if (match) return Number(BigInt(match[1]) >> 22n) + 1420070400000;
  } else if (hostname === "truthsocial.com") {
    const match = pathname.match(/^\/@[\w.]+\/([1-9]\d{17})\/?$/);
    if (match) return Number(BigInt(match[1]) >> 16n);
  } else if (hostname === "tree.news" && pathname === "/preview_article") {
    const id = url.searchParams.get("id");
    if (/^[1-9]\d{12}$/.test(id)) return Number(id);
  }
  return NaN;
}
function intervalCell(row) {
  const post = timestampMs(row[1]);
  // Older history rows only have the nine exported fields.
  const saved = timestampMs(row[9]);
  const source = saved > 0 && Number.isFinite(new Date(saved).getTime()) ? saved : linkTimestamp(row[4]);
  if (!Number.isFinite(post) || !Number.isFinite(source)) {
    return '<span class="subtle" title="Publication time unavailable" aria-label="Publication time unavailable">—</span>';
  }
  const elapsed = Math.abs(post - source);
  const minutes = Math.floor(elapsed / 60000);
  const seconds = (elapsed % 60000) / 1000;
  const interval = minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
  return `<span title="Source published ${esc(postTimestamp(source))}">${interval}</span>`;
}
function tableCell(value, index) {
  if (value === null || value === undefined || value === "") return `<span class="subtle" aria-label="No value">—</span>`;
  if (index === 1) return esc(postTimestamp(value));
  if (index === 0) {
    const text = String(value);
    if (text.length <= 320) return `<div class="post-text">${esc(text)}</div>`;
    return `<div class="post-text">${esc(text.slice(0, 320))}<details><summary>Read more</summary>${esc(text.slice(320))}</details></div>`;
  }
  if (index === 3 || index === 4) {
    const url = external(value);
    if (url) return `<a class="text-link result-link" target="_blank" rel="noopener noreferrer" href="${esc(url.href)}" title="${esc(url.href)}">${esc(value)}</a>`;
  }
  return esc(value);
}
function toggleMessagesView(button) {
  const openDialog = byId("messages-dialog");
  if (openDialog) { openDialog.close(); return; }

  const area = byId("messages-area");
  const scrollY = window.scrollY;
  const dialog = document.createElement("dialog");
  dialog.id = "messages-dialog";
  dialog.dataset.job = state.route.id;
  dialog.setAttribute("aria-labelledby", "messages-heading");
  area.before(dialog);
  dialog.append(area);
  button.setAttribute("aria-expanded", "true");
  button.title = "Restore messages table";
  button.setAttribute("aria-label", button.title);
  dialog.addEventListener("close", () => {
    dialog.replaceWith(area);
    button.setAttribute("aria-expanded", "false");
    button.title = "Expand messages table";
    button.setAttribute("aria-label", button.title);
    window.scrollTo(0, scrollY);
    button.focus({preventScroll: true});
  }, {once: true});
  dialog.showModal();
  button.focus({preventScroll: true});
}
async function loadRows(version, job) {
  const offset = state.route.offset, limit = 25;
  try {
    const result = await request(`/api/jobs/${query(job.id)}/rows?offset=${offset}&limit=${limit}`);
    if (version !== state.version) return;
    if (!result.rows.length && offset > 0) { location.hash = `job/${job.id}`; return; }
    byId("result-count").textContent = `${number(result.total)} messages`;
    if (!result.total) {
      byId("results").innerHTML = '<p class="empty-results">No messages matched this date range and the selected filters.</p>';
      return;
    }
    const columns = state.config.headers.map((label, i) => ({
      label: i === 1 ? `Post timestamp (${displayZone})` : label,
      render: row => tableCell(row[i], i),
    }));
    columns.splice(2, 0, {label: "Time interval", render: intervalCell});
    const headers = columns.map(column => `<th>${esc(column.label)}</th>`).join("");
    const renderRows = result.rows.map(row => `<tr>${columns.map(column => `<td>${column.render(row)}</td>`).join("")}</tr>`).join("");
    byId("results").innerHTML = `<div class="table-wrap results-scroll" role="region" aria-label="Job messages" tabindex="0"><table class="rows-table"><thead><tr>${headers}</tr></thead><tbody>${renderRows}</tbody></table></div>${pager(`#job/${query(job.id)}`, offset, limit, result.total)}`;
    byId("messages-toggle").hidden = false;
  } catch (error) { if (version === state.version) failure(byId("results"), error); }
}
function detailBody(job) {
  const progress = job.progress || {}, sources = Object.keys(job.filters);
  const showSelected = job.ready || (job.start_date && progress.sources);
  let scanned = 0, selected = 0;
  let sourceRows = "";
  for (const id of sources) {
    const p = progress.sources?.[id] || {}, source = src(id);
    scanned += Number(p.seen || 0); selected += Number(p.selected || 0);
    sourceRows += `<tr><td><strong>${esc(source?.name || id)}</strong><small>${job.filters[id].map(group => esc(label(source, group))).join(", ")}</small></td><td>${number(p.seen || 0)}</td><td>${showSelected ? number(p.selected || 0) : "—"}</td></tr>`;
  }
  const created = date(job.created, {year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"});
  const activities = {
    queued: "Waiting for the background worker.",
    export_queued: "The collection is saved and waiting to export.",
    exporting: "Exporting the collection to Google Sheets.",
    waiting_google: "The collection is saved and waiting for Google authorization.",
    completed: "Collection and Google Sheets export completed.",
    interrupted: "The local service stopped before this job finished.",
    failed: job.ready ? "The collection is saved. Google Sheets export failed." : "Collection failed.",
  };
  const activity = activities[job.status] || progress.activity || statusNames[job.status] || job.status;
  const retryable = job.ready && ["failed", "interrupted", "waiting_google"].includes(job.status);
  const retry = retryable && (hosted ? /^\d+$/.test(job.id) : state.google.connected) ? `<button type="button" class="secondary" data-action="export">Retry export</button>` : "";
  const rerun = !active.has(job.status) && sources.length ? `<button class="secondary" type="button" data-action="rerun">Run again</button>` : "";
  const sheet = job.sheet_id ? `<a target="_blank" rel="noopener noreferrer" class="button primary" href="https://docs.google.com/spreadsheets/d/${query(job.sheet_id)}/edit">Open Google Sheet</a>` : "";
  const google = !hosted && job.ready && !state.google.connected ? `<a class="button secondary" href="#google">Connect Google Sheets</a>` : "";
  const outputs = job.ready ? `<div class="raw-files"><h3>Raw source files</h3>${sources.map(id => {
    const text = `${esc(id)}.txt <span class="download-label">Download</span>`;
    return hosted ? `<button class="raw-button" type="button" data-raw="${esc(id)}">${text}</button>`
      : `<a href="/api/jobs/${query(job.id)}/raw/${query(id)}" download="${esc(id)}.txt">${text}</a>`;
  }).join("")}</div>` : "";
  const runLink = hosted && /^\d+$/.test(job.id) ? `<a class="text-link" href="https://github.com/${esc(state.config.repository)}/actions/runs/${query(job.id)}" target="_blank" rel="noopener noreferrer">Open workflow run</a>` : "";
  const description = job.ready ? "The collection is saved in this workspace." : "Downloads appear when collection finishes.";
  const banner = job.reason ? `<p class="${job.status === "waiting_google" ? "info-box" : "error-box"} banner" role="status">${esc(job.reason)}</p>` : "";
  return `<a class="text-link back" href="#history">Job history</a>` +
    title(`Job ${jobLabel(job.id)}`, `Created ${created} ${displayZone}`, `<div class="actions">${runLink}${stamp(job.status)}${rerun}</div>`) + banner +
    `<div class="layout"><section class="panel"><div class="panel-head"><h2>Collection progress</h2><span class="counter">${number(progress.retries || 0)} ${(progress.retries || 0) === 1 ? "retry" : "retries"}</span></div>
    <dl class="job-facts"><div>${job.start_date ? `<dt>Date range (${displayZone})</dt><dd class="range-value">${esc(rangeLabel(job))}</dd>` : `<dt>Requested</dt><dd>${job.target == null ? "—" : number(job.target)}</dd>`}</div><div><dt>Examined</dt><dd>${number(scanned)}</dd></div><div><dt>Selected</dt><dd>${showSelected ? number(job.result_count ?? selected) : "—"}</dd></div></dl>
    <p class="activity">${esc(activity)}</p><table class="channel-progress"><thead><tr><th>Source / filters</th><th>Examined</th><th>Selected</th></tr></thead><tbody>${sourceRows}</tbody></table></section>
    <aside class="panel output-card"><h2>Job output</h2><p class="caption">${esc(description)}</p><div class="actions">${sheet}${google}${retry}</div>${outputs}<div id="action-error"></div></aside></div>`;
}
async function detail(version) {
  const {id} = state.route;
  if (!id) { location.hash = "history"; return; }
  let rowsLoaded = false;
  // Paging changes the hash. Keep the open dialog mounted while its rows refresh.
  if (byId("messages-dialog")?.dataset?.job !== id) {
    main.innerHTML = `<div id="detail-view"><p class="loading">Opening job…</p></div><div id="messages-area" hidden>
      <div class="section-head"><h2 id="messages-heading">Messages</h2><div class="actions"><span class="counter" id="result-count"></span>
      <button id="messages-toggle" class="secondary" type="button" aria-expanded="false" aria-controls="results" aria-label="Expand messages table" title="Expand messages table" hidden>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path class="expand-icon" d="M14 4h6v6m0-6-7 7M10 20H4v-6m0 6 7-7"/><path class="restore-icon" d="M20 4l-7 7m0-6v6h6M4 20l7-7m0 6v-6H5"/>
        </svg>
      </button></div></div><p class="caption" id="preview-note" hidden>Subscriber-only BlockBeats posts show their public preview.</p><section class="panel" id="results"></section></div>`;
  }
  async function refresh() {
    try {
      const job = await request(`/api/jobs/${query(id)}`);
      if (version !== state.version) return;
      byId("detail-view").innerHTML = detailBody(job);
      if (job.ready && !rowsLoaded) {
        rowsLoaded = true;
        byId("messages-area").hidden = false;
        if (job.filters.blockbeats) byId("preview-note").hidden = false;
        await loadRows(version, job);
      }
      if (version === state.version && (active.has(job.status) || job.status === "waiting_google")) poll(version, refresh, active.has(job.status) && !hosted ? 2500 : 10000);
    } catch (error) {
      if (version === state.version) {
        const showInResults = !rowsLoaded && byId("messages-dialog")?.open;
        failure(byId(showInResults ? "results" : "detail-view"), error);
        poll(version, refresh, 7000);
      }
    }
  }
  await refresh();
}
function googleSteps() {
  const g = state.google;
  main.innerHTML = title("Google Sheets", "Connect your Google account to export each collection to a spreadsheet.") +
    `<div class="google-steps"><section class="panel google-step"><h2>Desktop app client</h2><p class="caption">Enable the Google Sheets and Google Drive APIs in your Google Cloud project, then download a Desktop app OAuth client from <a target="_blank" rel="noopener noreferrer" class="text-link" href="https://console.cloud.google.com/apis/credentials">Google Cloud credentials</a>.</p><div class="state">${g.configured ? "Client configured" : "Client JSON required"}</div><input id="client-file" class="file-input" type="file" accept=".json,application/json"><button type="button" class="secondary" data-action="upload">${g.configured ? "Replace client JSON" : "Choose client JSON"}</button></section>
    <section class="panel google-step"><h2>Account connection</h2><p class="caption">${g.connected ? "New jobs will export their results to your connected Google account." : "Sign in with the account that should own your sheets. Completed collections waiting for Google will export after you connect."}</p><div class="state">${g.connected ? "Account connected" : "Account disconnected"}</div><button type="button" class="primary" data-action="connect" ${g.configured ? "" : "disabled"}>${g.connected ? "Reconnect account" : "Connect Google"}</button></section></div><div id="google-error"></div>`;
}
function githubAccessPage() {
  main.innerHTML = title("Account", "Signed in with GitHub for " + state.config.repository + ".") +
    `<section class="panel access-panel"><button class="secondary" type="button" data-action="github-disconnect">Sign out</button></section>`;
}
async function googlePage(version) {
  if (hosted) { githubAccessPage(); return; }
  try {
    const data = await request("/api/google");
    if (version !== state.version) return;
    sheetStatus(data); googleSteps();
  } catch (error) { if (version === state.version) failure(main, error); }
}
async function followPanelMove() {
  if (!["localhost", "127.0.0.1"].includes(location.hostname)) return false;
  const move = await request("/static/panel-move.json").catch(() => null);
  const url = new URL(location.href);
  const validPort = value => Number.isInteger(value) && value >= 1 && value <= 65535;
  if (!move || move.enabled === false || !validPort(move.from_port) || !validPort(move.to_port) ||
      move.from_port !== Number(url.port) || move.from_port === move.to_port) return false;
  url.port = String(move.to_port);
  location.replace(url.href);
  return true;
}

async function navigate() {
  const version = ++state.version;
  clearTimeout(state.timer);
  closeSignalCharts();
  signalCharts.measurementsById.clear();
  hosted?.cancelCandles();
  state.route = route();
  try {
    if (!state.config) {
      const [config, odaily] = hosted ? [await hosted.initialize(), null]
        : await Promise.all([request("/api/config"), request("/static/odaily-filters.json")]);
      if (version !== state.version) return;
      if (config.date_range !== true && await followPanelMove()) return;
      if (version !== state.version) return;
      if (odaily) Object.assign(config.sources.find(source => source.id === "odaily"), odaily);
      state.config = config; sheetStatus(config.google);
      for (const source of config.sources) {
        state.enabled.add(source.id); state.groups[source.id] = [...source.defaults];
      }
    }
    const section = state.route.section;
    headerNav(section);
    document.body.classList.toggle("show-candles", Boolean(hosted && section === "candles"));
    if (section === "history") historyPage(version);
    else if (section === "signals") await signalsPage(version);
    else if (section === "google") await googlePage(version);
    else if (hosted && section === "candles") {
      const chart = new URLSearchParams();
      for (const key of ["coin", "at", "interval"]) {
        if (state.route.params.has(key)) chart.set(key, state.route.params.get(key));
      }
      const src = chart.size ? `./candles/?${chart}` : "./candles/";
      main.innerHTML = `<iframe class="candle-viewer" title="Candle viewer" src="${esc(src)}"></iframe>`;
    }
    else if (section === "job") await detail(version);
    else newJob(version);
    if (version !== state.version) return;
    const names = {new: "New job", history: "Job history", job: "Job detail", signals: "Listing Signals", candles: "Candle viewer", google: hosted ? "Account" : "Google Sheets"};
    document.title = `${names[section] || "New job"} · Wirelog`;
  } catch (error) {
    if (version === state.version) { failure(main, error); poll(version, navigate, 5000); }
  }
}
function choose(input) {
  const id = input.dataset.choice, value = input.value;
  const selected = new Set(state.groups[id]);
  if (input.checked) {
    if (value === "all") selected.clear(); else selected.delete("all");
    selected.add(value);
  } else {
    selected.delete(value);
    if (!selected.size) {
      selected.add(value);
      announce("Keep one publisher filter selected, or deselect the source.");
    }
  }
  state.groups[id] = src(id).filters.map(f => f.id).filter(k => selected.has(k));
  syncSources();
  document.querySelector(`[data-choice="${CSS.escape(id)}"][value="${CSS.escape(value)}"]`)?.focus();
}
async function upload(file) {
  if (!file) return;
  const version = state.version;
  try {
    let config;
    try { config = JSON.parse(await file.text()); } catch { throw new Error("Choose a valid Desktop app client JSON file."); }
    if (!config || typeof config !== "object" || !config.installed) throw new Error("Choose a Google Desktop app OAuth client JSON file.");
    const google = await request("/api/google/client", {config});
    sheetStatus(google);
    if (version === state.version) googleSteps();
    announce("Google client configured.");
  } catch (error) {
    if (version === state.version) {
      failure(byId("google-error"), error);
      if (byId("client-file")) byId("client-file").value = "";
    }
  }
}
document.addEventListener("change", event => {
  const input = event.target;
  if (input.name === "mode") {
    state.mode = input.value;
    byId("collection-fields").innerHTML = collectionFields();
    byId("job-error").textContent = "";
  } else if (input.dataset.source) {
    if (input.checked) state.enabled.add(input.dataset.source);
    else { state.enabled.delete(input.dataset.source); if (state.open === input.dataset.source) state.open = ""; }
    syncSources();
    document.querySelector(`[data-source="${CSS.escape(input.dataset.source)}"]`)?.focus();
  } else if (Object.hasOwn(signalFilterFields, input.id)) {
    signals[signalFilterFields[input.id]] = input.type === "checkbox" ? input.checked : input.value;
    if (input.id === "signal-exchange") syncSignalMarket();
    signals.error = "";
    cacheSignals();
    updateSignalResults();
    if (input.id === "signal-ticker-limit" && needsTickerLookup()) return loadSignals();
  } else if (input.id === "signal-profit-method") {
    signals.profitMethod = input.value === "median" ? "median" : "average";
    cacheSignals();
    if (!resumeSignalPrices()) showTargetAndStopCharts();
  } else if (input.id === "signal-tp-source") {
    signals.tpSource = input.value === "close" ? "close" : "shadows";
    cacheSignals();
    if (!resumeSignalPrices()) portfolios.forEach(showTakeProfitChart);
  } else if (["signal-trailing-interval", "signal-trailing-basis", "signal-trailing-source"].includes(input.id)) {
    if (input.id === "signal-trailing-interval") signals.trailingSeconds = input.value === "1" ? 1 : 60;
    else if (input.id === "signal-trailing-source") signals.trailingSource = input.value === "close" ? "close" : "shadows";
    else signals.trailingBasis = input.value === "profit" ? "profit" : "price";
    cacheSignals();
    if (!resumeSignalPrices()) portfolios.forEach(showTrailingChart);
  } else if (input.id === "signal-delay" || input.id === "signal-duration") {
    if (input.reportValidity()) cacheSignals();
  } else if (input.dataset.choice) choose(input);
  else if (input.id === "client-file") upload(input.files[0]);
});
document.addEventListener("input", event => {
  const input = event.target;
  if (input.id === "target") state.target = input.value;
  if (input.id === "signal-count") signals.count = input.value;
  if (input.id === "signal-delay" || input.id === "signal-duration") {
    const field = input.id === "signal-delay" ? "delayMs" : "durationMinutes";
    signals[field] = input.validity.valid ? input.valueAsNumber : null;
    updateLbankHistoryHint();
    if (signals.visibleRows.length && !resumeSignalPrices()) updateSignalSummaries();
  }
  if (input.id === "start-date") {
    state.start_date = input.value;
    byId("end-date").min = input.value;
  }
  if (input.id === "end-date") state.end_date = input.value;
});
document.addEventListener("submit", async event => {
  if (event.target.id === "signals-form") {
    event.preventDefault();
    await loadSignals(event.submitter?.id?.startsWith("signal-lbank-"));
    return;
  }
  if (event.target.id !== "job-form") return;
  event.preventDefault();
  if (state.busy || !state.enabled.size) return;
  let selection;
  if (state.mode === "range") {
    const start = byId("start-date").value, end = byId("end-date").value;
    if (!start || !end || start > end || end > today()) {
      failure(byId("job-error"), new Error("Choose a start date and an end date between the start date and today."));
      return;
    }
    selection = {start_date: start, end_date: end};
  } else {
    const target = Number(byId("target").value);
    if (!Number.isSafeInteger(target) || target < 1) { failure(byId("job-error"), new Error("Enter a positive whole number.")); return; }
    selection = {target};
  }
  const filters = Object.fromEntries(state.config.sources.filter(s => state.enabled.has(s.id)).map(s => [s.id, [...state.groups[s.id]]]));
  const version = state.version;
  state.busy = true; byId("start-job").disabled = true;
  try {
    const result = await request("/api/jobs", {...selection, filters});
    if (version === state.version) location.hash = `job/${result.id}`;
    else announce("Job started. Open Job history to follow it.");
  } catch (error) { if (version === state.version) failure(byId("job-error"), error); }
  finally { state.busy = false; if (byId("start-job")) byId("start-job").disabled = !state.enabled.size; }
});
document.addEventListener("keydown", event => {
  if ((event.key === "Enter" || event.key === " ") && event.target.matches("span.signal-copy")) {
    event.preventDefault();
    if (!event.repeat) event.target.click();
  }
});
document.addEventListener("click", async event => {
  const copy = event.target.closest(".signal-copy");
  if (copy) {
    const messageButton = copy.hasAttribute("data-copy-message");
    if (!messageButton && event.detail > 0 && window.getSelection()?.isCollapsed === false) return;
    try {
      const source = messageButton ? copy.closest("td").querySelector(".signal-message") : copy;
      await navigator.clipboard.writeText(source.textContent);
      announce("Copied.");
    } catch {
      announce("Copy failed. Select the text and copy it manually.");
    }
    return;
  }
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.retryDownloads !== undefined) {
    if (state.route.section === "signals") retryChartDownloads(button.dataset.retryDownloads === "primary");
    return;
  }
  if (button.id === "messages-toggle") { toggleMessagesView(button); return; }
  if (button.dataset.signalChart !== undefined) {
    if (state.route.section === "signals") await toggleSignalChart(button);
    return;
  }
  if (hosted && button.dataset.raw) {
    button.disabled = true;
    try { await hosted.download(state.route.id, button.dataset.raw); }
    catch (error) { failure(byId("action-error"), error); }
    finally { button.disabled = false; }
    return;
  }
  if (hosted && button.dataset.action === "github-disconnect") {
    hosted.disconnect(); return;
  }
  if (button.dataset.expand) {
    const id = button.dataset.expand;
    state.open = state.open === id ? "" : id;
    syncSources(); byId(`toggle-${id}`)?.focus(); return;
  }
  if (button.dataset.tabs) {
    const source = src("blockbeats");
    state.groups.blockbeats = button.dataset.tabs === "all" ? source.filters.map(f => f.id) : ["crypto"];
    syncSources();
    document.querySelector(".filter-shortcuts button:not(:disabled)")?.focus();
    return;
  }
  const action = button.dataset.action;
  if (!action) return;
  if (action === "upload") { byId("client-file").click(); return; }
  button.disabled = true;
  const version = state.version;
  try {
    if (action === "connect") {
      const result = await request("/api/google/connect", {});
      const url = external(result.url);
      if (!url || url.protocol !== "https:" || url.hostname !== "accounts.google.com") throw new Error("The service returned an invalid Google sign-in URL.");
      if (version === state.version) location.assign(url.href);
    } else if (action === "rerun" || action === "export") {
      const result = await request(`/api/jobs/${query(state.route.id)}/${action}`, {});
      if (version !== state.version) return;
      if (action === "rerun") location.hash = `job/${result.id}`;
      else { announce("Google export queued."); await navigate(); }
    }
  } catch (error) { if (version === state.version) failure(byId("google-error") || byId("action-error"), error); }
  finally { button.disabled = false; }
});
window.addEventListener("hashchange", () => { window.scrollTo(0, 0); navigate(); });
navigate();
