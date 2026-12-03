"use strict";

// Keep GitHub access in the open Wirelog tab when switching between news and charts.
if (window.parent === window) {
  location.replace("../#candles" + location.search);
} else {
  const lifetime = new AbortController();
  window.addEventListener("pagehide", () => lifetime.abort(), {once: true});
  window.wirelogCandleLookup = query => window.parent.wirelogHosted.candles(query, lifetime.signal);
  const localTime = new Date(Date.now() + 210 * 60_000).toISOString();
  document.getElementById("date").value = localTime.slice(0, 10);
  document.getElementById("time").value = localTime.slice(11, 19);
  document.querySelector(".topbar").hidden = true;
}
