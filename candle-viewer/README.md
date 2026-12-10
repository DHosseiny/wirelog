# Wirelog candle viewer

Open **Candle viewer** in Wirelog to explore price, volume and the 14-period Money Flow Index for a selected coin and time. The viewer reads public market data from LBank, CryptoListing.ws and Binance.

## GitHub Pages

Choose **Sign in with GitHub** in Wirelog. News and candle lookups share the same session. Choose **Candle viewer**, enter a coin and time, and select **Load chart**. Keep the tab open to see the result. Each lookup dispatches `candles.yml` to a GitHub Actions runner. It uses the exchange history available when the runner starts, which matters for recent trade snapshots.

The runner saves each result at `candles/<run_id>.json` on the Wirelog repository’s public `archive` branch. Anyone can read the archived chart, including its coin and selected time. The Pages interface checks repository membership at sign-in. Refreshing the tab restores your Wirelog session. Choose **Account → Sign out** to end it.

## Local use

With Node.js 24 on your PATH, run the following once from `candle-viewer` and again after dependency or source updates.

```sh
npm ci
npm run build
```

Launch Wirelog as described in the [project README](../README.md) and open **Candle viewer**. Wirelog starts the Node process when you first open `/candles/` and stops it when Wirelog exits. To use the standalone HTTP service, run `npm start` in `candle-viewer` and open <http://127.0.0.1:3000>. `CANDLE_VIEWER_HOST` and `CANDLE_VIEWER_PORT` set the standalone listener address.

When running the standalone Node server with `NODE_ENV=production`, set a password hash. `CANDLE_VIEWER_PASSWORD_HASH` is a 16-byte salt and a 32-byte scrypt key, encoded as `saltHex:keyHex`; derive the key with Node's `crypto.scrypt(password, saltBytes, 32)` using its defaults. Only the hash belongs in the server’s private environment. No username, database, or plaintext password is stored. An absent or malformed hash stops production startup. Local development can omit it.

Set `CANDLE_VIEWER_SECURE_COOKIE=true` behind HTTPS. Successful sign-in creates an HttpOnly, SameSite=Strict cookie valid for 12 hours. Restarting the viewer invalidates sessions. Password checks are limited to ten attempts per minute across the viewer and at most two concurrent scrypt calls. `/healthz`, `/login`, and the login stylesheet are public; candle APIs and the chart require a session. Expired sessions return to the login form.

## Using the viewer

Enter a coin, Gregorian date, and time in UTC+03:30, then choose **1 second**, **10 seconds**, **1 minute**, **5 minutes**, **15 minutes** or **1 hour**. You can enter an exact second. The viewer highlights the candle containing that time and shows 19 candles before it and 20 after it. Hourly candles begin at UTC hour boundaries and are displayed in fixed UTC+03:30, including historical dates. Current candles are marked **Forming** and missing candles stay empty.

**Allow multiple sources** is unchecked by default. The viewer uses one source for the whole window and prefers a source with the selected candle. It checks the usual LBank market first, then CryptoListing.ws for subminute intervals, then Binance Futures and Binance Spot. If none has the selected candle, it uses the first of those sources with any candles. To fill gaps in candles or volume from other sources, check the box and click **Load chart**.

One-second and ten-second candles use LBank spot trades first. Each UTC second includes executions from .000 through .999. The first and last trades set the open and close, the highest and lowest trade prices set the wicks, and volume sums the executed quantity. Trades with identical timestamps retain exchange order. When spot lacks the selected candle, the viewer can use the contract’s recent futures trades.

Ten-second candles start at the second you select and repeat every ten seconds in both directions. Selecting `06:31:08` gives candle starts at `06:30:58`, `06:31:08`, `06:31:18`, and so on. A trade at `06:31:08.000` belongs to the selected candle. A trade at `06:31:18.000` belongs to the next one. One trade is enough to show a candle. A period without any available trades stays empty.

