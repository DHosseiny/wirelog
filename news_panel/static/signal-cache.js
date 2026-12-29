"use strict";

// Keep complete source data outside localStorage's small table quota. Use
// synthetic same-origin URLs so a GitHub request or token is never persisted.
window.wirelogSignalCache = (() => {
  const root = new URL("./.signal-data/", document.currentScript.src);
  let opening, disabled = false, full = false;
  const histories = new WeakMap(), trades = new WeakMap();

  function available() {
    try { return !disabled && Boolean(window.caches); }
    catch { return false; }
  }

  function allowed(scope) {
    if (!scope || disabled) return false;
    if (!window.wirelogHosted) return scope === "local";
    return Boolean(window.wirelogAccess?.credential()) &&
      scope.toLowerCase() === window.wirelogHosted.chartScope()?.toLowerCase();
  }

  async function access(scope, key, work) {
    let timer;
    try {
      if (!allowed(scope) || !available()) return null;
      const url = new URL(encodeURIComponent(JSON.stringify([scope.toLowerCase(), key])), root).href;
      opening ??= window.caches.open("wirelog-signals-v2");
      // A stalled disk must not block the archive queue or opening the table.
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => { disabled = true; resolve(null); }, 3000);
      });
      const operation = opening.then(cache => allowed(scope) ? work(cache, url) : null);
      const result = await Promise.race([operation, timeout]);
      return allowed(scope) ? result : null;
    } catch (error) {
      if (error?.name === "QuotaExceededError") full = true;
      if (error?.name === "SecurityError") disabled = true;
      return null;
    } finally {
      if (timer != null) clearTimeout(timer);
    }
  }

  function get(scope, key) {
    return access(scope, key, async (cache, url) => {
      const response = await cache.match(url);
      if (!response) return null;
      const payload = response.headers.get("X-Wirelog-Format") === "gzip"
        ? new Response(response.body.pipeThrough(new DecompressionStream("gzip"))) : response;
      const value = await payload.json();
      if (key.startsWith("chart/") && value && typeof value === "object") {
        histories.set(value, {scope, key, revision: response.headers.get("X-Wirelog-Revision") || "original"});
      }
      return value;
    });
  }

  async function put(scope, key, value) {
    if (full) return false;
    return Boolean(await access(scope, key, async (cache, url) => {
      const json = JSON.stringify(value);
      let response = new Response(json);
      if (json.length >= 4096 && typeof CompressionStream === "function" && typeof DecompressionStream === "function") {
        const stream = response.body.pipeThrough(new CompressionStream("gzip"));
        response = new Response(stream, {headers: {"X-Wirelog-Format": "gzip"}});
      }
      // Replacing a file under the same name must invalidate all results
      // derived from its old contents, including other announcement clocks.
      const revision = key.startsWith("chart/") ? Date.now() + "-" + Math.random() : null;
      if (revision) response.headers.set("X-Wirelog-Revision", revision);
      await cache.put(url, response);
      if (revision) histories.set(value, {scope, key, revision, fresh: true});
      return true;
    }));
  }

  function remove(scope, key) {
    return access(scope, key, (cache, url) => cache.delete(url));
  }

  async function bindTrades(document, view, measurement) {
    const history = histories.get(document);
    if (!history || !measurement) return;
    const {scope, revision, fresh} = history;
    history.fresh = false;
    async function bind(chart, kind) {
      const key = "trade-v1/" + JSON.stringify([history.key, view, kind]);
      const saved = fresh ? null : await get(scope, key);
      trades.set(chart, {scope, key, revision, saved: saved?.revision === revision ? saved : null});
    }
    await Promise.all([bind(measurement, "main"), measurement.lbank && bind(measurement.lbank, "lbank")]);
  }

  return {available, get, put, remove, bindTrades, tradeStore: chart => trades.get(chart)};
})();
