import sqlite3
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from news_panel.app import create_app
from news_panel.sources.base import DISPLAY_ZONE, Post
from news_panel.store import Store


HEADERS = {"X-Wirelog": "1"}
FILTERS = {"odaily": ["6", "3"]}


@pytest.fixture
def api(tmp_path):
    app = create_app(tmp_path)
    # Leave queued jobs in the archive so requests can be tested without contacting publishers.
    client = TestClient(app, base_url="http://127.0.0.1")
    try:
        yield client, app.state.store
    finally:
        client.close()


@pytest.mark.parametrize("selection", [
    {}, {"start_date": "2024-11-29"}, {"end_date": "2024-12-01"},
    {"start_date": "2024-12-02", "end_date": "2024-12-01"},
    {"start_date": "2024-11-31", "end_date": "2024-12-01"},
    {"start_date": "20241129", "end_date": "2024-12-01"},
    {"target": 1000, "start_date": "2024-11-29", "end_date": "2024-12-01"},
    {"target": 1000, "end_date": "2024-12-01"},
    {"target": 0},
])
def test_invalid_collection_selection_does_not_queue_job(api, selection):
    client, store = api
    assert client.post("/api/jobs", json={"filters": FILTERS, **selection}, headers=HEADERS).status_code == 422
    assert store.history(0, 10)["total"] == 0


def test_date_range_accepts_today_and_rejects_tomorrow(api):
    client, _ = api
    today = datetime.now(DISPLAY_ZONE).date()
    payload = {"filters": FILTERS, "start_date": today.isoformat(), "end_date": today.isoformat()}
    assert client.post("/api/jobs", json=payload, headers=HEADERS).status_code == 202
    payload["end_date"] = (today + timedelta(days=1)).isoformat()
    assert client.post("/api/jobs", json=payload, headers=HEADERS).status_code == 422


@pytest.mark.parametrize("count", [0, 2])
def test_range_history_rerun_and_actual_row_total(api, count):
    client, store = api
    spec = {"filters": FILTERS, "start_date": "2024-11-29", "end_date": "2024-12-01"}
    response = client.post("/api/jobs", json=spec, headers=HEADERS)
    assert response.status_code == 202
    jid = response.json()["id"]
    route = f"/api/jobs/{jid}"
    assert client.get(route).json()["result_count"] is None
    claimed = store.claim()
    assert claimed["id"] == jid and claimed["target"] is None
    assert (claimed["start_date"], claimed["end_date"]) == ("2024-11-29", "2024-12-01")
    posts = [Post("odaily", str(i), 1732881600000, "Story", "https://example.org", raw={"id": i})
             for i in range(count)]
    store.save_results(jid, FILTERS, posts)
    details = client.get(route).json()
    assert details["result_count"] == count and details["ready"] and details["target"] is None
    assert client.get("/api/jobs").json()["jobs"] == [details]
    page = client.get(route + "/rows?offset=1&limit=1").json()
    assert page["total"] == count and len(page["rows"]) == min(count, 1)
    copied = client.post(route + "/rerun", headers=HEADERS)
    assert copied.status_code == 202
    new = store.get(copied.json()["id"])
    assert new["id"] != jid and new["result_count"] is None
    assert all(new[key] == details[key] for key in ("start_date", "end_date", "target", "filters"))


def test_existing_count_archive_migrates_once_and_preserves_history(tmp_path):
    with sqlite3.connect(tmp_path / "archive.sqlite3") as db:
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE jobs (id TEXT PRIMARY KEY, created INTEGER, target INTEGER NOT NULL,
                filters TEXT, status TEXT, reason TEXT DEFAULT '', progress TEXT DEFAULT '{}',
                ready INTEGER DEFAULT 0, sheet_id TEXT DEFAULT '', creating INTEGER DEFAULT 0, finished INTEGER);
            CREATE TABLE results (job TEXT, position INTEGER, cells TEXT, PRIMARY KEY(job, position));
            INSERT INTO jobs(id, created, target, filters, status, ready)
                VALUES ('old', 1700000000000, 1, '{"tree":["crypto"]}', 'completed', 1);
            INSERT INTO results VALUES ('old', 0, '["Story", "2023-11-14T22:13:20.000Z"]');
        """)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(Store, [tmp_path, tmp_path])
    item = first.get("old")
    assert item["target"] == item["result_count"] == 1
    assert item["start_date"] is None and item["end_date"] is None
    assert second.history(0, 1)["jobs"] == [item]
    assert second.rows("old", 0, 1) == [["Story", "2023-11-15T01:43:20.000+03:30"]]
