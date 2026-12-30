# Wirelog

Wirelog collects the latest N posts or every post in a date range across the sources and publisher filters you choose. Both dates are included, using fixed UTC+03:30. When the end date is today, collection stops at the time you start the job. Each run keeps its history entry, web table, raw UTF-8 text file per source, and native Google Sheet. Results are ordered newest first. An empty date range produces a Google Sheet with the column headers.

New jobs skip posts whose **Original publisher** names another Wirelog source (Tree News, BlockBeats, Odaily or Bitget). For example, a Bitget post credited to `Odaily星球日报` is skipped even in a Bitget-only job. A channel’s own posts and posts without a publisher credit remain eligible. Skipped posts count as examined and do not use up the requested number of results.

Open a job in **Job history** to see the **Time interval** between each post and its original source in the Messages table. Intervals under a minute appear in seconds (`0.494s` or `45s`). Longer intervals include minutes and seconds (`1m 0s` or `2m 5s`). Hover over the interval to see the source time. A dash means the publication time is unavailable.

Wirelog can read timestamps from X/Twitter posts, Discord messages, Truth Social posts and Tree News preview links, including in older jobs. New jobs also save source times supplied by Bitget or found by matching the source link to another post in the same job. The Google Sheet keeps its original nine columns.

## Listing signals

**Listing Signals** opens with the last successful query. The hosted panel reads the shared GitHub archive. The local panel restores the last query saved in your browser.

