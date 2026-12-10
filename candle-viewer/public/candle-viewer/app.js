import { createChart, CandlestickSeries, HistogramSeries, LineSeries, createSeriesMarkers, createTextWatermark, CrosshairMode, LineStyle } from "./vendor/lightweight-charts.js";
import { createProfileTool } from "./profile-overlay.js";

const $ = id => document.getElementById(id);
if (document.location?.pathname === "/") {
  $("wirelog-home").href = "https://dhosseiny.github.io/wirelog/";
}
const zone = "+03:30";
const intervals = {
  "1s": { seconds: 1, label: "1-second" },
  "10s": { seconds: 10, label: "10-second" },
  "1m": { seconds: 60, label: "1-minute" },
  "5m": { seconds: 300, label: "5-minute" },
  "15m": { seconds: 900, label: "15-minute" },
  "1h": { seconds: 3600, label: "1-hour" },
};
function timeFormats(showSeconds) {
  const clock = { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  if (showSeconds) clock.second = "2-digit";
  return {
    short: new Intl.DateTimeFormat("en-GB", clock),
    full: new Intl.DateTimeFormat("en-GB", { ...clock, year: "numeric", month: "short", day: "2-digit" }),
  };
}
const minuteFormats = timeFormats(false);
const secondFormats = timeFormats(true);
const changeFormat = new Intl.NumberFormat("en-US", { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "exceptZero" });

let chart;
let series;
let volumeSeries;
let volumeWatermark;
let markers;
let profileTool;
let result;
let byTime = new Map();
let referenceByTime = new Map();
let formats = minuteFormats;
let activeQuote;
let mfiByTime = new Map();
let mfiWatermark;
const mfiLines = [];

function mfiText(time) {
  return mfiByTime.get(time)?.toFixed(2) ?? "—";
}

function showMessage(text, error = false) {
  $("message").textContent = text;
  $("message").classList.toggle("error", error);
  $("message").hidden = !text;
}

function candleChange(bar) {
  if (!bar) return { text: "—", className: "" };
  const change = Number(bar.close) / Number(bar.open) - 1;
  return { text: changeFormat.format(change), className: change > 0 ? "change-up" : change < 0 ? "change-down" : "" };
}

function volumeText(bar) {
  if (bar?.volume == null) return "—";
  return bar.volumeSource ? `${bar.volume} · ${bar.volumeSource}` : bar.volume;
}

function candleColor(bar) {
  const up = Number(bar.close) >= Number(bar.open);
  if (referenceByTime.has(bar.time)) return up ? "#69bff3" : "#bc9dea";
  return up ? "#48bb9a" : "#ee7982";
}

function createQuote(time) {
  const bar = byTime.get(time);
  const source = bar && referenceByTime.size ? ` · ${candleSource(time)}` : "";
  const row = document.createElement("div");
  row.className = "quote-row";
  row.inert = true;
  const stamp = document.createElement("span");
  stamp.textContent = `${formats.full.format(time * 1000)}${time === result.targetTime ? " · SELECTED" : ""}${source}${bar?.partial ? " · Partial" : ""}`;
  const container = document.createElement("div");
  container.className = "hover-values";
  row.append(stamp, container);
  if (!bar) { container.textContent = "No candle at this time"; return row; }
  const change = candleChange(bar);
  for (const [label, text] of [["O", bar.open], ["H", bar.high], ["L", bar.low], ["C", bar.close], ["Change", change.text], ["V", volumeText(bar)], ["MFI", mfiText(time)]]) {
    const span = document.createElement("span");
    span.textContent = label;
    const value = document.createElement("b");
    value.textContent = text;
    if (label === "Change") {
      value.className = change.className;
      span.title = "Open-to-close percentage change";
    }
    if (label === "V" && bar.volumeSource) value.className = "sourced-volume";
    span.append(value);
    container.append(span);
  }
  return row;
}

function updateQuote(time) {
  const index = (time - result.from) / intervals[result.interval].seconds;
  const next = $("quote-bar").children[index];
  if (!next || next === activeQuote) return;
  if (activeQuote) activeQuote.inert = true;
  next.inert = false;
  activeQuote = next;
}

function referenceLabel(reference) {
  return reference.provider === "Binance" ? reference.venue : `${reference.venue} via CryptoListing.ws`;
}

function candleSource(time) {
  const reference = referenceByTime.get(time);
  return reference ? referenceLabel(reference) : `LBank ${result.market}`;
}

function referenceKey(reference, used) {
  const link = document.createElement("a");
  link.textContent = reference.provider === "Binance" ? `${reference.venue} · ${reference.symbol}`
    : `${reference.venue} ${reference.symbol} · ${used ? "Reference via" : "Archive on"} CryptoListing.ws`;
  link.classList.toggle("reference-swatch", used);
  link.title = used ? "Blue for rising candles, purple for falling. Open the source chart." : "Open the source chart";
  const allowedUrl = reference.provider === "Binance" ? /^https:\/\/(?:www\.)?binance\.com\//i : /^https:\/\/(?:www\.)?cryptolisting\.ws\//i;
  if (allowedUrl.test(reference.url)) {
    link.href = reference.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  return link;
}

function addMfiLine() {
  const line = chart.addSeries(LineSeries, {
    color: "#d9ef78", lineWidth: 2, priceLineVisible: false, lastValueVisible: false,
    pointMarkersVisible: true, pointMarkersRadius: 2,
    autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }),
  }, 2);
  mfiLines.push(line);
  return line;
}

