"use strict";

function signalChartSlug(row) {
  if (row?.chart_key || !["Listing", "Delisting"].includes(row?.action) || typeof row.ticker !== "string" ||
      !/^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*$/u.test(row.ticker)) return null;

  let market;
  if (row.market === "Spot" && ["Upbit", "Bithumb", "Binance"].includes(row.exchange)) market = "spot";
  else if (row.exchange === "Binance" && row.market === "Futures") market = "futures";
  else if (row.exchange === "Robinhood" && row.market === null && row.action === "Listing") market = "wallet";
  else return null;

  const timestamp = row.channel === "coin_listing" && row.chart_day ? row.chart_day + "T00:00:00Z" : row.timestamp;
  if (typeof timestamp !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)) return null;
  const day = timestamp.slice(0, 10);
  const utc = new Date(timestamp).toJSON();
  if (!utc || new Date(day).toJSON()?.slice(0, 10) !== day) return null;

  // CryptoListing hex-encodes the UTF-8 bytes of the lowercased ticker in Unicode slugs.
  const ticker = row.ticker.toLowerCase();
  const tickerSlug = /^[a-z0-9]+$/.test(ticker) ? ticker :
    "u-" + Array.from(new TextEncoder().encode(ticker), byte => byte.toString(16).padStart(2, "0")).join("");
  return `${row.exchange.toLowerCase()}-${market}-${row.action.toLowerCase()}-${tickerSlug}-${utc.slice(0, 10)}`;
}

const profitPercent = new Intl.NumberFormat("en", {style: "percent", signDisplay: "exceptZero",
  minimumFractionDigits: 2, maximumFractionDigits: 2});

