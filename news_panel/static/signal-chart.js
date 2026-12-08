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

  async function mount(container, row, signal) {
    const slug = signalChartSlug(row);
    if (!slug) {
      container.textContent = "CryptoListing.ws has no chart for this signal.";
      return;
    }

    container.textContent = "Loading CryptoListing.ws chart…";
    // Load through the parent so the protected Pages build can read its own asset.
    const response = await fetch(templateUrl, {signal});
    if (!response.ok) throw new Error("Could not load the CryptoListing.ws chart.");
    const template = await response.text();
    signal.throwIfAborted();

    const frame = document.createElement("iframe");
    frame.title = `CryptoListing.ws chart for ${row.ticker} on ${row.exchange}`;
    frame.height = "96";
    // Keep the provider's scripts in an opaque origin, isolated from the panel session.
    frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads");
    frame.setAttribute("allow", "clipboard-write *; web-share *");
    frame.referrerPolicy = "no-referrer";
    frame.srcdoc = template.replaceAll("{{slug}}", slug)
      .replace("{{seconds}}", String(Math.floor(Date.parse(row.timestamp) / 1000)));
    window.addEventListener("message", event => {
      if (event.source !== frame.contentWindow || event.origin !== "null" ||
          event.data?.type !== "signal-chart-height") return;
      const height = event.data.height;
      if (Number.isFinite(height) && height > 0) frame.height = String(Math.min(Math.ceil(height), 4000));
    }, {signal});
    container.replaceChildren(frame);
  }

  window.wirelogSignalChart = {mount};
})();