function renderMfi(times) {
  // Lightweight Charts connects whitespace points, so each contiguous run needs its own line.
  const runs = [];
  let run;
  for (const time of times) {
    const value = mfiByTime.get(time);
    if (value == null) {
      run = undefined;
      continue;
    }
    if (!run) {
      run = [];
      runs.push(run);
    }
    run.push({ time, value });
  }
  // Keep the first series for the 20/80 guides even when every reading is unavailable.
  const activeCount = Math.max(1, runs.length);
  while (mfiLines.length > activeCount) chart.removeSeries(mfiLines.pop());
  for (let i = 0; i < activeCount; i++) {
    const line = mfiLines[i] ?? addMfiLine();
    line.setData(runs[i] ?? []);
  }
  const label = `Money Flow Index (${result.mfi?.period ?? 14})`;
  mfiWatermark.applyOptions({ lines: [{
    text: runs.length ? label : `${label} · No reading in this window`, color: "#b9c1cd", fontSize: 11,
  }] });
}

function ensureChart() {
  if (chart) return;
  chart = createChart($("chart"), {
    autoSize: true,
    layout: { background: { type: "solid", color: "#14171c" }, textColor: "#929ba9", fontSize: 10, attributionLogo: true },
    grid: { vertLines: { color: "#ffffff04" }, horzLines: { color: "#ffffff07" } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.14, bottom: 0.12 } },
    timeScale: { borderVisible: false, timeVisible: true, minBarSpacing: 5, tickMarkFormatter: time => formats.short.format(Number(time) * 1000) },
    localization: { timeFormatter: time => formats.full.format(Number(time) * 1000) },
    crosshair: { mode: CrosshairMode.Normal, vertLine: { color: "#79828e", style: LineStyle.Dashed, labelBackgroundColor: "#353e4c" }, horzLine: { color: "#79828e", style: LineStyle.Dashed, labelBackgroundColor: "#353e4c" } },
  });
  series = chart.addSeries(CandlestickSeries, { upColor: "#48bb9a", downColor: "#ee7982", wickUpColor: "#48bb9a", wickDownColor: "#ee7982", borderVisible: false, lastValueVisible: true, priceLineVisible: false });
  markers = createSeriesMarkers(series, []);
  profileTool = createProfileTool(chart, series, document, LineStyle.Dashed);
  volumeSeries = chart.addSeries(HistogramSeries, {
    priceFormat: { type: "volume" }, priceLineVisible: false, lastValueVisible: false,
  }, 1);
  volumeWatermark = createTextWatermark(chart.panes()[1], { horzAlign: "left", vertAlign: "top" });
  const mfi = addMfiLine();
  for (const price of [20, 80]) {
    mfi.createPriceLine({ price, color: "#667251", lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true });
  }
  chart.panes()[0].setStretchFactor(3);
  mfiWatermark = createTextWatermark(chart.panes()[2], { horzAlign: "left", vertAlign: "top" });
  chart.subscribeCrosshairMove(event => { if (result) updateQuote(typeof event.time === "number" ? event.time : result.targetTime); });
  let previousWidth = 0;
  new ResizeObserver(entries => {
    const width = entries[0]?.contentRect.width ?? 0;
    if (width > 0 && width !== previousWidth) {
      previousWidth = width;
      requestAnimationFrame(() => { chart.timeScale().fitContent(); });
    }
  }).observe($("chart"));
}

