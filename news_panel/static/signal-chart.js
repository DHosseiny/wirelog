"use strict";

function signalChartSlug(row) {
  if (row?.action !== "Listing" || typeof row.ticker !== "string" ||
      !/^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*$/u.test(row.ticker)) return null;

  let eventType;
  if (row.market === "Spot" && ["Upbit", "Bithumb", "Binance"].includes(row.exchange)) eventType = "spot-listing";
  else if (row.exchange === "Binance" && row.market === "Futures") eventType = "futures-listing";
  else if (row.exchange === "Robinhood" && row.market === null) eventType = "wallet-listing";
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
  return `${row.exchange.toLowerCase()}-${eventType}-${tickerSlug}-${utc.slice(0, 10)}`;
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
          const stats = doc?.stats;
          // The native tile rounds this elapsed time for display. Keep the published milliseconds.
          const peakTimes = new Map();
          for (const [period, key] of Object.entries(peakStats)) {
            const ms = stats?.[key]?.at_ms;
            if (Number.isFinite(ms) && ms >= 0) peakTimes.set((doc.short ? "Low " : "Peak ") + period, ms);
          }
          // Use the same record as the chart headline, including its fallback during collection.
          const overall = stats?.peak_24h || stats?.peak_now || stats?.peak_1h;
          const ms = overall?.at_ms;
          const overallPeakTimeMs = Number.isFinite(ms) && ms >= 0 ? ms : null;
          // Keep the published JSON as inert text until the frame needs it.
          job.resolve({json: JSON.stringify(doc).replaceAll("<", "\\u003c"), peakTimes, overallPeakTimeMs});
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
        onMetrics(metrics, data.overallPeakTimeMs);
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