Open **Listing Signals**, enter a count (default **20**), and choose an exchange and a **Signal type**. The default is **Listings**. Choose **Delistings** for removals or **All** for both, newest first. Wirelog reads [Coin Listing](https://t.me/s/coin_listing) alongside [New Listings Feed](https://t.me/s/NewListingsFeed) and [Delistings Feed](https://t.me/s/DelistingsFeed).

When multiple posts report the same ticker on the same exchange, Wirelog keeps the earliest Telegram post for that signal type, market and UTC date of the Telegram post. Ticker matching ignores case. If the publication times tie, Wirelog prefers the dedicated listing or delisting feed. Wirelog checks each ticker separately before counting posts, so a later report can still contribute its other tickers in their original positions.

**Ticker count** defaults to **All**. Choose **Single ticker** for headlines naming one coin or **Multi ticker** for headlines naming two or more distinct coins. Changing a filter updates the current rows immediately. **Load signals** shows the cached rows for that combination of filters and checks Telegram for newer posts. Wirelog skips posts without usable charts and searches older posts until it reaches the requested count or runs out of history. Once it reaches the end, repeat loads show the available rows immediately and check for new posts in the background.

**Ticker position** applies to multi-ticker posts. Choose **1 & 2** (default) for the first two distinct coins in headline order, a number for that position alone, or **All** for every coin. For example, choosing **2** for $AHT and $CVC shows only **#2 CVC**. Single-ticker posts are unchanged. **Signal count** counts posts. Each selected coin with a chart gets its own row and contributes separately to the calculations. Missing positions and coins without charts are skipped without renumbering.

Choose **non-upbit** under **Exchange** to include every supported exchange except Upbit. This applies to both listings and delistings.

Choosing **Coinbase** reveals a **Market** filter. **All** includes spot and futures listings, roadmap additions and spot and futures delistings. **Roadmap** includes only roadmap additions, which count as listings.

Wirelog also recognizes Bithumb spot listings, Binance spot, futures and Alpha 2.0, Upbit spot, and Robinhood asset additions. Each row keeps the full message. A dash in the Market column means the headline leaves the market unspecified.

**Include signals without CryptoListing.ws charts** is checked by default. For each selected ticker, Wirelog uses the published chart when available. Otherwise, it tries to generate one with [Candle viewer](#candle-viewer), including for older listings and delistings. Uncheck the box to show only published charts. This also hides Coinbase rows. Choose **Load signals** to fill the requested count with the current setting.

Generated charts require price history on both sides of the signal start. Wirelog looks for trades first, then 1-second, 10-second and 1-minute candles. At equal resolution it prefers LBank, then CryptoListing.ws, then Binance, with futures preferred over spot on the same exchange. Each chart shows its source and pair and uses that market for both price and volume. When the start time is unavailable, the generated chart marks the Telegram post time. Candle highs and lows have no exact peak time and do not contribute to peak-time medians. A delay shorter than the available resolution cannot supply an entry price.

Listing Signals skips tickers with only 1-minute candles and checks older posts to fill the requested count. Charts with trades or shorter candles remain eligible even when they also contain 1-minute candles. This applies to published and generated charts, including saved charts.

Wirelog saves the price histories for published CryptoListing.ws charts, Candle Viewer charts and LBank comparisons under `signal-charts/` in its local data folder or on the hosted archive branch. Choose **Load signals** once for an older saved query to add its published histories. Later lookups reuse completed histories and recheck live or incomplete data.

After a successful load, Wirelog saves the latest Signals table, filters, calculation settings and refresh positions in your browser. It saves each complete price history at its original resolution, including the full 24 hours of LBank data plus the entry delay. The hosted panel still requires sign-in and checks for newer results.

Once calculations finish, Wirelog also saves all six interactive portfolio charts, peak summaries and row metrics. Reopening the same table with the same settings restores every chart point and trade count without reading the price histories again. If a history is still being collected, Wirelog labels the saved charts as a preview while it checks for updates.

Changing filters reuses each coin’s returns, take-profit results and trailing stops. Wirelog combines them for the visible rows and keeps downloads in progress for coins that still match. The browser remembers the latest calculation window for each price history. Changing the entry delay or duration requires new calculations. A replaced price file affects only the results that use it.

Large tables show the first 40 rows immediately and add more as you scroll. Charts and peak summaries use the entire filtered selection, including rows you haven’t scrolled to yet. **Preliminary** charts update as price histories arrive. If a download fails, choose **Retry failed downloads** above the affected chart. This retries only the failed price files for that comparison.

The local panel and each hosted repository have separate caches. If browser storage is full, disabled or cleared, Wirelog downloads missing data as needed.

For **Coin Listing**, **Signal start** shows the earlier of the linked announcement’s original publication time and the Telegram post time. The source appears below the time. Wirelog reuses a saved publication time for the same announcement URL when a lookup fails. If it cannot verify a publication time, it uses Telegram. The local app keeps verified times in `signal-charts/announcement-times.sqlite3`.

The export keeps the announcement time in `announcement_at` and the selected start in `start_at`. An independent feed detection can still appear in `detected_at` without changing the start.

For **New Listings Feed** and **Delistings Feed**, the start is the **Detected time** (`detected_at`). Wirelog reads **Detected** from the linked listing page and checks the public New Listings Feed records for Upbit. If the feed provides no time, Wirelog uses a matching CryptoListing.ws detection when available and labels its source. A dash means neither source provided a confirmed match. **Message timestamp** keeps the original Telegram publication time for sorting and matching. All table times use UTC+03:30.

Generated and published charts use the signal start as time zero for entry delays, peak times and returns. Wirelog keeps trades and candles at their original times and calculates the starting price from the latest trade or completed close at or before that instant. If price history does not cover both sides of the start, the metrics are unavailable.

**Latest trade time** shows the announced trading start for the row’s ticker and market. **Previous trade times** lists the published times it replaced. Both use UTC+03:30. **From** marks the earliest possible opening when the exchange says “on or after.” **Time pending** means the announced start is awaiting a time. A dash means no confirmed time was found.

The **Currency** column shows the quote currencies for the row’s ticker, such as **KRW, BTC, USDT**. Wirelog checks the message first and then the linked announcement. A dash means it could not confirm a currency.

Scroll right to see the starting price, retrace, four peak measurements and three returns. If the chart has no price update during a period, Wirelog marks its metrics unavailable and excludes its peak time from the medians. A later period with price data can still contribute. Candles with zero volume do not count as price updates.

The **RITUAL listing on Upbit** stays in the table with its own metrics and chart. Wirelog excludes this outlier from peak summaries, profit averages, trade counts and profit charts. The RITUAL listing on Bithumb still counts.

**Total best peak time** above the table is the median time from the chart's starting marker to the peak across the four Peak columns. The **10 s**, **1 min**, **1 h** and **24 h** summaries each count signals with a known peak time for that period. The summaries update as chart data downloads and when you change any filter. A chart can contribute even if its visual fails to render. The overall median counts each distinct peak time once per signal, even when several columns show the same peak.

**Trade delay (ms)** sets the earliest possible entry after the signal start and defaults to **500**. Both the main and LBank calculations enter at the first recorded trade at or after that delay. When trades share a timestamp, the first one in the feed sets the entry price. A signal with only candles or no qualifying trade keeps its price chart and table metrics but contributes no simulated returns. Some histories retain individual trades only near the start of the signal. Changing the delay recalculates returns from those recorded trades.

Peak times stay relative to the signal start. For a 500 ms delay, a first qualifying trade at 5.8 seconds and a median peak at 17 seconds, Wirelog measures the return from that trade to the latest trade or completed close available at 17 seconds. An earlier peak cannot earn a return before the entry. A positive holding time requires a price update after entry. A later observation at the same price counts as a 0% return. Wirelog weights each priced trade equally, with long returns for listings and short returns for delistings. These simulated returns exclude fees and slippage.

Each profit chart has an **LBank only** comparison directly below it. The comparison uses LBank spot or futures trades for entries. Trades and completed 1-second candles supply exits, highs and lows. Wirelog checks LBank even when the main chart uses another exchange. Coins without usable LBank data stay in the table and are excluded from the comparison and its counts. Choose **Load signals** to check rows saved before this feature was added.

**Retry incomplete LBank history** checks only unfinished LBank histories in the saved table. It skips the news feeds and primary charts and keeps the full duration and entry delay from the saved lookup. **Load signals** also checks for new posts. Wirelog remembers a confirmed absence of usable LBank trades for that coin and signal time. A later listing or a corrected signal time gets a separate check. Temporary failures and uncertain results remain eligible for retry.

The two charts in each pair share the same controls. A delay below 1,000 ms requires trades with millisecond timestamps. A 1-minute trailing interval groups the fine LBank data into minutes. Set the delay and duration before choosing **Load signals**. Wirelog requests LBank history for at least the delay plus the duration. A trade that fills 5.8 seconds after the signal needs 24 hours and 5.8 seconds of history for a full-day hold. If you increase the duration or delay beyond the saved request, use **Load signals** again to extend the history.

On GitHub Pages, large lookups show the table while LBank histories are still being checked. Comparisons marked **Preliminary** use only qualifying histories available so far. The displayed progress counts checks, including markets without usable data. Only the finished lookup replaces the last saved result. If you reload the page, submitting the same request reconnects to the running lookup.

The hosted panel downloads completed histories in groups and reads individual files if a group is unavailable. If a saved CryptoListing.ws file is missing or damaged, the panel tries the original source. Both the main and LBank charts keep their original price resolution.

The browser shows **Preliminary** LBank charts as qualifying price files arrive. Each included trade must cover the selected duration and entry delay, even in a preview. The progress line shows how many rows the browser has checked and when it is calculating returns or stops. If a file fails to load, **Retry failed downloads** fetches just those files from the saved results. It leaves the signal lookup and completed price histories in place.

All three LBank charts use the same set of trades. Each needs an entry, a later update and coverage through the time limit. Spot markets can supply historical trades in pages. Some markets supply only recent snapshots, and a long history can exceed the request budget. Wirelog excludes short histories from the entire comparison, even if a target or stop was reached early. It never fills gaps with wider candles or another exchange. On the exit-time chart, each second uses the latest available LBank price, starting with the entry price until the first update.

**Trade duration (min)** sets the time limit for all three profit chart pairs, measured from delayed entry. Enter 1 to 1,440 whole minutes. The default is 20. Changing the duration recalculates the charts from the loaded data. Each chart excludes signals with no price update during the selected period.

**TP & Trailing SL profit** switches both charts between **Average** (default) and **Median**. Each target or stop uses the percentage returns before fees from trades with a priced exit at that level. Median takes the middle return after sorting, or the average of the two middle returns for an even count. The peak summaries and exit-time chart always use the average return.

**Candle price** can be set independently on the trailing stop and take-profit charts. **Close** uses the latest trade or completed candle close at the end of each interval. **Shadows** includes trades within the interval and the highs and lows of completed candles inside the trade window.

**Profit by trailing stop** tests stop distances from 0% to 50% in one-percentage-point steps. **Interval** defaults to **1 minute**. You can also select **1 second**. Intervals start at the actual entry trade. For an entry 5.8 seconds after the signal, the first two minute closes are 65.8 and 125.8 seconds after the signal start.

**Stop basis** controls what the trailing percentage measures. **Best price** (default) measures the allowed move from the highest selected price for a long or the lowest for a short, starting at the entry price. **Peak profit** activates when the trade first shows a profit and measures the share of the best gain the trade can give back. For a long entered at 100 that reaches 110, a 20% stop is at 88 with **Best price** and 108 with **Peak profit**. Shorts use the gain from a falling price in the same way.

With **Close**, the first close that reaches or crosses the stop exits the trade at that close. At 0%, the first flat or adverse close after activation exits the trade. With **Shadows** (default), a long tests the active stop against the low, then raises it using the high. A short tests the high, then lowers the stop using the low. Because the order of the high and low is unknown, only the close can trigger a newly tightened stop in the same candle. Shadow hits exit at the stop price. Open trades close at the time limit. In the original charts, a trade whose history ends early contributes only at stops it hit.

**Portfolio profit by exit time** compares trades whose price histories cover the selected duration from entry. The main chart keeps shorter histories out of the entire comparison so trades do not drop out near the deadline. After the zero-second baseline, each trade contributes to the equal-weight average once it has a price update. If no history covers the full duration, the chart shows **Partial history** and averages only the trades with a price at each second. A gap means no trade has an exit price at that second.

The table’s 24-hour return is measured from the signal. For a 24-hour hold after a delayed entry, the main chart also uses recorded history beyond that summary. A candle closing after the exit can confirm that history covers the exit, but its price cannot enter the calculation. Hover over the chart or use the arrow keys to see profit, trade count, holding time and the earliest possible exit relative to the signal. For a 500 ms delay and a 1-second hold, each exit is at least 1.5 seconds after its signal.

**Profit by take-profit target** shows the selected return across participating coins at each whole-percent target from 0% to 300%. **Shadows** (default) checks highs for longs and lows for shorts. **Close** checks one-second closes from delayed entry. Each trade exits at its target if reached, or at the latest price available at the time limit. In the original charts, a trade whose history ends early contributes only at targets it reached. Hover over a target or use the arrow keys to see its profit and participating coin count.

When Wirelog needs to calculate charts, it looks for prices in the browser cache, downloads missing histories and refreshes incomplete ones. You can scroll while Wirelog calculates the profit charts below the table. Use the arrow to the left of a message to open that row’s interactive chart. Collapsing the row closes its chart and keeps the data for calculations.

Choose a range or drag across the chart to select and zoom. Click the message text to open the original Telegram post. The **↗** opens the announcement. The three-bar icon opens the coin’s chart on CryptoListing.ws in a new tab. The copy icon copies the full message. Clicking another field copies its value. Click empty space in a signal row to open the candle viewer. It highlights the **1-minute candle** containing the signal start, or the Telegram post time if the start is unknown. Return to Listing Signals to see the loaded table again. On GitHub Pages, each signal lookup runs in GitHub Actions and saves its result under `signals/` on the public archive branch.

## Candle viewer

Open **Candle viewer** to chart price, volume and the 14-period Money Flow Index using fixed UTC+03:30. On GitHub Pages, sign in and choose **Load chart**. GitHub Actions saves the chart in the [public results branch](https://github.com/DHosseiny/wirelog/tree/archive/candles).

For local use, install Node.js 24, then run `npm ci` and `npm run build` in `candle-viewer` before opening the viewer in the panel. [Intervals, sources and MFI command-line usage](candle-viewer/README.md)

## Hosted panel

Open the [hosted Wirelog panel](https://dhosseiny.github.io/wirelog/) and choose **Sign in with GitHub**. Authorize the Wirelog GitHub App with the account that owns the repository or has accepted a collaborator invitation. One sign-in opens news, history and candles, including starting and rerunning jobs. Refreshing the tab restores the session. Use **Account → Sign out** to end it.

The Pages site uses GitHub's authorization code flow with state and PKCE. The access service exchanges the code and checks membership in `DHosseiny/wirelog` before releasing the build key. The browser keeps an encrypted Wirelog session in tab storage for up to eight hours. The GitHub App user credential used for GitHub API calls stays in memory. Configure the GitHub App callback as `https://dhosseiny.github.io/wirelog/` and install the app on Wirelog with Actions write and Contents read. Set `WIRELOG_GITHUB_CLIENT_ID` and `WIRELOG_GITHUB_CLIENT_SECRET` on the access service. The service and Pages workflow share `WIRELOG_GATE_KEY`. The workflow uses `WIRELOG_GATE_ORIGIN` for the service address.

Use **New job** to choose publishers, filters, and a count or date range. **Job history** shows progress, failure reasons, saved rows, Google Sheets, and the raw publisher files. The repository’s public [archive branch](https://github.com/DHosseiny/wirelog/tree/archive) holds the history index, news reports, raw downloads and candle lookups. Anyone can read these files directly on GitHub. Google Sheets keep their existing sharing settings.

The `Publish Wirelog` workflow builds the site from `main`. News and candle workflows use the repository’s built-in `GITHUB_TOKEN` to update `archive`. Hosted Google Sheets exports use the `WIRELOG_GOOGLE_TOKEN` Actions secret with the `drive.file` scope.

## Run locally

Use Python 3.11 or newer. From this directory, create an environment once.

```sh
python -m venv .venv
```

In Windows PowerShell, install and launch with these commands.

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m news_panel
```

On macOS or Linux, use the environment's Python executable.

```sh
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m news_panel
```

Open [the local panel](http://127.0.0.1:8731). Keep the service running while collecting. You can close the browser and reopen Job history later. If the service stops during a job, its history entry shows **Interrupted** on the next launch. **Run again** collects a fresh snapshot with the same settings.

## Connect Google Sheets

Enable the Google Sheets and Google Drive APIs in your Google Cloud project, configure the OAuth consent screen, and create a **Desktop app** OAuth client. For a project in testing, add your account as a test user. Download the client JSON. Open **Google Sheets** in Wirelog, choose that file, and select **Connect Google**. The account grants access to the files the app creates. An external OAuth project left in Testing can require renewed consent after seven days. [Google desktop authorization guide](https://developers.google.com/identity/protocols/oauth2/native-app)

You can collect posts before connecting Google. The job detail immediately serves the local results and raw files. Jobs waiting for Google export automatically after you connect. A failed export can be retried from its job page using the same Sheet.

## Stored results

Wirelog uses the current user's application-data folder. By default this is `%LOCALAPPDATA%\Wirelog` on Windows, `~/Library/Application Support/Wirelog` on macOS, and `~/.local/share/Wirelog` on Linux. Use `python -m news_panel --data-dir PATH` to choose another folder. Keep the same folder across launches. The archive database, raw downloads and Google connection live there.

If a local upgrade saved `launch.json` in the default application-data folder, starting Wirelog normally uses the port and archive recorded there. An explicit `--port` overrides the saved port. Specifying a separate archive with `--data-dir` or `WIRELOG_DATA_DIR` uses port 8731 unless you also specify `--port`.

Each raw file has one native publisher record per line, in the same order as that source's rows in the result. When a publisher supplies a list record and a separate detail, both are retained. Empty files indicate a selected source contributed zero posts to the combined result. The web table and Google Sheet show publication times in fixed UTC+03:30 with millisecond precision, including historical dates. Raw files preserve the original publisher timestamps.

## Tests

In the activated environment, run:

```sh
python -m pip install -r requirements-dev.txt
python -m pytest -q
```

The full suite reads live pages from all four publishers and tests job storage, sorting, retries, and exports. Use `python -m pytest -q -m "not live"` for offline tests.