function decimals(text) {
  const [mantissa, exponent = "0"] = text.toLowerCase().split("e");
  return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent));
}

function render(data) {
  result = data;
  const { seconds: intervalSeconds, label: intervalLabel } = intervals[data.interval];
  const subMinute = intervalSeconds < 60;
  formats = subMinute ? secondFormats : minuteFormats;
  byTime = new Map(data.candles.map(bar => [bar.time, bar]));
  mfiByTime = new Map((data.mfi?.points ?? []).map(point => [point.time, point.value]));
  referenceByTime = new Map();
  const references = [...(data.references ?? [])];
  if (data.reference && !references.some(reference => reference.provider === "CryptoListing.ws")) {
    references.unshift({ ...data.reference, provider: "CryptoListing.ws" });
  }
  for (const reference of references) {
    for (const bar of reference.candles) {
      if (bar.time < data.from || bar.time > data.to || (bar.time - data.from) % intervalSeconds || byTime.has(bar.time)) continue;
      byTime.set(bar.time, bar);
      referenceByTime.set(bar.time, reference);
    }
  }
  const usedReferences = new Set(referenceByTime.values());
  const windowSize = (data.to - data.from) / intervalSeconds + 1;
  const times = Array.from({ length: windowSize }, (_, index) => data.from + index * intervalSeconds);
  const missing = times.filter(time => !byTime.has(time)).length;
  const selectedTime = formats.full.format(data.targetTime * 1000);
  const displaySymbol = data.symbol.toUpperCase().replace(/[_-]?USDT$/, "/USDT");
  $("chart-title").textContent = displaySymbol;
  const referenceOnly = referenceByTime.size > 0 && !data.candles.length;
  const sources = Array.from(usedReferences, referenceLabel);
  if (data.candles.length) sources.unshift(`LBank ${data.market}`);
  $("market-badge").textContent = referenceOnly ? (sources.length === 1 ? sources[0] : "Multiple venues")
    : data.market ? `LBank ${data.market}` : "";
  $("market-badge").classList.toggle("spot", !referenceOnly && data.market === "spot");
  $("market-badge").hidden = !data.market && !referenceOnly;
  $("chart-description").textContent = data.multiplier > 1
    ? `1 contract unit = ${data.multiplier.toLocaleString("en-US")} ${data.coin} · Prices in USDT per contract unit`
    : `Selected candle starts ${selectedTime} · UTC+03:30`;
  $("timeframe-badge").textContent = data.interval;
  $("timeframe-badge").hidden = false;
  $("source-legend").hidden = !references.length;
  $("source-heading").hidden = !referenceByTime.size;
  $("reference-volume-note").hidden = !referenceByTime.size;
  const lbankKey = $("lbank-key");
  lbankKey.hidden = !referenceByTime.size || !data.candles.length;
  lbankKey.textContent = `LBank ${data.market}`;
  $("source-legend").replaceChildren(lbankKey, ...references.map(reference => referenceKey(reference, usedReferences.has(reference))));
  $("reference-volume-note").textContent = data.multiplier > 1
    ? ` Reference prices and volume use bundles of ${data.multiplier.toLocaleString("en-US")} ${data.coin}.`
    : " Reference volume is in units of the base asset.";
  $("candle-count").textContent = `${byTime.size} / ${times.length} candles`;
  $("window-range").textContent = `${formats.full.format(data.from * 1000)} — ${formats.full.format(data.to * 1000)}`;
  $("quote-bar").hidden = !byTime.size;
  activeQuote = undefined;
  $("quote-bar").replaceChildren(...(byTime.size ? times.map(createQuote) : []));
  $("chart").hidden = !byTime.size;
  $("empty-state").hidden = !!byTime.size;
  $("chart").setAttribute("aria-label", `${displaySymbol} ${sources.join(", ")}, ${intervalLabel} candles, Volume and Money Flow Index. Selected candle starts ${selectedTime}, UTC+03:30.`);

  let extendedWicks = false;
  if (byTime.size) {
    ensureChart();
    chart.timeScale().applyOptions({ secondsVisible: subMinute });
    const digits = Math.max(...Array.from(byTime.values()).flatMap(bar => [bar.open, bar.high, bar.low, bar.close].map(decimals)));
    const priceFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: Math.min(20, digits), minimumFractionDigits: Math.min(2, digits) });
    series.applyOptions({ priceFormat: { type: "custom", minMove: 10 ** -Math.min(100, digits), formatter: price => digits > 20 ? price.toExponential(6) : priceFormat.format(price) } });
    series.setData(times.map(time => {
      const bar = byTime.get(time);
      if (!bar) return { time };
      const open = Number(bar.open);
      const high = Number(bar.high);
      const low = Number(bar.low);
      extendedWicks ||= open > high || open < low;
      const close = Number(bar.close);
      const point = { time, open, high: Math.max(high, open), low: Math.min(low, open), close };
      if (referenceByTime.has(time)) {
        point.color = point.wickColor = candleColor(bar);
      }
      return point;
    }));
    const volumes = times.map(time => {
      const bar = byTime.get(time);
      if (bar?.volume == null) return { time };
      return { time, value: Number(bar.volume), color: candleColor(bar) };
    });
    volumeSeries.setData(volumes);
    volumeWatermark.applyOptions({ lines: [{
      text: volumes.some(point => point.value != null) ? "Volume" : "Volume · No data in this window", color: "#b9c1cd", fontSize: 11,
    }] });
    const selectedLabel = referenceByTime.has(data.targetTime) ? `Selected · ${candleSource(data.targetTime)}` : "Selected";
    markers.setMarkers(byTime.has(data.targetTime) ? [{ time: data.targetTime, position: "aboveBar", shape: "arrowDown", color: "#e7cd84", text: selectedLabel, size: 1 }] : []);
    renderMfi(times);
    chart.timeScale().fitContent();
    updateQuote(data.targetTime);
  } else {
    if (series) { series.setData([]); volumeSeries.setData([]); markers.setMarkers([]); renderMfi([]); }
    $("empty-title").textContent = "No candles for this window.";
    $("empty-description").textContent = subMinute
      ? "No trades are available for a candle in this window."
      : "No candle history is available for this window. Try another coin or date.";
  }

  profileTool?.reset(times, byTime, time => formats.full.format(time * 1000));

  const notices = [];
  if (data.lbankUnavailable) notices.push("LBank data could not be loaded for this window.");
  if (subMinute && data.candles.length) {
    notices.push(data.market === "spot" ? `LBank ${intervalLabel} candles use spot trade timestamps.`
      : `LBank ${intervalLabel} candles use the most recent 50 futures trades.`);
  }
  if (referenceByTime.size) {
    notices.push(`${referenceByTime.size} of ${times.length} candles use reference prices from ${Array.from(usedReferences, referenceLabel).join(" and ")}.`);
    if (data.multiplier > 1) notices.push(`Reference values are shown per bundle of ${data.multiplier.toLocaleString("en-US")} ${data.coin}.`);
  } else if (references.some(reference => reference.provider === "CryptoListing.ws")) notices.push("The CryptoListing.ws archive has no additional candles for this window.");
  if (data.fallbackReason === "no-futures-candle" && data.candles.length) notices.push("Showing spot because futures history is unavailable for the selected candle.");
  if (data.fallbackReason === "no-spot-candle" && !data.lbankUnavailable) notices.push("LBank spot has no candle for the selected interval.");
  if (extendedWicks) notices.push("Some chart wicks were extended to include the opening price. The table keeps the source's reported values.");
  if (!byTime.has(data.targetTime)) notices.push(data.lbankUnavailable ? "No candle is available for the selected interval." : subMinute
    ? "The selected interval may have had no trades or may fall outside the available trade history."
    : "No candle is available for the selected time.");
  if (missing) notices.push(`${missing} of ${times.length} candles are missing.`);
  if (Array.from(byTime.values()).some(bar => bar.partial)) notices.push("Candles marked Partial have incomplete trade history. Their prices and volume reflect the available trades.");
  if (Array.from(byTime.values()).some(bar => !bar.complete)) notices.push("The latest candle is still forming and its values may change.");
  showMessage(notices.join(" "));
  renderTable(data, times, missing);
}