function renderSignalProfitChart(container, points, delayMs, rows = []) {
  const enteredTrades = points[0].tradeCount;
  const origin = rows.some(row => row.channel === "coin_listing") ? "signal start" : "detection";
  const showHours = points.length - 1 >= 3600;
  const secondsFormat = new Intl.NumberFormat("en", {minimumIntegerDigits: 2, maximumFractionDigits: 9});
  function duration(seconds) {
    const minutes = Math.floor(seconds / 60);
    const prefix = showHours ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}` : minutes;
    return `${prefix}:${secondsFormat.format(seconds % 60)}`;
  }
  renderProfitPlot(container, points, {
    axisTitle: showHours ? "Time after entry (hr:min:sec)" : "Time after entry (min:sec)",
    sliderLabel: "Exit time after entry in seconds", initialIndex: 0, formatTick: duration,
    describe: (second, value, count) => `Profit ${value} · Trades ${count}/${enteredTrades} · ${duration(second)} after entry · at least ${duration(second + delayMs / 1000)} since ${origin}`,
  });
}

function renderSignalTakeProfitChart(container, points, method) {
  renderProfitPlot(container, points, {
    method, axisTitle: "Take-profit target (%)", sliderLabel: "Take-profit target in percent", formatTick: target => `${target}%`,
    describe: (target, value, count, label) => `TP ${target}% · ${label} ${value} · Coins ${count}`,
  });
}

function renderSignalTrailingProfitChart(container, points, displayedCount, method = "average", basis = "price") {
  const basisLabel = basis === "profit" ? "peak profit" : "best price";
  renderProfitPlot(container, points, {
    method, axisTitle: `Trailing stop (% of ${basisLabel})`, sliderLabel: `Trailing stop as a percentage of ${basisLabel}`,
    tickIntervals: 5, formatTick: stop => `${stop}%`,
    describe: (stop, value, count, label) => `Trailing stop ${stop}% of ${basisLabel} · ${label} ${value} · Priced trades ${count}/${displayedCount}`,
  });
}

function profitPlotPath(profits, y, bucketSize) {
  const line = [];
  for (let start = 0; start < profits.length;) {
    if (!Number.isFinite(profits[start])) { start++; continue; }
    // Keep the endpoints and both extremes in time order. End the bucket at a gap.
    let min = start, max = start, end = start + 1;
    const limit = Math.min(start + bucketSize, profits.length);
    for (; end < limit && Number.isFinite(profits[end]); end++) {
      if (profits[end] < profits[min]) min = end;
      if (profits[end] > profits[max]) max = end;
    }
    for (const index of new Set([start, Math.min(min, max), Math.max(min, max), end - 1])) {
      const point = `${index} ${y(profits[index]).toFixed(3)}`;
      // The zero-length segment makes a single priced second between gaps visible.
      line.push(Number.isFinite(profits[index - 1]) ? `L${point}` : `M${point}h0`);
    }
    start = end;
  }
  return line.join("");
}

function renderProfitPlot(container, points, {axisTitle, sliderLabel, method, initialIndex, tickIntervals = 4, formatTick, describe}) {
  if (container.id?.startsWith("signal-lbank-")) sliderLabel = "LBank only · " + sliderLabel;
  const profitLabel = method === "median" ? "Median profit" : "Average profit";
  // Keep the inspected target or stop when switching profit methods or candle intervals.
  initialIndex ??= Number(container.querySelector(".profit-plot-area")?.getAttribute("aria-valuenow") ?? 0);
  const lastIndex = points.length - 1;
  const profits = points.map(point => point.tradeCount ? point.profit : null);
  let low = 0, high = 0;
  for (const profit of profits) {
    if (!Number.isFinite(profit)) continue;
    low = Math.min(low, profit);
    high = Math.max(high, profit);
  }
  if (low === high) { low = -0.01; high = 0.01; }
  const rawStep = Math.max((high - low) / 4, 0.0001);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 5, 10].find(n => n * magnitude >= rawStep) * magnitude;
  const bottom = Math.floor(low / step), top = Math.ceil(high / step);
  const y = profit => 100 * (top - profit / step) / (top - bottom);
  const ticks = Array.from({length: top - bottom + 1}, (_, i) => (top - i) * step);
  const tickPercent = new Intl.NumberFormat("en", {style: "percent", signDisplay: "exceptZero", maximumFractionDigits: 2});
  // Keep individual seconds pointer-selectable through 20 minutes, then fit the whole series.
  const maxColumns = 1201;
  const minWidth = points.length <= maxColumns ? points.length : 0;
  const line = profitPlotPath(profits, y, Math.ceil(points.length / maxColumns));
  const labels = ticks.map(tick => `<span>${tickPercent.format(tick)}</span>`).join("");
  const grid = ticks.map(tick => `<path class="profit-grid${tick === 0 ? " zero" : ""}" d="M0 ${y(tick)}H${lastIndex}"/>`).join("");
  const xLabels = Array.from({length: tickIntervals + 1}, (_, i) =>
    `<span style="left:${100 * i / tickIntervals}%">${formatTick(lastIndex * i / tickIntervals)}</span>`).join("");
  container.innerHTML = `<div class="profit-plot">
    <div class="profit-y-title">${profitLabel} (%)</div>
    <div class="profit-y-axis" aria-hidden="true">${labels}</div>
    <div class="profit-plot-scroll"><div class="profit-series" style="--profit-min-width:${minWidth}px">
      <div class="profit-plot-area" tabindex="0" role="slider" aria-label="${sliderLabel}"
        aria-valuemin="0" aria-valuemax="${lastIndex}">
        <svg viewBox="0 0 ${lastIndex} 100" preserveAspectRatio="none" aria-hidden="true">
          ${grid}<path class="profit-line" d="${line}"/>
        </svg><div class="profit-cursor"><i></i></div>
      </div>
      <div class="profit-x-axis" aria-hidden="true">${xLabels}</div>
    </div></div>
    <div class="profit-x-title">${axisTitle}</div>
    </div><p class="profit-plot-readout"></p>`;
  const plot = container.querySelector(".profit-plot-area");
  const cursor = container.querySelector(".profit-cursor");
  const marker = cursor.firstElementChild;
  const readout = container.querySelector(".profit-plot-readout");
  let selected;
  function select(index) {
    index = Math.max(0, Math.min(lastIndex, index));
    if (selected === index) return;
    selected = index;
    const profit = profits[index];
    cursor.style.left = `${100 * index / lastIndex}%`;
    marker.hidden = !Number.isFinite(profit);
    if (!marker.hidden) marker.style.top = `${y(profit)}%`;
    const value = marker.hidden ? "unavailable" : profitPercent.format(profit);
    const text = describe(index, value, points[index].tradeCount, profitLabel);
    readout.textContent = text;
    plot.setAttribute("aria-valuenow", index);
    plot.setAttribute("aria-valuetext", text);
  }
  function selectAtPointer(event) {
    const rect = plot.getBoundingClientRect();
    // Both endpoints must be selectable even when the box starts between pixels.
    const firstPixel = Math.ceil(rect.left), lastPixel = Math.ceil(rect.right) - 1;
    if (lastPixel > firstPixel) select(Math.round((event.clientX - firstPixel) / (lastPixel - firstPixel) * lastIndex));
  }
  plot.onpointerdown = plot.onpointermove = selectAtPointer;
  plot.onkeydown = event => {
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") select(selected - 1);
    else if (event.key === "ArrowRight" || event.key === "ArrowUp") select(selected + 1);
    else if (event.key === "Home") select(0);
    else if (event.key === "End") select(lastIndex);
    else return;
    event.preventDefault();
    const scroller = container.querySelector(".profit-plot-scroll");
    const {left, right} = scroller.getBoundingClientRect();
    const x = cursor.getBoundingClientRect().left;
    if (x < left + 5) scroller.scrollLeft += x - left - 5;
    if (x > right - 5) scroller.scrollLeft += x - right + 5;
  };
  select(initialIndex);
}

(() => {
  const templateUrl = new URL("signal-chart.html.txt", document.currentScript.src);
  const assets = "https://static.cryptolisting.ws";
  function chartId(row) {
    if (typeof row?.chart_key === "string" && /^[a-z0-9-]{1,120}$/.test(row.chart_key)) {
      return "viewer-" + row.chart_key;
    }
    return signalChartSlug(row);
  }

  async function savedChart(key, signal) {
    if (window.wirelogHosted) return window.wirelogHosted.signalChart(key, signal);
    const response = await fetch(new URL("/api/signal-charts/" + key + ".json", templateUrl), {
      signal, cache: "no-store",
    });
    if (!response.ok) throw Object.assign(new Error("Could not load the saved chart."), {status: response.status});
    return response.json();
  }
  const peakPeriods = {"10s": "10 s", "1m": "1 min", "1h": "1 h", "24h": "24 h"};
  const barSteps = [["d", 60], ["c", 30], ["b", 10], ["a", 1]];
  let templateRequest, current;

  function template() {
    // Load through the parent so the protected Pages build can read its own asset.
    return templateRequest ??= fetch(templateUrl, {signal: AbortSignal.timeout(20000)})
      .then(response => {
        if (!response.ok) throw new Error("Could not load the chart template.");
        return response.text();
      }).catch(error => { templateRequest = null; throw error; });
  }

  const unavailablePrices = {entryAt: () => null, profitAt: null, takeProfitWindow: () => null};

  function alignStart(doc, us, anchor) {
    const origin = doc.us ?? doc.t0 * 1000;
    if (!Number.isSafeInteger(origin)) throw new Error("The chart is missing its original detection time.");
    // The provider can agree on the instant but name a different event.
    doc.anchor = anchor;
    doc.us = us;
    doc.t0 = Math.floor(us / 1000);
    // The provider encodes only the first value relative to its detection.
    // Moving that value keeps every print and candle at its real UTC instant.
    const shift = origin - us;
    const market = doc.mk;
    if (!(market?.q > 0) || !Number.isFinite(market.q)) throw new Error("The chart has no usable price history.");
    const shiftMs = ms => (Math.round(ms * 1000) + shift) / 1000;
    // The source columns can also be used by a second clock or a later query.
    // Copy only the columns whose first offset actually changes.
    if (shift && market.tr?.t?.length) {
      market.tr = {...market.tr, t: market.tr.t.slice()};
      market.tr.t[0] += shift;
    }
    for (const [tier] of barSteps) {
      const offsets = market[tier]?.s;
      if (shift && offsets?.length) {
        market[tier] = {...market[tier], s: offsets.slice()};
        market[tier].s[0] = (Math.round(offsets[0] * 1e6) + shift) / 1e6;
      }
    }
    if (Number.isFinite(doc.jusqua_ms)) doc.jusqua_ms = shiftMs(doc.jusqua_ms);

    // A quiet market may only record the last pre-event print in the metadata.
    const points = [];
    function prior(ms, price, trade) {
      if (Number.isFinite(ms) && Number.isFinite(price) && price > 0) {
        points.push({ms, start: ms, price, extreme: price, trade});
      }
    }
    if (market.pre) {
      market.pre = [shiftMs(market.pre[0]), market.pre[1]];
      prior(market.pre[0], market.pre[1] * market.q, doc.stats?.last_close_ms == null);
    }
    const stats = doc.stats || {};
    const before = stats.last_before_ms ?? stats.last_close_ms;
    if (Number.isFinite(before)) prior(shiftMs(before), stats.p0, Number.isFinite(stats.last_before_ms));
    const coverage = Number.isFinite(stats.coverage_s) ? shiftMs(stats.coverage_s * 1000) : Infinity;
    const elapsed = Math.min(coverage, doc.encours ? doc.jusqua_ms ?? Infinity : Infinity);
    return {points, elapsed, shift};
  }

  function chartProfitLookup(doc, moved, fineOnly = false) {
    const market = doc?.mk, unit = market?.q;
    if (!Number.isFinite(unit) || unit <= 0) return unavailablePrices;

    function readPrices(offsets, deltas, volumes, stepSeconds, visit, throughMs = Infinity, extremes) {
      if (!Array.isArray(offsets) || !Array.isArray(deltas) || offsets.length !== deltas.length) return;
      let offset = 0, price = 0, extreme = 0;
      let volume = Array.isArray(volumes) ? 0 : null;
      for (let i = 0; i < offsets.length; i++) {
        if (!Number.isFinite(offsets[i])) break;
        const delta = stepSeconds ? Math.round(offsets[i] * 1_000_000) : offsets[i];
        if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(deltas[i]) || (i && delta < 0)) break;
        offset += delta;
        price += deltas[i];
        if (extremes) extreme += Number.isSafeInteger(extremes[i]) ? extremes[i] : NaN;
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(price)) break;
        // Bars are stamped at their start. Their close becomes known at the end.
        const ms = (offset + stepSeconds * 1_000_000) / 1000;
        if (ms > throughMs) break;
        // Empty candles can repeat a previous close. Volume uses its own delta column.
        if (volume !== null) {
          volume = Number.isSafeInteger(volumes[i]) ? volume + volumes[i] : null;
          if (volume === 0) continue;
        }
        if (price > 0) visit(ms, price * unit, offset / 1000,
          (Number.isSafeInteger(extreme) && extreme > 0 ? extreme : price) * unit);
      }
    }
    const quotes = new Map(), barExtremes = [], sameTimeTrades = new Map();
    const short = doc.short;
    const best = short ? Math.min : Math.max;
    const worst = short ? Math.max : Math.min;
    // At a shared timestamp prefer the finer close, then the last actual trade.
    if (moved) for (const {ms, price} of moved.points) quotes.set(ms, price);
    for (const [tier, step] of barSteps) {
      const bars = market[tier];
      if (!bars) continue;
      const volumes = bars.missingVolume ? null : bars.v;
      readPrices(bars.s, bars.c, volumes, step, (ms, price, start, extreme) => {
        quotes.set(ms, price);
        if (moved) moved.points.push({ms, price, start, extreme});
      }, Infinity, moved && (doc.short ? bars.l : bars.h));
      // Retain only the columns needed for subsequent high/low calculations.
      barExtremes.push({bars: {s: bars.s, h: bars.h, l: bars.l}, volumes, step});
    }
    // Entries use real prints only. Keep their timestamps separate from candle
    // closes and the synthetic baseline used for the signal's display metrics.
    const tradeTimes = [];
    let firstTradeMs, lastTradeMs;
    const tradeVolumes = !market.tr?.missingVolume ? market.tr?.v : null;
    readPrices(market.tr?.t, market.tr?.p, tradeVolumes, 0, (ms, price) => {
      firstTradeMs ??= ms;
      if (moved) moved.points.push({ms, price, start: ms, extreme: price, trade: true});
      if (ms === lastTradeMs) {
        const range = sameTimeTrades.get(ms);
        // The first print can fill an order. Only subsequent prints at that
        // timestamp may move its stop, even when the last one is unchanged.
        sameTimeTrades.set(ms, {
          first: range?.first ?? quotes.get(ms),
          best: best(range?.best ?? price, price),
          worst: worst(range?.worst ?? price, price),
        });
      } else if (ms >= 0 && !market.trcut) tradeTimes.push(ms);
      quotes.set(ms, price);
      lastTradeMs = ms;
    });
    // Candle Viewer caps primary statistics at one day from the signal, even
    // when the final minute closes later. Recognize that cap before realigning
    // the stats. A delayed exit can use the recorded history past the summary.
    const cappedSummary = doc.src === "candle-viewer" && !doc.lbank_through_ms &&
      !doc.encours && !doc.incomplete && doc.stats?.coverage_s === signalPeriodsMs["24h"] / 1000;
    if (moved) {
      // Some older files have only the provider's baseline at time zero.
      // Never let that fallback override an actual trade or prior close.
      if (!moved.shift && doc.stats?.p0 > 0 && !moved.points.some(point => point.ms <= 0)) {
        moved.points.push({ms: 0, start: 0, price: doc.stats.p0, extreme: doc.stats.p0});
      }
      const result = signalStatistics(moved.points, Boolean(doc.short), moved.elapsed);
      // Price coverage can extend past the last (24-hour) summary period.
      const endMs = moved.points.at(-1)?.ms;
      moved.points.length = 0;
      if (result) {
        doc.stats = result.stats;
        doc.stats.coverage_s = Math.min(endMs, moved.elapsed) / 1000;
        market.pre = [result.baseline.ms, Math.round(result.baseline.price / unit)];
      } else if (moved.shift) {
        throw new Error("The chart needs prices before and after the signal start time.");
      } else {
        // A late first quote can still price a delayed entry, without a peak
        // or a return measured from the unavailable signal price.
        doc.stats = {coverage_s: doc.stats?.coverage_s};
      }
      if (moved.shift && !market.tr?.t?.length && barExtremes.length) {
        doc.min_entry_ms ??= barExtremes.at(-1).step * 1000;
      }
    }
    const detectionPrice = doc.stats?.p0 ?? market.pre?.[1] * unit;
    if (!quotes.has(0) && Number.isFinite(detectionPrice) && detectionPrice > 0) quotes.set(0, detectionPrice);
    if (!quotes.size) return unavailablePrices;
    const times = Float64Array.from(quotes.keys()).sort();
    const prices = times.map(time => quotes.get(time));
    quotes.clear();
    if (fineOnly && times[0] > 0) return unavailablePrices;
    const minDelay = fineOnly && !(firstTradeMs <= 0 && lastTradeMs > 0) ? 1000 : 0;
    const start = Math.max(minDelay, doc.min_entry_ms || 0);
    // The last valid quote bounds coverage. indexAt still prices an exit
    // strictly from observations at or before it, never from a later candle.
    const coverage = cappedSummary ? undefined : doc.stats?.coverage_s;
    const end = Math.min(times.at(-1), Number.isFinite(coverage) ? Math.round(coverage * 1_000_000) / 1000 : Infinity,
      doc.encours && Number.isFinite(doc.jusqua_ms) ? doc.jusqua_ms : Infinity);
    const direction = doc.short ? -1 : 1;
    function indexAt(ms) {
      let lo = 0, hi = times.length - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (times[mid] <= ms) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    }
    // Lower bound for fills, upper bound for exits. Reuse the resolved fill
    // across each trade's exit samples, targets and trailing-stop intervals.
    let cachedDelay, entryMs, entryIndex, entryPrice, exitIndex, entryRange;
    function entryAt(delayMs) {
      if (!Number.isFinite(delayMs) || delayMs < start || delayMs > end) return null;
      if (delayMs === cachedDelay) return entryMs;
      let lo = 0, hi = tradeTimes.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (tradeTimes[mid] < delayMs) lo = mid + 1;
        else hi = mid;
      }
      cachedDelay = delayMs;
      entryMs = tradeTimes[lo] <= end ? tradeTimes[lo] : null;
      if (entryMs === null) return null;
      entryIndex = exitIndex = indexAt(entryMs);
      entryRange = sameTimeTrades.get(entryMs);
      entryPrice = entryRange?.first ?? prices[entryIndex];
      return entryMs;
    }
    function profitAt(exitMs, delayMs = 0, quote) {
      if (!Number.isFinite(exitMs) || entryAt(delayMs) === null || exitMs < entryMs || exitMs > end) return null;
      // Day-long comparisons usually advance one quote per second. Avoid a
      // binary search at every close. Jumps and backtracking still use it.
      if (times[exitIndex] > exitMs || times[exitIndex + 2] <= exitMs) exitIndex = indexAt(exitMs);
      else if (times[exitIndex + 1] <= exitMs) exitIndex++;
      if (quote) {
        // Reuse a sampled return up to the next quote, within coverage.
        // The zero-second baseline is valid only at entry itself.
        quote.nextMs = exitMs === entryMs ? entryMs : times[exitIndex + 1] ?? Infinity;
        quote.endMs = end;
      }
      // Check quote timestamps so a genuine flat exit still counts.
      if (exitMs === entryMs) return 0;
      if (entryIndex === exitIndex && !entryRange) return null;
      return direction * (prices[exitIndex] - entryPrice) / entryPrice;
    }
    function readBarExtremes(entryMs, throughMs, column, visit) {
      for (const {bars, volumes, step} of barExtremes) {
        readPrices(bars.s, bars[column], volumes, step, (closeMs, price, openMs) => {
          // A bar straddling entry or the time limit can't establish when its high/low occurred.
          // Use the original offset so consecutive fractional timestamps match exactly.
          if (openMs >= entryMs) visit(closeMs, price, openMs);
        }, throughMs);
      }
    }
    function takeProfitWindow(delayMs, exitMs) {
      if (!Number.isFinite(exitMs) || entryAt(delayMs) === null || exitMs < entryMs) return null;
      if (exitMs === entryMs) return {peakProfit: 0, timeoutProfit: 0};
      const throughMs = Math.min(end, exitMs);
      const last = indexAt(throughMs);
      if (entryIndex === last && !entryRange) return null;
      let peakPrice = entryRange ? best(entryPrice, entryRange.best) : entryPrice;
      for (let i = entryIndex + 1; i <= last; i++) {
        const range = sameTimeTrades.get(times[i]);
        peakPrice = best(peakPrice, range ? best(range.first, range.best) : prices[i]);
      }
      readBarExtremes(entryMs, throughMs, short ? "l" : "h", (_, price) => {
        peakPrice = best(peakPrice, price);
      });
      return {
        peakProfit: Math.abs(peakPrice - entryPrice) / entryPrice,
        timeoutProfit: exitMs <= end ? direction * (prices[last] - entryPrice) / entryPrice : null,
      };
    }
    function shadowCandles(delayMs, exitMs, seconds) {
      if (!Number.isFinite(exitMs) || entryAt(delayMs) === null || exitMs <= entryMs) return [];
      const throughMs = Math.min(end, exitMs);
      const profit = price => direction * (price - entryPrice) / entryPrice;
      const entryUs = Math.round(entryMs * 1000);
      const bucket = ms => Math.ceil((Math.round(ms * 1000) - entryUs) / (seconds * 1_000_000));
      const candles = new Map();
      // Group trades and completed closes in time order, skipping empty intervals.
      if (entryRange) candles.set(1, {previousMs: entryMs, best: profit(entryRange.best),
        worst: profit(entryRange.worst), close: profit(prices[entryIndex])});
      for (let i = entryIndex + 1; i < times.length && times[i] <= throughMs; i++) {
        const key = bucket(times[i]), range = sameTimeTrades.get(times[i]);
        let candle = candles.get(key);
        if (!candle) {
          candle = {previousMs: times[i - 1], best: -Infinity, worst: Infinity};
          candles.set(key, candle);
        }
        candle.close = profit(prices[i]);
        candle.best = Math.max(candle.best, range ? profit(best(range.first, range.best)) : candle.close);
        candle.worst = Math.min(candle.worst, range ? profit(worst(range.first, range.worst)) : candle.close);
      }
      function addShadow(ms, price, openMs) {
        const candle = candles.get(bucket(ms));
        // A wider bar can repeat an extreme from an interval already used to move the stop.
        if (!candle || candle.previousMs > openMs) return;
        const value = profit(price);
        candle.best = Math.max(candle.best, value);
        candle.worst = Math.min(candle.worst, value);
      }
      readBarExtremes(entryMs, throughMs, "h", addShadow);
      readBarExtremes(entryMs, throughMs, "l", addShadow);
      return candles.values();
    }
    const firstUpdateMs = times.find(time => time > 0 && time <= end);
    return {entryAt, profitAt, takeProfitWindow, shadowCandles, firstUpdateMs};
  }

  function chartPrice(price) {
    if (!Number.isFinite(price) || price <= 0) return "";
    if (price >= 100) return price.toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2});
    return price >= 1 ? price.toFixed(4) : price.toPrecision(4);
  }

  function peakOffset(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return `+${Math.round(ms)} ms`;
    if (ms < 59950) return `+${(ms / 1000).toFixed(1)} s`;
    if (ms < 3599500) {
      const seconds = Math.round(ms / 1000);
      return `+${Math.floor(seconds / 60)} min ${seconds % 60} s`;
    }
    const minutes = Math.round(ms / 60000);
    return `+${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  }

  function chartMeasurement(doc) {
    const stats = doc.stats || {};
    const p0 = stats.p0 ?? doc.mk?.pre?.[1] * doc.mk?.q;
    const before = stats.last_before_ms ?? stats.last_close_ms;
    let lastTrade = "";
    if (Number.isFinite(before)) {
      const ms = Math.abs(before);
      const offset = ms < 1000 ? `${ms.toFixed(ms < 10 ? 3 : 0)} ms` : `${(ms / 1000).toFixed(3)} s`;
      const kind = Number.isFinite(stats.last_before_ms) ? "last trade" : "last close";
      lastTrade = `${kind} ${before < 0 ? "−" : "+"}${offset}`;
    }
    function percentMetric(label, percent, detail) {
      if (!Number.isFinite(percent)) return {label, value: "n/a", detail, direction: ""};
      const value = `${percent < 0 ? "−" : "+"}${Math.abs(percent).toFixed(1)}%`;
      return {label, value, detail, direction: percent < 0 ? "down" : "up"};
    }
    const extreme = doc.short ? "Low" : "Peak";
    const pending = doc.encours ? "collecting" : "";
    const retrace = stats.peak_1h && stats.p_1h != null ? stats.dd_from_peak_1h_pct : null;
    const metrics = [
      {label: doc.anchor === "telegram" ? "Price at Telegram post" :
          doc.anchor === "announcement" ? "Price at announcement" : "Price at detection",
        value: chartPrice(p0) || "n/a", detail: lastTrade, direction: ""},
      percentMetric("Retrace from 1 h " + extreme.toLowerCase(), retrace, Number.isFinite(retrace) ? "" : pending),
    ];
    const peakTimes = {};
    for (const [period, label] of Object.entries(peakPeriods)) {
      const peak = stats["peak_" + period];
      if (Number.isFinite(peak?.at_ms) && peak.at_ms >= 0) peakTimes[period] = peak.at_ms;
      const detail = peak ? [chartPrice(peak.price), peakOffset(peak.at_ms)].filter(Boolean).join(" · ") : pending;
      metrics.push(percentMetric(extreme + " " + label, peak?.pct, detail));
    }
    for (const [period, label] of [["5m", "5 min"], ["1h", "1 h"], ["24h", "24 h"]]) {
      const price = stats["p_" + period];
      const percent = Number.isFinite(price) && price > 0 && p0 > 0 ? (price / p0 - 1) * 100 : null;
      const coverage = Number.isFinite(stats.coverage_s) && stats.coverage_s * 1000 < signalPeriodsMs[period]
        ? (stats.coverage_s / 3600).toFixed(1) + " h of data" : "";
      metrics.push(percentMetric("After " + label, percent, chartPrice(price) || coverage));
    }
    return {metrics, peakTimes};
  }

  function lbankMeasurement(doc, moved) {
    const {mk, short, min_entry_ms, encours, jusqua_ms} = doc;
    const venue = mk?.v ?? doc.venue;
    // Only the duration-aware reader stops at the first page it couldn't verify.
    if (doc.incomplete && !doc.lbank_through_ms) return null;
    if (!["lbank_spot", "lbank_perp"].includes(venue) || (doc.venue && doc.venue !== venue) ||
        min_entry_ms > 1000 || !(mk?.tr?.t?.length || mk?.a?.s?.length)) return null;
    // pre, stats.p0 and the alignment's prior prices may be coarse closes. Use
    // only the aligned fine observations to establish entry, exits and shadows.
    const {firstUpdateMs, ...prices} = chartProfitLookup({
      mk: {q: mk.q, tr: mk.trcut ? null : mk.tr, a: mk.a}, short, min_entry_ms, encours, jusqua_ms,
      stats: {coverage_s: moved ? moved.elapsed / 1000 : doc.stats?.coverage_s},
    }, null, true);
    return firstUpdateMs > 0 ? {...prices, short: Boolean(short)} : null;
  }

  function prepareChart(source, startUs, anchor, lbankOnly) {
    // The archive stores provider data. Always derive a fresh view from it,
    // even when the provider and signal clocks already agree.
    const doc = {...source};
    if (source.mk) doc.mk = {...source.mk};
    if (source.stats) doc.stats = {...source.stats};
    const origin = doc.us ?? doc.t0 * 1000;
    const useOriginal = startUs == null && Number.isSafeInteger(origin) && doc.mk?.q > 0;
    const moved = startUs != null || useOriginal
      ? alignStart(doc, startUs ?? origin, startUs == null ? doc.anchor : anchor) : null;
    const lbank = lbankMeasurement(doc, moved);
    if (lbankOnly) return {measurement: lbank};
    const minuteOnly = doc.min_entry_ms === 60000 || Boolean(doc.mk?.d && !doc.mk.tr?.t?.length &&
      !barSteps.some(([tier, step]) => step < 60 && doc.mk[tier]?.s?.length));
    const {firstUpdateMs = Infinity, ...prices} = chartProfitLookup(doc, moved);
    // The panel and the embedded chart both read these stats, which can repeat the detection price.
    if (doc.mk && doc.stats) {
      for (const [period, duration] of Object.entries(signalPeriodsMs)) {
        if (firstUpdateMs <= duration) continue;
        delete doc.stats["peak_" + period];
        delete doc.stats["p_" + period];
        if (period === "1h") delete doc.stats.dd_from_peak_1h_pct;
      }
    }
    return {
      doc,
      measurement: {...chartMeasurement(doc), ...prices, short: Boolean(doc.short), minuteOnly, lbank},
    };
  }

  // Limit in-memory copies separately from the browser's full history cache.
  const completed = new Map();
  let retainedPoints = 0;
  function remember(key, doc) {
    const market = doc.mk;
    const points = barSteps.reduce((sum, [tier]) => sum + (market?.[tier]?.s?.length || 0), market?.tr?.t?.length || 0);
    retainedPoints += points - (completed.get(key)?.points || 0);
    completed.set(key, {doc, points});
    while (completed.size > 200 || retainedPoints > 2_000_000) {
      const [oldest, entry] = completed.entries().next().value;
      retainedPoints -= entry.points;
      completed.delete(oldest);
    }
  }

  function validPublishedChart(doc, ticker) {
    const market = doc?.mk;
    const origin = doc?.us ?? doc?.t0 * 1000;
    const series = (times, prices) => Array.isArray(times) && times.length > 0 &&
      Array.isArray(prices) && times.length === prices.length && prices[0] > 0 &&
      times.every(Number.isFinite) && prices.every(Number.isSafeInteger);
    return typeof doc?.tk === "string" && doc.tk.toLowerCase() === ticker.toLowerCase() &&
      Number.isSafeInteger(origin) && origin > 0 && !doc.encours && !doc.incomplete &&
      Number.isFinite(market?.q) && market.q > 0 &&
      (series(market.tr?.t, market.tr?.p) ||
        barSteps.some(([tier, step]) => step < 60 && series(market[tier]?.s, market[tier]?.c)));
  }

  function cacheableChart(doc, job) {
    if (!validPublishedChart(doc, job.ticker)) return false;
    // Generated files belong to a specific event clock. A published file
    // keeps its provider clock and can be aligned to several announcement times.
    if (!job.slug.startsWith("viewer-")) return true;
    if (doc.us !== job.anchorUs) return false;
    if (!job.slug.startsWith("viewer-lb1-")) return true;
    const venue = doc.mk.v ?? doc.venue;
    return ["lbank_spot", "lbank_perp"].includes(venue) && (!doc.venue || doc.venue === venue) &&
      !(doc.min_entry_ms > 1000) && Boolean(doc.mk.a?.s?.length || (!doc.mk.trcut && doc.mk.tr?.t?.length));
  }

  function chartScope() {
    const repository = window.wirelogHosted?.chartScope?.();
    return typeof repository === "string" ? repository.toLowerCase() : window.wirelogHosted ? "hosted" : "local";
  }

  function chartSession(signal) {
    const charts = new Map();
    const hostQueue = () => ({running: 0, queue: [], supplements: [], nextLbank: true});
    const disk = hostQueue(), published = hostQueue(), archive = hostQueue();
    const hosts = [disk, published, archive];
    const cache = window.wirelogSignalCache?.available() ? window.wirelogSignalCache : null;
    const scope = chartScope();
    let preparationMs = 0;

    async function readChart(signal, read, archived = false) {
      // Also bound the wait for shared promises and decoding, which may not
      // observe the fetch signal themselves. Always release the queue slot.
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(archived && window.wirelogHosted ? 90000 : 20000)]);
      deadline.throwIfAborted();
      let abort;
      const expired = new Promise((_, reject) => {
        abort = () => reject(deadline.reason);
        deadline.addEventListener("abort", abort, {once: true});
      });
      try { return await Promise.race([read(deadline), expired]); }
      finally { deadline.removeEventListener("abort", abort); }
    }

    async function prepare(job, doc, startUs, anchor, lbankOnly) {
      // An entire pack or a filter change can make many histories ready in
      // the same turn. Let input and painting run between calculation slices.
      if (preparationMs >= 8) {
        if (window.scheduler?.yield) await window.scheduler.yield();
        else await new Promise(resolve => setTimeout(resolve, 0));
        preparationMs = 0;
      }
      signal.throwIfAborted();
      if (job.discarded) return null;
      const start = Date.now();
      const result = prepareChart(doc, startUs, anchor, lbankOnly);
      preparationMs += Date.now() - start;
      return result;
    }

    async function json({slug, publishedKey, ticker}, signal) {
      // A published chart retains its CryptoListing link and native clock.
      // If the archived copy is missing or damaged we can still use the original.
      if (publishedKey) {
        try {
          const doc = await readChart(signal, deadline => savedChart(publishedKey, deadline), true);
          if (validPublishedChart(doc, ticker)) return doc;
        } catch { signal.throwIfAborted(); }
      }
      const path = "/charts/" + slug + ".json";
      for (let attempt = 0; ; attempt++) {
        try {
          return await readChart(signal, async deadline => {
            if (slug.startsWith("viewer-")) return savedChart(slug.slice(7), deadline);
            const response = await fetch(assets + path, {
              signal: deadline, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
            });
            if (response.status === 404) return null;
            if (!response.ok) throw Object.assign(new Error(`CryptoListing.ws returned HTTP ${response.status} for ${path}.`),
              {status: response.status});
            const doc = await response.json();
            if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("Invalid CryptoListing.ws data.");
            return doc;
          }, slug.startsWith("viewer-"));
        } catch (error) {
          signal.throwIfAborted();
          if (attempt === 2 || (error?.status >= 400 && error.status < 500 && error.status !== 408)) throw error;
          await new Promise(resolve => setTimeout(resolve, 300 * 2 ** attempt));
        }
      }
    }

    function enqueue(job, host) {
      job.host = host;
      if (job.foreground) host.queue.unshift(job);
      else (job.lbankOnly ? host.supplements : host.queue).push(job);
    }

    async function load(job) {
      // The job can outlive the filter that requested it. Its own signal
      // follows the download across disk misses and network retries.
      const {signal} = job.controller ??= new AbortController();
      const local = job.host === disk;
      const doc = local ? await cache.get(scope, job.cacheKey) : await json(job, signal);
      signal.throwIfAborted();
      if (local && !cacheableChart(doc, job)) {
        // Network misses should never occupy slots needed for other disk hits.
        enqueue(job, job.source);
        return;
      }
      if (doc && !doc.encours && !doc.incomplete && !job.pending) {
        remember(job.key, doc);
        if (!local && job.cacheKey && cacheableChart(doc, job)) {
          // Persist the untouched provider data before reporting a finished row.
          // Use the existing queue to bound simultaneous full-day writes.
          await cache.put(scope, job.cacheKey, doc);
          signal.throwIfAborted();
        }
      }
      job.controller = null;
      job.resolve(doc);
    }

    function pump() {
      for (const host of hosts) {
        while (!signal.aborted && host.running < 3 && (host.queue.length || host.supplements.length)) {
          // Interleave archived LBank and primary charts in display order.
          // An explicitly opened row still gets the first available slot.
          const supplement = host.supplements.length && (!host.queue.length ||
            (host.nextLbank && !host.queue[0].foreground));
          const job = (supplement ? host.supplements : host.queue).shift();
          host.nextLbank = !supplement;
          host.running++;
          load(job).catch(error => {
            if (charts.get(job.key) === job) charts.delete(job.key);
            job.reject(error);
          }).finally(() => { host.running--; pump(); });
        }
      }
    }

    function sourceFor(slug, row, lbankOnly) {
      const generated = slug.startsWith("viewer-");
      const publishedKey = !generated && typeof row.published_chart_key === "string" && /^cl1-[a-f0-9]{24}$/.test(row.published_chart_key)
        ? row.published_chart_key : null;
      const pending = Boolean(lbankOnly ? row.lbank_chart_pending : row.chart_pending);
      const key = JSON.stringify([scope, slug, publishedKey, pending]);
      return {generated, publishedKey, pending, key};
    }

    async function data(slug, row, {foreground = false, lbankOnly = false} = {}) {
      signal.throwIfAborted();
      const startUs = row.start_at || row.channel === "coin_listing" || row.detected_at ? signalAnchorMicros(row) : null;
      const anchor = signalAnchorKind(row);
      const {generated, publishedKey, pending, key} = sourceFor(slug, row, lbankOnly);
      let job = charts.get(key);
      if (!job) {
        const source = window.wirelogHosted && (generated || publishedKey) ? archive : published;
        const cacheKey = cache && !pending ? "chart/" + JSON.stringify([slug, publishedKey]) : null;
        job = {key, slug, publishedKey, ticker: row.ticker, pending, source, host: source, lbankOnly,
          cacheKey, anchorUs: startUs ?? signalTimestampMicros(row.timestamp), views: new Map()};
        charts.set(key, job);
        const saved = completed.get(key);
        if (saved) {
          job.promise = Promise.resolve(saved.doc);
        } else {
          job.promise = new Promise((resolve, reject) => {
            job.resolve = resolve;
            job.reject = reject;
          });
          enqueue(job, cacheKey ? disk : source);
        }
      }
      if (foreground) {
        job.foreground = true;
        const queue = job.host.queue;
        const position = queue.indexOf(job);
        if (position > 0) queue.unshift(...queue.splice(position, 1));
      }
      pump();
      // Share a download across clocks and primary/LBank requests. A prepared
      // view belongs only to this table, including an expanded copy of its row.
      const view = JSON.stringify([startUs, anchor, lbankOnly]);
      if (!job.views.has(view)) {
        const prepared = job.promise.then(async doc => {
          if (!doc) return null;
          try {
            const result = await prepare(job, doc, startUs, anchor, lbankOnly);
            // A live provider file can precede the archive's pending marker.
            if (result?.measurement && (doc.encours || doc.incomplete)) result.measurement.transient = true;
            if (job.cacheKey && result?.measurement && !result.measurement.transient) {
              await cache.bindTrades?.(doc, view, result.measurement);
            }
            return result;
          }
          catch (error) {
            // A successful HTTP response can still be unusable. A retry must
            // be able to replace both the rejected view and its source file.
            if (charts.get(key) === job) charts.delete(key);
            const cached = completed.get(key);
            if (!signal.aborted && cached?.doc === doc) {
              retainedPoints -= cached.points;
              completed.delete(key);
              if (job.cacheKey) await cache.remove(scope, job.cacheKey);
            }
            throw error;
          }
        });
        // A filter can arrive while a full-day file is being prepared. Share
        // that work too, then release supplements since they have no iframe.
        job.views.set(view, slug.startsWith("viewer-lb1-") ? prepared.finally(() => {
          job.views.delete(view);
          if (!job.views.size && charts.get(key) === job) charts.delete(key);
        }) : prepared);
      }
      return job.views.get(view);
    }

    function discardHidden(keep) {
      const reason = signal.reason ?? new Error("Signal chart is no longer visible.");
      for (const host of hosts) {
        host.queue = host.queue.filter(job => keep.has(job.key));
        host.supplements = host.supplements.filter(job => keep.has(job.key));
      }
      for (const [key, job] of charts) {
        if (keep.has(key)) continue;
        charts.delete(key);
        job.discarded = true;
        job.controller?.abort();
        job.reject?.(reason);
      }
    }

    function close() {
      discardHidden(new Set());
      if (current?.signal === signal) current = null;
    }

    function retain(rows, nextSignal) {
      if (scope !== chartScope()) return;
      const keep = new Set();
      for (const row of rows) {
        const slug = chartId(row);
        if (slug) keep.add(sourceFor(slug, row, false).key);
        if (row.lbank_chart_key) keep.add(sourceFor("viewer-" + row.lbank_chart_key, row, true).key);
      }
      signal.removeEventListener("abort", close);
      discardHidden(keep);
      signal = nextSignal;
      signal.addEventListener("abort", close, {once: true});
    }

    signal.addEventListener("abort", close, {once: true});
    return {get signal() { return signal; }, data, retain};
  }

  function retainRows(rows, previousSignal, newSignal) {
    if (current && current.signal === previousSignal && !newSignal.aborted) current.retain(rows, newSignal);
  }

  function preload(rows, signal, onMeasurement, lbankOnly = false) {
    if (signal.aborted) return;
    if (current?.signal !== signal) current = chartSession(signal);
    const session = current;
    return Promise.allSettled(rows.map(async (row, index) => {
      const key = row?.lbank_chart_key;
      if (lbankOnly && !(typeof key === "string" && /^lb1-[a-z0-9-]{1,116}$/.test(key))) return;
      const slug = lbankOnly ? "viewer-" + key : chartId(row);
      let data, failed = false;
      try { data = slug && await session.data(slug, row, {lbankOnly}); }
      catch { failed = true; }
      if (!signal.aborted && session.signal === signal) onMeasurement?.(index, data?.measurement ?? null, failed);
    }));
  }

  function preloadLbank(rows, signal, onMeasurement) {
    return preload(rows, signal, onMeasurement, true);
  }

  async function mount(container, row, signal, foreground = true, onMeasurement) {
    signal.throwIfAborted();
    const slug = chartId(row);
    delete container.dataset.chartRetry;
    if (!slug) {
      container.textContent = "CryptoListing.ws has no chart for this signal.";
      onMeasurement?.(null);
      return;
    }

    const provider = slug.startsWith("viewer-") ? "Candle Viewer" : "CryptoListing.ws";
    container.textContent = `Loading ${provider} chart…`;
    const session = current ?? chartSession(signal);
    const tableSignal = session.signal;
    const data = await session.data(slug, row, {foreground});
    signal.throwIfAborted();
    tableSignal.throwIfAborted();
    onMeasurement?.(data?.measurement ?? null);
    const chartJson = JSON.stringify(data?.doc ?? null).replaceAll("<", "\\u003c");
    if (chartJson === "null") {
      container.dataset.chartRetry = "refresh";
    }

    const frameTemplate = await template();
    signal.throwIfAborted();
    tableSignal.throwIfAborted();
    const frame = document.createElement("iframe");
    frame.title = `${provider} chart for ${row.ticker} on ${row.exchange}`;
    frame.height = "96";
    // Keep the provider's scripts in an opaque origin, isolated from the panel session.
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads");
    frame.setAttribute("allow", "clipboard-write *; web-share *");
    frame.referrerPolicy = "no-referrer";
    frame.srcdoc = frameTemplate.replaceAll("{{slug}}", slug)
      .replace("{{seconds}}", String(Math.floor(signalAnchorMicros(row) / 1e6)))
      .replace("{{chartData}}", () => chartJson);
    window.addEventListener("message", event => {
      if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== "null") return;
      if (event.data?.type !== "signal-chart-height") return;
      const height = event.data.height;
      if (Number.isFinite(height) && height > 0) frame.height = String(Math.min(Math.ceil(height), 4000));
      if (event.data.retry === true) container.dataset.chartRetry = "true";
    }, {signal});
    container.replaceChildren(frame);
  }

  window.wirelogSignalChart = {preload, preloadLbank, mount, retainRows};
})();
