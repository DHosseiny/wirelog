import re
from datetime import datetime
from types import SimpleNamespace

import pytest

from news_panel.google_sheets import DRIVE, SHEETS, GoogleSheets
from news_panel.sources.base import Post
from news_panel.store import Store
from news_panel.worker import Worker


@pytest.mark.parametrize(("published", "expected"), [
    ("2026-12-01T20:30:00.001+00:00", "2026-12-02T00:00:00.001+03:30"),
    # Tehran formerly observed daylight saving time in July; Wirelog uses a fixed offset.
    ("2021-07-14T12:05:08.987+00:00", "2021-07-14T15:35:08.987+03:30"),
])
def test_web_and_sheet_cell_time_preserves_the_publication_instant(published, expected):
    instant = datetime.fromisoformat(published)
    epoch_ms = int(instant.timestamp()) * 1_000 + instant.microsecond // 1_000
    post = Post("tree", "1", epoch_ms, "Text", "https://example.org/1", raw={"time": epoch_ms})
    cell = post.cells()[1]
    assert cell == expected and datetime.fromisoformat(cell) == instant
    assert post.timestamp == epoch_ms and post.raw == {"time": epoch_ms}


class Reply:
    status_code, ok = 200, True

    def __init__(self, data):
        self.data = data

    def json(self):
        return self.data


class SimulatedGoogle:
    """Keep the remote writes, then lose the first create and update responses."""

    def __init__(self):
        self.creations = []
        self.writes = []
        self.cells = {}
        self.grid = {}
        self.notes = []
        self.sheet_id = "same-native-sheet"

    def post(self, url, json, **kwargs):
        assert url == DRIVE
        self.creations.append(json)
        if len(self.creations) == 1:
            raise TimeoutError("lost confirmation of successful create")
        raise AssertionError("export attempted to create a duplicate Sheet")

    def request(self, method, url, **kwargs):
        if (method, url) == ("GET", DRIVE):
            assert "wirelog_job" in kwargs["params"]["q"]
            return Reply({"files": [{"id": self.sheet_id}] if self.creations else []})
        base = f"{SHEETS}/{self.sheet_id}"
        if (method, url) == ("GET", base):
            return Reply({"sheets": [{"properties": {"sheetId": 10, "title": "Posts"}}]})
        if (method, url) == ("POST", base + ":batchUpdate"):
            requests = kwargs["json"]["requests"]
            if all("repeatCell" in item and item["repeatCell"]["fields"] == "note" for item in requests):
                self.notes.extend(item["repeatCell"] for item in requests)
                return Reply({})
            assert {"updateSpreadsheetProperties": {
                "properties": {"timeZone": "Asia/Tehran"}, "fields": "timeZone"
            }} in kwargs["json"]["requests"]
            self.grid = next(req["updateSheetProperties"]["properties"]["gridProperties"]
                             for req in kwargs["json"]["requests"] if "updateSheetProperties" in req)
            return Reply({})
        assert method == "PUT" and kwargs["params"] == {"valueInputOption": "RAW"}
        match = re.fullmatch(re.escape(base) + r"/values/Posts!A(\d+):I(\d+)", url)
        assert match
        values = kwargs["json"]["values"]
        start, stop = map(int, match.groups())
        assert stop - start + 1 == len(values)
        self.writes.append(url)
        self.cells.update({start + i: row for i, row in enumerate(values)})
        if len(self.writes) == 1:
            raise TimeoutError("lost confirmation of successful cell update")
        return Reply({})

    def status(self):
        return {"configured": True, "connected": True}

    def export(self, store, jid):
        GoogleSheets._write(self, store, jid)


def test_export_retries_reuse_one_spreadsheet_and_write_literal_values(tmp_path):
    sheets = SimulatedGoogle()
    native_id = "0012345678901234567890"
    text = '=HYPERLINK("https://example.org")'

    def stream(filters, cutoff, http):
        row = Post(channel="tree", native_id=native_id, timestamp=cutoff, text=text,
                   link="https://example.org/post", important=False, tickers=("BTC", "ETH"),
                   source_link="https://example.org/original", source_timestamp=cutoff - 10_000,
                   raw={"nativeText": text, "id": native_id})
        yield "main", iter([[row]])

    store = Store(tmp_path)
    jid = store.create(1, {"tree": ["all"]})
    worker = Worker(store, sheets, {"tree": SimpleNamespace(streams=stream)})
    waits = []
    worker.delay = waits.append
    worker.process(store.claim())
    job = store.get(jid)
    assert job["status"] == "completed" and job["sheet_id"] == sheets.sheet_id and not job["creating"]
    assert waits == [2, 4]
    assert len(sheets.creations) == 1 and sheets.creations[0]["appProperties"] == {"wirelog_job": jid}
    assert len(sheets.writes) == 2 and len(set(sheets.writes)) == 1
    assert sheets.cells[1] == [
        "Post text", "Post timestamp (UTC+03:30)", "Post source channel", "Post link", "Post source link",
        "isImportant", "Post ID", "Original publisher", "Asset tickers",
    ]
    assert list(sheets.cells) == [1, 2]
    row = store.rows(jid, 0, 1)[0]
    assert row[9] == job["created"] - 10_000
    assert sheets.cells[2] == row[:9] and row[0] == text and row[6] == native_id
    assert row[5] is False and row[8] == "BTC, ETH"


@pytest.mark.parametrize("count", [0, 251])
def test_date_range_exports_every_saved_post_and_handles_empty_days(tmp_path, count):
    store = Store(tmp_path)
    filters = {"tree": ["crypto"]}
    jid = store.create(None, filters, "2026-01-01", "2026-01-01")
    posts = [Post("tree", str(i), 1767258000000 - i, f"Post {i}", f"https://example.org/{i}", raw={"id": i})
             for i in range(count)]
    store.save_results(jid, filters, posts)
    sheets = SimulatedGoogle()
    with pytest.raises(TimeoutError):  # Simulated lost creation response
        sheets.export(store, jid)
    with pytest.raises(TimeoutError):  # Simulated lost first write response
        sheets.export(store, jid)
    sheets.export(store, jid)
    assert sheets.creations[0]["name"] == f"Wirelog · {count} posts · {jid[:8]}"
    assert sheets.grid["rowCount"] == max(2, count + 1)
    assert sheets.cells[1][0] == "Post text" and len(sheets.cells) == count + 1
    assert [sheets.cells[i + 2][6] for i in range(count)] == [post.native_id for post in posts]


def test_repost_explanation_is_a_note_on_the_correct_text_cell_after_paging(tmp_path):
    store = Store(tmp_path)
    filters = {"tree": ["crypto"]}
    jid = store.create(251, filters)
    posts = [Post("tree", str(i), 1767258000000 - i, f"Story {i}", f"https://example.org/{i}")
             for i in range(251)]
    posts[-1].repost_note = "Repost kept because the original is unavailable."
    store.save_results(jid, filters, posts)
    sheets = SimulatedGoogle()
    store.update(jid, sheet_id=sheets.sheet_id)
    sheets.writes.append("prior write")
    sheets.export(store, jid)
    assert sheets.cells[252] == ["" if v is None else v for v in posts[-1].cells()]
    assert sheets.notes == [{
        "range": {"sheetId": 10, "startRowIndex": 251, "endRowIndex": 252,
                  "startColumnIndex": 0, "endColumnIndex": 1},
        "cell": {"note": posts[-1].repost_note}, "fields": "note",
    }]