function renderTable(data, times, missing) {
  const rows = $("candle-rows");
  rows.replaceChildren();
  for (const time of times) {
    const bar = byTime.get(time);
    const selected = time === data.targetTime;
    const row = document.createElement("tr");
    row.classList.toggle("selected", selected);
    row.classList.toggle("gap", !bar);
    const change = candleChange(bar);
    const values = [formats.full.format(time * 1000), ...["open", "high", "low", "close"].map(key => bar?.[key] ?? "—"), change.text, volumeText(bar), mfiText(time)];
    if (referenceByTime.size) values.push(bar ? candleSource(time) : "—");
    const status = [];
    if (selected) status.push("Selected");
    if (bar?.partial) status.push("Partial");
    if (!bar) status.push("Missing");
    else if (!bar.complete) status.push("Forming");
    else if (!bar.partial) status.push("Closed");
    values.push(status.join(" · "));
    values.forEach((value, i) => {
      const cell = document.createElement("td");
      cell.textContent = value;
      if (i === 5) cell.className = change.className;
      if (i === 6 && bar?.volumeSource) cell.className = "sourced-volume";
      if (i === values.length - 1) cell.className = "row-status";
      row.append(cell);
    });
    rows.append(row);
  }
  $("data-summary").textContent = referenceByTime.size ? `${data.candles.length} LBank · ${referenceByTime.size} reference · ${missing} missing` : `${byTime.size} available · ${missing} missing`;
  $("data-section").hidden = false;
}

