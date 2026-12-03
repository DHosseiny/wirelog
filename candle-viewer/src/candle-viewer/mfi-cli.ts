import { parseArgs } from "node:util";
import { isCandleInterval, type CandleInterval } from "./candles.js";
import { createViewerHistory } from "./viewer-history.js";

const usage = `Usage: npm run --silent mfi -- COIN YYYY-MM-DDTHH:mm[:ss] [INTERVAL] [--as-of] [--source-mode multiple|single]

Times are in UTC+03:30. Intervals are 1s, 10s, 1m (default), 5m, 15m and 1h.
The default reports MFI for the selected chart candle. Use --as-of for the
last interval that had closed by the requested time. Multiple sources can fill
missing data (default). Use --source-mode single to keep one source for the chart.`;

type HistoryReader = ReturnType<typeof createViewerHistory>;
interface MfiOptions {
  sourceMode?: "multiple" | "single";
  readHistory?: HistoryReader;
}

export async function getMfiAt(
  coin: string, at: string, interval: CandleInterval = "1m", asOf = false,
  options: MfiOptions | HistoryReader = {},
) {
  const { readHistory = createViewerHistory(), sourceMode = "multiple" }: MfiOptions =
    typeof options === "function" ? { readHistory: options } : options;
  const history = await readHistory(coin, at, interval, sourceMode, asOf);
  const { targetTime } = history;
  const value = history.mfi.points.find(point => point.time === targetTime)?.value ?? null;
  const reference = history.references?.find(ref => ref.candles.some(bar => bar.time === targetTime));
  const candle = (reference?.candles ?? history.candles).find(bar => bar.time === targetTime);
  const source = reference ? { provider: reference.provider, venue: reference.venue, symbol: reference.symbol }
    : candle && history.market ? { provider: "LBank", venue: history.market === "spot" ? "LBank Spot" : "LBank Futures", symbol: history.symbol }
    : null;

  return {
    coin: history.coin, at, timeZone: history.timeZone, interval, asOf, sourceMode, targetTime,
    period: history.mfi.period, mfi: value, available: value !== null, source,
    volume: candle?.volume ?? null,
    ...(candle?.volumeSource && { volumeSource: candle.volumeSource }),
    ...(candle?.volumeProxy && { volumeProxy: candle.volumeProxy }),
    candleStatus: !candle ? "missing" : candle.partial ? "partial" : candle.complete ? "closed" : "forming",
  };
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true, options: {
        "as-of": { type: "boolean" }, "source-mode": { type: "string", default: "multiple" }, help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(usage);
    } else {
      const [coin, at, interval = "1m"] = positionals;
      if (!coin || !at || positionals.length > 3) throw new Error(usage);
      if (!isCandleInterval(interval)) throw new Error(`Unsupported interval "${interval}".\n${usage}`);
      const sourceMode = values["source-mode"];
      if (sourceMode !== "single" && sourceMode !== "multiple") throw new Error(`Unsupported source mode "${sourceMode}".\n${usage}`);
      console.log(JSON.stringify(await getMfiAt(coin, at, interval, values["as-of"], { sourceMode }), null, 2));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
