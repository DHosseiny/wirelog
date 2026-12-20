import json
import os
import threading
import time
from pathlib import Path

from google.auth.transport.requests import AuthorizedSession, Request
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import Flow

from .sources.base import HEADERS


SCOPE = ["https://www.googleapis.com/auth/drive.file"]
DRIVE = "https://www.googleapis.com/drive/v3/files"
SHEETS = "https://sheets.googleapis.com/v4/spreadsheets"


def save_private(path, data):
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        json.dump(data, file)
    os.replace(tmp, path)


class GoogleSheets:
    def __init__(self, root):
        self.client_file = root / "google-client.json"
        self.token_file = root / "google-token.json"
        self.lock = threading.Lock()
        self.pending = {}

    def client_path(self):
        return Path(os.environ.get("WIRELOG_GOOGLE_CLIENT", self.client_file))

    def status(self):
        return {"configured": self.client_path().is_file(), "connected": self.token_file.is_file()}

    def configure(self, config):
        installed = config.get("installed", {}) if isinstance(config, dict) else {}
        if (not installed.get("client_id", "").endswith(".apps.googleusercontent.com")
                or not installed.get("client_secret")):
            raise ValueError("Choose the Desktop app client JSON downloaded from Google Cloud.")
        safe = {"client_id": installed["client_id"], "client_secret": installed["client_secret"],
                "auth_uri": "https://accounts.google.com/o/oauth2/auth",
                "token_uri": "https://oauth2.googleapis.com/token", "redirect_uris": ["http://localhost"]}
        with self.lock:
            save_private(self.client_file, {"installed": safe})

    def authorize(self, redirect):
        with self.lock:
            if not self.client_path().is_file():
                raise ValueError("Upload your Google Desktop app client JSON first.")
            flow = Flow.from_client_secrets_file(str(self.client_path()), scopes=SCOPE,
                        redirect_uri=redirect, autogenerate_code_verifier=True)
            url, state = flow.authorization_url(access_type="offline", prompt="consent")
            self.pending = {state: (flow, time.monotonic())}
            return url

    def callback(self, state, code):
        with self.lock:
            entry = self.pending.pop(state, None)
            if not entry or time.monotonic() - entry[1] > 600:
                raise ValueError("The Google sign-in expired. Start Connect Google again.")
            flow = entry[0]
            flow.fetch_token(code=code, timeout=30)
            token = flow.credentials
            if not token.refresh_token:
                raise ValueError("Google did not grant offline access. Connect Google again.")
            save_private(self.token_file, json.loads(token.to_json()))

    def export(self, store, jid):
        credentials = Credentials.from_authorized_user_file(str(self.token_file), SCOPE)
        if not credentials.valid:
            credentials.refresh(Request())
            with self.lock:
                save_private(self.token_file, json.loads(credentials.to_json()))
        with AuthorizedSession(credentials) as session:
            self._write(session, store, jid)

    @staticmethod
    def _write(session, store, jid):
        def call(method, url, **kwargs):
            res = session.request(method, url, timeout=(10, 60), **kwargs)
            if not res.ok:
                try:
                    message = res.json()["error"]["message"]
                except (KeyError, ValueError, TypeError):
                    message = res.reason
                raise RuntimeError(f"Google Sheets returned {res.status_code}: {message}")
            return res.json()

        job = store.get(jid)
        row_count = job["result_count"]
        sid = job["sheet_id"]
        if not sid:
            query = f"trashed=false and appProperties has {{ key='wirelog_job' and value='{jid}' }}"
            found = call("GET", DRIVE, params={"q": query, "fields": "files(id)", "pageSize": 2})["files"]
            if len(found) > 1:
                raise RuntimeError("Two Google Sheets already carry this job ID. Check Google Drive.")
            if found:
                sid = found[0]["id"]
            elif job["creating"]:
                raise RuntimeError("Google has not confirmed creation of this Sheet. Retry export after it appears in Drive.")
            else:
                store.update(jid, creating=1)
                response = session.post(DRIVE, params={"fields": "id"}, timeout=(10, 60),
                    json={"name": f"Wirelog · {row_count} posts · {jid[:8]}",
                          "mimeType": "application/vnd.google-apps.spreadsheet", "appProperties": {"wirelog_job": jid}})
                if 400 <= response.status_code < 500:
                    store.update(jid, creating=0)
                if not response.ok:
                    raise RuntimeError(f"Google Drive could not create the Sheet ({response.status_code}): {response.text[:400]}")
                sid = response.json()["id"]
            store.update(jid, sheet_id=sid, creating=0)
        base = f"{SHEETS}/{sid}"
        info = call("GET", base, params={"fields": "sheets(properties(sheetId,title))"})
        props = info["sheets"][0]["properties"]
        tab = props["sheetId"]
        call("POST", base + ":batchUpdate", json={"requests": [
            # Sheets accepts this named zone. Each post cell carries its own fixed offset.
            {"updateSpreadsheetProperties": {"properties": {"timeZone": "Asia/Tehran"}, "fields": "timeZone"}},
            {"updateSheetProperties": {"properties": {"sheetId": tab, "title": "Posts", "gridProperties": {
                "rowCount": max(2, row_count + 1), "columnCount": len(HEADERS), "frozenRowCount": 1}},
                "fields": "title,gridProperties(rowCount,columnCount,frozenRowCount)"}},
            {"repeatCell": {"range": {"sheetId": tab,"startRowIndex": 0,"endRowIndex": 1},
                "cell": {"userEnteredFormat": {"textFormat": {"bold": True}, "backgroundColor": {"red": .77, "green": .92,"blue": .87}}},
                "fields": "userEnteredFormat"}},
            {"updateDimensionProperties": {"range": {"sheetId": tab, "dimension": "COLUMNS","startIndex": 0,"endIndex": 1},
                "properties": {"pixelSize": 550},"fields": "pixelSize"}}]})

        def write(start, rows):
            # RAW preserves source text beginning with '=' and long numeric publisher IDs.
            call("PUT", base + f"/values/Posts!A{start}:I{start+len(rows)-1}",
                 params={"valueInputOption": "RAW"}, json={"values": rows})

        batch, size, start = [HEADERS], 256, 1
        for offset in range(0, row_count, 250):
            notes = []
            for index, saved_row in enumerate(store.rows(jid, offset, 250), start=offset + 1):
                if len(saved_row) > 11 and saved_row[11]:
                    notes.append({"repeatCell": {
                        "range": {"sheetId": tab, "startRowIndex": index, "endRowIndex": index + 1,
                                  "startColumnIndex": 0, "endColumnIndex": 1},
                        "cell": {"note": saved_row[11]}, "fields": "note",
                    }})
                row = saved_row[:len(HEADERS)]  # Omit optional history-only metadata.
                if any(isinstance(v, str) and len(v) > 50_000 for v in row):
                    raise ValueError(f"Post {row[6]} exceeds the Google Sheets cell limit. Its full text is saved locally.")
                row_size = len(json.dumps(row, ensure_ascii=False).encode("utf-8"))
                if batch and (size + row_size > 1_500_000 or len(batch) >= 500):
                    write(start, batch)
                    start += len(batch)
                    batch, size = [], 0
                batch.append(["" if v is None else v for v in row])
                size += row_size
            if notes:
                call("POST", base + ":batchUpdate", json={"requests": notes})
        if batch:
            write(start, batch)