$("search-form").addEventListener("submit", async event => {
  event.preventDefault();
  const started = performance.now();
  $("loading-status").hidden = false;
  const hostedLookup = globalThis.wirelogCandleLookup;
  $("loading-label").textContent = hostedLookup ? "Requesting a GitHub Actions runner…" : "Loading candles…";
  $("loading-elapsed").textContent = "0.0 s";
  let slowNoticeShown = false;
  const loadingTimer = setInterval(() => {
    const seconds = (performance.now() - started) / 1000;
    $("loading-elapsed").textContent = `${seconds.toFixed(1)} s`;
    if (seconds >= 5 && !slowNoticeShown) {
      slowNoticeShown = true;
      $("loading-label").textContent = hostedLookup ? "Waiting for GitHub Actions to return the chart…" : "Still waiting for candle data…";
    }
  }, 250);
  $("load-button").disabled = true;
  $("button-text").textContent = "Loading…";
  $("chart").setAttribute("aria-busy", "true");
  showMessage("");
  try {
    const query = new URLSearchParams({
      coin: $("coin").value,
      at: `${$("date").value}T${$("time").value}`,
      interval: $("interval").value,
      sourceMode: $("allow-multiple-sources").checked ? "multiple" : "single",
    });
    if (hostedLookup) {
      render(await hostedLookup(query));
    } else {
      const response = await fetch(`./api/candles?${query}`, { signal: AbortSignal.timeout(90_000) });
      if (response.status === 401) { window.location.assign("./login" + document.location.search); return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to load candles.");
      render(data);
    }
  } catch (error) {
    showMessage(`${error.name === "TimeoutError" ? "The request timed out. Try again." : error.message || "Could not load candles."}${result ? " The previous result is still displayed." : ""}`, true);
  } finally {
    clearInterval(loadingTimer);
    $("loading-status").hidden = true;
    $("load-button").disabled = false;
    $("button-text").textContent = "Load chart";
    $("chart").setAttribute("aria-busy", "false");
  }
});
$("load-button").disabled = false;

const linked = new URLSearchParams(document.location?.search);
if (linked.has("coin") || linked.has("at") || linked.has("interval")) {
  const coin = (linked.get("coin") || "").normalize("NFC");
  const at = linked.get("at") || "";
  const interval = linked.get("interval");
  const wallTime = new Date(at + "Z");
  if (/^[\p{L}\p{N}][\p{L}\p{M}\p{N}]{0,39}$/u.test(coin) &&
      [...coin.toUpperCase().normalize("NFC")].length <= 40 && Object.hasOwn(intervals, interval) &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(at) && Number.isFinite(wallTime.getTime()) &&
      wallTime.toISOString().slice(0, 19) === at && at >= "1970-01-01") {
    $("coin").value = coin;
    $("date").value = at.slice(0, 10);
    $("time").value = at.slice(11);
    $("interval").value = interval;
    $("wirelog-home").hash = "signals";
    $("wirelog-home").setAttribute("aria-label", "Back to listing signals");
    $("search-form").requestSubmit();
  } else {
    showMessage("This chart link has an invalid ticker, time, or candle interval.", true);
  }
}