For missing one-second or ten-second candles, the viewer first checks the [CryptoListing.ws announcement archive](https://cryptolisting.ws/latest-listings/) for a matching ticker and time. At every chart interval, it checks Binance USDⓈ-M Futures for remaining gaps, then Binance Spot for any still empty. It uses the matching USDT pair and keeps each candle's prices and volume on one market. The chart and table identify the venue. For bundled LBank futures, reference prices and quantities are converted to the displayed bundle size. Intervals without data stay empty.

LBank intervals of one minute or longer prefer futures. A valid futures response that lacks the selected candle triggers a spot lookup. If LBank reports a spot open outside the high–low range, the chart wick is extended to include it. The table and API keep the reported prices. Bundled futures show native contract prices and their multiplier, for example `BABYDOGE` → `1000000BABYDOGEUSDT`.

## Volume

The histogram shows traded quantity for each displayed candle. Hover over the chart or read the Volume column for the exchange's decimal value. A reported zero stays zero. A dash means the quantity is unavailable.

With **Allow multiple sources** off, volume comes from the same feed as the candle. With it on, a missing quantity triggers a lookup for the same instrument, exchange, market and time bucket first. If that still leaves a gap, the viewer can use volume from another market for that coin and interval. The hover readout and table name the fallback source. A volume lookup preserves the candle's prices.

### Fixed range volume profile

Choose **Fixed range volume profile**, then click the first and last candles on the price chart. Both endpoints are included. You can also set or adjust them with **From** and **To**. The profile stays anchored as you pan and zoom. **Rows** changes its price resolution. **Clear profile** removes it, and loading another candle window resets it.

Each horizontal bar estimates the volume in a price band by spreading each candle’s reported quantity evenly between its low and high. Blue shows estimated buying volume from candles that closed at or above their open. Pink shows estimated selling volume from candles that closed lower. The white line marks the point of control (POC), the midpoint of the highest-volume band. Green marks the value area high (VAH) and red marks the value area low (VAL). All three lines span the price chart, with labels and prices on the right axis. The value area expands from the POC in whole bands toward a 70% volume target. The readout shows how many selected intervals have reported volume. In multiple-source mode the profile uses the same quantities and sources as the Volume column.

The numbers on each profile row show the estimated up and down volumes for that price band. Narrow bars use ↑ and ↓ labels beside the bar, or Σ for the total when only one value fits. Hover over a price band inside the selected range to see its label when rows are close together.

## Money Flow Index (MFI)

The MFI pane shows the 14-period MFI on a 0–100 scale with guides at 20 and 80. Hover over a candle or read its table row for the value. MFI uses typical price, the average of high, low and close, weighted by reported volume. It compares each typical price with the previous candle and reports positive flow as a percentage of total directional flow over 14 intervals.

A reading needs 15 consecutive candles from the same source and market. The viewer fetches up to 14 earlier candles for the first visible reading. A gap, a partial candle or a change of source restarts the lookback. The chart shows a dash when history is insufficient or the entire period has zero directional flow. MFI uses volume from the price candle's market. A volume taken from another market can appear in the histogram while MFI stays unavailable. A forming candle's reading can change until it closes.

### Calculate MFI from the command line

After `npm run build`, run this command from the `candle-viewer` directory to get the last MFI that had closed by **10:11:08 UTC+03:30** on June 1, 2024:

```sh
npm run --silent mfi -- BTC 2024-06-01T10:11:08 1m --as-of
```

In this example, `--as-of` uses the 10:10 candle, which closed at 10:11. Omit the flag for the candle selected by the viewer, which starts at 10:11 and includes trades through its close. The interval defaults to `1m` and accepts every chart interval. At `10s`, the entered second anchors the buckets, so the last closed bucket in this example starts at 10:10:58.

The command reads public market data directly and writes JSON to standard output. Use `--source-mode single` to apply the single-source setting from the viewer. The result includes `volume`, the numeric `mfi`, `period`, candle start `targetTime` in UTC Unix seconds, `source` and `candleStatus`. An unavailable reading returns `mfi: null` and `available: false`. Invalid input or an upstream failure exits with an error.

From a Node.js script in the `candle-viewer` directory, import the same function.

```js
import { getMfiAt } from "./dist/src/candle-viewer/mfi-cli.js";

const reading = await getMfiAt("BTC", "2024-06-01T10:11:08", "1m", true);
console.log(reading.mfi);
```

If you already have OHLCV data, import `calculateMfi` from `./dist/src/candle-viewer/mfi.js`. Pass an array of Candle Viewer candles from one market in chronological order, with a `null` slot for each missing interval. The function returns an aligned array of MFI values and performs no network requests.

## Local HTTP interface

In the Wirelog panel, prefix these paths with `/candles`. The standalone Node server serves them at its root.

```text
GET /api/candles?coin=BTC&at=2026-11-09T13:49&interval=1h
GET /api/candles?coin=BTC&at=2026-11-09T13:49:27&interval=1s
GET /healthz
```

The optional `interval` parameter accepts `1s`, `10s`, `1m` (default), `5m`, `15m` or `1h`. The response includes `coin`, resolved `symbol`, `market`, `multiplier`, `interval`, `timeZone`, UTC Unix-second `targetTime`/`from`/`to`, `candles`, `missingMinutes`, `targetAvailable`, `fallbackReason`, and `fetchedAt`. The `targetTime` is the selected candle's start. The existing `missingMinutes` field lists the start timestamps of missing candles for each interval. Each candle contains `time`, decimal-string `open`/`high`/`low`/`close`, `volume` as a decimal string or `null`, and `complete`. A recovered volume carries `volumeSource`. A volume from another market also carries `volumeProxy: true`.

`mfi.period` is 14. `mfi.points` contains one `{ time, value }` entry per displayed interval. Each value is a number from 0 to 100 or `null`.

The optional `sourceMode` parameter accepts `multiple` (default) or `single`. At every interval, `candles`, `missingMinutes`, and `targetAvailable` describe the LBank candles included in the response. When other sources supply candles, `references` lists each provider, venue, symbol, URL and its candles. Each missing timestamp appears at most once across these groups. In single-source mode, a selected reference supplies the entire result in its native units through one entry in `references`, with `market: null`. For compatibility, subminute responses also expose a selected CryptoListing.ws archive in `reference`. In multiple-source mode this includes a matching archive even when it supplies no candles. If LBank fails and another source supplies candles, the response includes `lbankUnavailable: true` and `market: null`.

Invalid input returns HTTP 400. An unrecovered upstream error returns 502 or 504. Partial or empty history returns 200 and identifies missing candles. `/healthz` checks the running HTTP server without calling upstream providers. Static files are served from a fixed whitelist. The viewer exposes only its own HTTP endpoints.

## Loading behavior

Every load displays a 40-candle window. For historical LBank spot seconds the viewer pages through trades from the start of the window. Some LBank spot pairs expose only a recent snapshot. LBank futures expose their latest 50 trades with whole-second timestamps. A busy market can exhaust that history within seconds. The one-second view omits truncated seconds. In the ten-second view, a candle marked **Partial** contains only the trades available from that source. Its API record includes `partial: true`. Contract metadata is cached for five minutes, with concurrent lookups shared. Candle data is fetched fresh. Local requests allow up to 90 seconds for candle history and the MFI lookback. Hosted requests also wait for a GitHub Actions runner.

## Upstream APIs

| Purpose | Endpoint | Boundary |
| --- | --- | --- |
| Futures contracts | `POST https://uuapi.lbank.com/cfd/agg/v1/instrument` | JSON `{"ProductGroup":"SwapU"}` |
| Futures candles | `GET https://uuapi.lbank.com/cfd/query/v1.0/KLinelst` | `startDatetime` is the last candle's start in seconds (inclusive). `count` is 40 for the chart, 14 for its MFI lookback or 15 for an as-of query. Uses `type=1m`, `5m`, `15m` or `1h` and `isUsd=1`. |
| Spot candles | `GET https://www.lbank.com/lbk-api/spot-market-center/klines` | `to` is the last candle's end in milliseconds (exclusive). `size` follows the same counts as futures. Uses `interval=1m`, `5m`, `15m` or `1h`. |
| Spot trades | `GET https://api.lbank.info/v2/supplement/trades.do` | Millisecond cursor; up to eight 500-trade pages per window |
| Recent spot trades | `GET https://www.lbank.com/lbk-api/spot-market-center/trade/list` | Fallback for spot pairs unavailable through the historical API |
| Recent futures trades | `wss://uuws.lbank.com/ws/v3` | Public deal snapshot for one contract, topic 4 |
| Binance Spot candles | `GET https://data-api.binance.vision/api/v3/klines` | Uses one-second candles with trades to build ten-second candles. Other intervals use their native candles. |
| Binance Futures candles | `GET https://fapi.binance.com/fapi/v1/klines` | Native one-minute, five-minute, fifteen-minute and hourly candles |
| Binance Futures trades | `GET https://fapi.binance.com/fapi/v1/aggTrades` | Builds one-second and ten-second candles from timestamped trades. Binance limits these queries to the [past 48 hours](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data#compressedaggregate-trades-list). |

LBank futures calls send public headers `source: 4` and `versionFlage: true`. These market data APIs require no browser, API key, login or cookies.

## Verification

```sh
npm run typecheck
npm test
npm run test:live
```

The last command is an opt-in live, read-only check for BTC futures, QTUM spot fallback, bundled BABYDOGE futures, and BTC history predating its futures listing. Synthetic tests cover UTC+03:30 conversion, API boundaries, symbol resolution, fallback, missing and unfinished candles, malformed data, tiny prices, caching, and the HTTP interface.

Charts use [TradingView Lightweight Charts](https://tradingview.github.io/lightweight-charts/) under Apache-2.0 with its attribution retained. Market data is provided by LBank; this is an independent viewer.
