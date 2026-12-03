# Wirelog

Wirelog collects the latest N posts or every post in a date range across the sources and publisher filters you choose. Both dates are included, using fixed UTC+03:30. When the end date is today, collection stops at the time you start the job. Each run keeps its history entry, nine-column web table, raw UTF-8 text file per source, and native Google Sheet. Results are ordered newest first. An empty date range produces a Google Sheet with the column headers.

## Candle viewer

Open **Candle viewer** to chart price, volume and the 14-period Money Flow Index using fixed UTC+03:30. On GitHub Pages, connect through **GitHub access** and choose **Load chart**. GitHub Actions fetches the candles and saves the result in Wirelog’s private archive.

For local use, install Node.js 24, then run `npm ci` and `npm run build` in `candle-viewer` before opening the viewer in the panel. [Intervals, sources and MFI command-line usage](candle-viewer/README.md)

## Run locally

Enter the website password to open the [hosted Wirelog panel](https://dhosseiny.github.io/wirelog/) or candle viewer. Then open **GitHub access** to connect a fine-grained token for starting reports and viewing private results. Select **Actions: Read and write** and **Contents: Read-only** on the project and archive repositories. The panel holds the GitHub token in memory for the current tab.

GitHub Pages serves the sign-in form and an encrypted copy of each build. The password service verifies the password before releasing that build's key. Its runtime secrets are `WIRELOG_PASSWORD` and `WIRELOG_GATE_KEY`. The Pages workflow uses the same random 32-byte base64url key as an Actions secret and reads the service origin from the repository variable `WIRELOG_GATE_ORIGIN`. When changing access, rotate the password and key on the service, update the key on GitHub, and republish Pages to invalidate previous build access for the new version.

Use **New job** to choose publishers, filters, and a count or date range. **Job history** shows progress, failure reasons, saved rows, Google Sheets, and the raw publisher files. The archive is private and persists independently of workflow logs. Only the repository owner can start report builds. Closing the panel leaves a submitted report running.

The `Publish Wirelog` workflow tests and builds the Pages site when `main` changes. The separate `Generate Wirelog report` workflow runs on demand. Hosted exports use the `WIRELOG_GOOGLE_TOKEN` Actions secret (an authorized-user JSON with the `drive.file` scope). The report workflow writes to the private sibling repository `wirelog-archive`. Its GitHub App needs Contents write access only to that repository, with the app ID in `WIRELOG_APP_ID` and the private key in the `WIRELOG_APP_PRIVATE_KEY` secret. A repository-scoped `WIRELOG_ARCHIVE_TOKEN` secret also works.

### Start the local service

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
