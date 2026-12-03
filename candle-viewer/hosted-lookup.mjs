import { readFile } from "node:fs/promises";
import { AppError, isCandleInterval } from "./dist/src/candle-viewer/candles.js";
import { createViewerHistory } from "./dist/src/candle-viewer/viewer-history.js";

export async function lookup(request, getCandles = createViewerHistory()) {
  let query;
  try {
    query = JSON.parse(request);
  } catch {
    return { error: "Enter a valid JSON candle request." };
  }
  if (!query || typeof query !== "object" || Array.isArray(query) ||
      Object.keys(query).some(key => !["coin", "at", "interval", "sourceMode"].includes(key))) {
    return { error: "Invalid candle request fields." };
  }
  const { coin, at, interval = "1m", sourceMode = "multiple" } = query;
  if (typeof coin !== "string" || !coin || typeof at !== "string" || !at) {
    return { error: "Provide a coin and a UTC+03:30 date/time." };
  }
  if (typeof interval !== "string" || !isCandleInterval(interval)) {
    return { error: "Choose a candle interval of 1s, 10s, 1m, 5m, 15m or 1h." };
  }
  if (sourceMode !== "single" && sourceMode !== "multiple") {
    return { error: "Choose single or multiple candle sources." };
  }
  try {
    return await getCandles(coin, at, interval, sourceMode);
  } catch (error) {
    return { error: error instanceof AppError ? error.message : "Unable to load the chart. Try again." };
  }
}

if (import.meta.main) {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  process.stdout.write(JSON.stringify(await lookup(event.inputs?.request)));
}
