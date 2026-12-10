"use strict";

function signalChartSlug(row) {
  if (!["Listing", "Delisting"].includes(row?.action) || typeof row.ticker !== "string" ||
      !/^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*$/u.test(row.ticker)) return null;

  let market;
  if (row.market === "Spot" && ["Upbit", "Bithumb", "Binance"].includes(row.exchange)) market = "spot";
  else if (row.exchange === "Binance" && row.market === "Futures") market = "futures";
  else if (row.exchange === "Robinhood" && row.market === null && row.action === "Listing") market = "wallet";
  else return null;

  const timestamp = row.timestamp;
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

(() => {
  const templateUrl = new URL("signal-chart.html.txt", document.currentScript.src);
  const assets = "https://static.cryptolisting.ws";
  const peakStats = {"10 s": "peak_10s", "1 min": "peak_1m", "1 h": "peak_1h", "24 h": "peak_24h"};
  let templateRequest, current;

  function template() {
    // Load through the parent so the protected Pages build can read its own asset.
    return templateRequest ??= fetch(templateUrl, {signal: AbortSignal.timeout(20000)})
      .then(response => {
        if (!response.ok) throw new Error("Could not load the CryptoListing.ws chart.");
        return response.text();
      }).catch(error => { templateRequest = null; throw error; });
  }

  function chartProfitLookup(doc) {
    const market = doc?.mk, unit = market?.q;
    if (!Number.isFinite(unit) || unit <= 0) return null;

    const quotes = new Map();
    function addPrices(offsets, deltas, stepSeconds) {
      if (!Array.isArray(offsets) || !Array.isArray(deltas) || offsets.length !== deltas.length) return;
      let offset = 0, price = 0;
      for (let i = 0; i < offsets.length; i++) {
        if (!Number.isSafeInteger(offsets[i]) || !Number.isSafeInteger(deltas[i]) || (i && offsets[i] < 0)) break;
        offset += offsets[i];
        price += deltas[i];
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(price)) break;
        // Bars are stamped at their start. Their close becomes known at the end.
        const ms = stepSeconds ? (offset + stepSeconds) * 1000 : offset / 1000;
        if (price > 0) quotes.set(ms, price * unit);
      }
    }
    // At a shared timestamp prefer the finer close, then the last actual trade.
    for (const [tier, step] of [["d", 60], ["c", 30], ["b", 10], ["a", 1]]) {
      addPrices(market[tier]?.s, market[tier]?.c, step);
    }
    addPrices(market.tr?.t, market.tr?.p, 0);
    const detectionPrice = doc.stats?.p0 ?? market.pre?.[1] * unit;
    if (Number.isFinite(detectionPrice) && detectionPrice > 0) quotes.set(0, detectionPrice);
    if (!quotes.size) return null;
    const times = Float64Array.from(quotes.keys()).sort();
    const prices = times.map(time => quotes.get(time));
    const start = Math.max(0, times[0]);
    const coverage = doc.stats?.coverage_s;
    const end = Math.min(times.at(-1), Number.isFinite(coverage) ? coverage * 1000 : Infinity,
      doc.encours && Number.isFinite(doc.jusqua_ms) ? doc.jusqua_ms : Infinity);
    const direction = doc.short ? -1 : 1;
    function priceAt(ms) {
      let lo = 0, hi = times.length - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (times[mid] <= ms) lo = mid;
        else hi = mid - 1;
      }
      return prices[lo];
    }
    return (exitMs, entryMs = 0) => {
      if (!Number.isFinite(entryMs) || !Number.isFinite(exitMs) ||
          entryMs < start || exitMs < entryMs || exitMs > end) return null;
      const entryPrice = priceAt(entryMs);
      return direction * (priceAt(exitMs) - entryPrice) / entryPrice;
    };
  }

  function chartSession(signal) {
    let index, running = 0;
    const charts = new Map(), queue = [];
    async function json(path) {
      const response = await fetch(assets + path, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-cache",
      });
      if (!response.ok) throw new Error("Could not load the CryptoListing.ws chart.");
      return response.json();
    }

    function pump() {
      while (!signal.aborted && running < 3 && queue.length) {
        const job = queue.shift();
        running++;
        json("/charts/" + job.slug + ".json").then(doc => {
          // The native tile rounds this elapsed time for display. Keep the published milliseconds.
          const peakTimes = new Map();
          for (const [period, key] of Object.entries(peakStats)) {
            const ms = doc?.stats?.[key]?.at_ms;
            if (Number.isFinite(ms) && ms >= 0) peakTimes.set((doc.short ? "Low " : "Peak ") + period, ms);
          }
          // Keep the published JSON as inert text until the frame needs it.
          job.resolve({json: JSON.stringify(doc).replaceAll("<", "\\u003c"), peakTimes, profitAt: chartProfitLookup(doc)});
        }).catch(error => {
          charts.delete(job.slug);
          job.reject(error);
        }).finally(() => { running--; pump(); });
      }
    }

    async function data(slug, foreground = false) {
      signal.throwIfAborted();
      index ??= json("/peaks.json").catch(error => { index = null; throw error; });
      const available = await index;
      signal.throwIfAborted();
      if (!Object.hasOwn(available, slug) || !available[slug]) return null;
      let job = charts.get(slug);
      if (!job) {
        job = {slug};
        job.promise = new Promise((resolve, reject) => {
          job.resolve = resolve;
          job.reject = reject;
        });
        charts.set(slug, job);
        queue.push(job);
      }
      if (foreground) {
        const position = queue.indexOf(job);
        if (position > 0) queue.unshift(...queue.splice(position, 1));
      }
      pump();
      return job.promise;
    }

    signal.addEventListener("abort", () => {
      for (const job of queue.splice(0)) job.reject(signal.reason);
      charts.clear();
      if (current?.signal === signal) current = null;
    }, {once: true});
    return {signal, data};
  }

  function preload(rows, signal) {
    if (signal.aborted) return;
    if (current?.signal !== signal) current = chartSession(signal);
    const slugs = new Set(rows.map(signalChartSlug).filter(Boolean));
    if (!slugs.size) return;
    return Promise.allSettled([template(), ...Array.from(slugs, slug => current.data(slug))]);
  }

  async function mount(container, row, signal, foreground = true, onMetrics) {
    signal.throwIfAborted();
    const slug = signalChartSlug(row);
    delete container.dataset.chartRetry;
    if (!slug) {
      container.textContent = "CryptoListing.ws has no chart for this signal.";
      onMetrics?.(null);
      return;
    }

    container.textContent = "Loading CryptoListing.ws chart…";
    const session = current ?? chartSession(signal);
    const [frameTemplate, data] = await Promise.all([template(), session.data(slug, foreground)]);
    signal.throwIfAborted();
    session.signal.throwIfAborted();
    const chartJson = data?.json ?? "null";
    if (chartJson === "null") {
      container.dataset.chartRetry = "refresh";
      onMetrics?.(null);
      onMetrics = null;
    }

    const frame = document.createElement("iframe");
    frame.title = `CryptoListing.ws chart for ${row.ticker} on ${row.exchange}`;
    frame.height = "96";
    // Keep the provider's scripts in an opaque origin, isolated from the panel session.
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads");
    frame.setAttribute("allow", "clipboard-write *; web-share *");
    frame.referrerPolicy = "no-referrer";
    frame.srcdoc = frameTemplate.replaceAll("{{slug}}", slug)
      .replace("{{seconds}}", String(Math.floor(Date.parse(row.timestamp) / 1000)))
      .replace("{{chartData}}", () => chartJson);
    window.addEventListener("message", event => {
      if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== "null") return;
      if (event.data?.type === "signal-chart-metrics" && onMetrics) {
        const metrics = event.data.metrics;
        if (metrics !== null) {
          if (!Array.isArray(metrics) || metrics.length !== 10) return;
          for (const metric of metrics) {
            if (typeof metric?.label !== "string" || !metric.label.trim() ||
                typeof metric.value !== "string" || !metric.value.trim() ||
                typeof metric.detail !== "string" || !["up", "down", ""].includes(metric.direction) ||
                "peakTimeMs" in metric) return;
          }
          for (const metric of metrics.slice(3, 7)) {
            if (data.peakTimes.has(metric.label)) metric.peakTimeMs = data.peakTimes.get(metric.label);
          }
        }
        onMetrics(metrics, data.profitAt);
        onMetrics = null;
      }
      if (event.data?.type !== "signal-chart-height") return;
      const height = event.data.height;
      if (Number.isFinite(height) && height > 0) frame.height = String(Math.min(Math.ceil(height), 4000));
      if (event.data.retry === true) container.dataset.chartRetry = "true";
    }, {signal});
    container.replaceChildren(frame);
  }

  window.wirelogSignalChart = {preload, mount};
})();
