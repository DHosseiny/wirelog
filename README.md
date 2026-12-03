# Wirelog

Wirelog collects the latest N posts or every post in a date range across the sources and publisher filters you choose. Both dates are included, using fixed UTC+03:30. When the end date is today, collection stops at the time you start the job. Each run keeps its history entry, nine-column web table, raw UTF-8 text file per source, and native Google Sheet. Results are ordered newest first. An empty date range produces a Google Sheet with the column headers.

## Listing signals

Open **Listing Signals**, enter a count (default **20**), and choose **Load signals**. Wirelog reads the newest matching posts from the [public Telegram feed](https://t.me/s/NewListingsFeed). It uses the Listing Trader bot’s headline rules for Binance spot, futures and Alpha 2.0, Coinbase spot and roadmap, Upbit spot, and Robinhood asset additions. Each row keeps the full message and uses the first ticker. A dash in the Market column means the headline leaves the market unspecified.

Select any cell to open the existing candle viewer at the post’s publication second in UTC+03:30 with **10-second candles**. Return to Listing Signals to see the loaded table again. On GitHub Pages, each signal lookup runs in GitHub Actions and saves its result under `signals/` on the public archive branch.

## Candle viewer

Open **Candle viewer** to chart price, volume and the 14-period Money Flow Index using fixed UTC+03:30. On GitHub Pages, sign in and choose **Load chart**. GitHub Actions saves the chart in the [public results branch](https://github.com/DHosseiny/wirelog/tree/archive/candles).

For local use, install Node.js 24, then run `npm ci` and `npm run build` in `candle-viewer` before opening the viewer in the panel. [Intervals, sources and MFI command-line usage](candle-viewer/README.md)

## Hosted panel

Connect with your own GitHub token to open the [hosted Wirelog panel](https://dhosseiny.github.io/wirelog/). Once you accept a collaborator invitation to `DHosseiny/wirelog`, you can start news jobs and candle lookups, rerun jobs, retry failed exports and download results. GitHub requires repository write access and a token that can run workflows. The owner can select this repository in a fine-grained token with **Actions write**. For collaborators on another person's repository, GitHub documents a classic token with the **repo** scope, which also covers any private repositories that account can access. The panel holds the token in tab memory until you refresh, disconnect or close the tab. [GitHub workflow dispatch permissions](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)

GitHub Pages serves the connection form and an encrypted copy of each build. The access service checks membership with the GitHub API before releasing the build key. The service and the Pages workflow share the random 32-byte secret `WIRELOG_GATE_KEY`. The workflow reads the service origin from the repository variable `WIRELOG_GATE_ORIGIN`.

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
