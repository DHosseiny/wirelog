import json
import threading
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from news_panel.app import create_app
from news_panel.sources.base import Post
from news_panel.store import Store
from news_panel.worker import Worker


LOCAL = "http://127.0.0.1:8731"


def test_legacy_saved_timestamp_is_displayed_with_the_fixed_offset(tmp_path):
    store = Store(tmp_path)
    row = ["Message", "2020-06-30T21:15:12.345Z", "Tree News", "", "", None, "1", "", ""]
    with store.db() as db:
        db.execute("INSERT INTO results VALUES(?,?,?)", ("old-job", 0, json.dumps(row)))
    assert store.rows("old-job", 0, 1)[0][1] == "2020-07-01T00:45:12.345+03:30"


def post(channel, native_id, timestamp, important=None):
    raw = {"id": native_id, "body": f"{channel} post {native_id}", "timestamp": timestamp}
    return Post(channel=channel, native_id=native_id, timestamp=timestamp, text=raw["body"],
                link=f"https://example.org/{channel}/{native_id}", important=important, raw=raw)


def test_history_resolves_source_links_across_pages_and_ignores_self_links(tmp_path):
    store = Store(tmp_path)
    filters = {"tree": ["crypto"], "bitget": ["all"]}
    jid = store.create(2, filters)
    original = post("tree", "original", 1_790_000_000_123)
    original.source_link = original.link
    story = post("bitget", "story", original.timestamp + 62_000)
    story.source_link = original.link
    store.save_results(jid, filters, [story, original])
    assert store.rows(jid, 0, 1) == [[*story.cells(), original.timestamp]]
    assert store.rows(jid, 1, 1) == [original.cells()]


class OfflineSheets:
    def status(self):
        return {"configured": False, "connected": False}


@pytest.mark.parametrize("credited_first", [True, False])
def test_bitget_skips_other_wirelog_publishers_before_counting_and_saving(tmp_path, credited_first):
    def bitget(filters, cutoff, http):
        repost = post("bitget", "12560606261939", cutoff)
        repost.publisher = "Odaily星球日报"
        repost.source_link = "https://www.odaily.news/zh-CN/newsflash/549108"
        original = post("bitget", "original", cutoff - 1)
        original.publisher = "Bitget"
        external = post("bitget", "external", cutoff - 2)
        external.publisher = "THE STREET"
        flash = "flash", iter([[repost], [original, external]])
        important = "important", iter([[post("bitget", repost.native_id, cutoff, True)]])
        yield from (flash, important) if credited_first else (important, flash)

    store = Store(tmp_path)
    jid = store.create(2, {"bitget": ["crypto"]})
    Worker(store, OfflineSheets(), {"bitget": SimpleNamespace(streams=bitget)}).process(store.claim())
    assert store.get(jid)["progress"]["sources"]["bitget"] == {"seen": 3, "selected": 2}
    assert [row[6] for row in store.rows(jid, 0, 10)] == ["original", "external"]
    lines = store.raw_path(jid, "bitget").read_text(encoding="utf-8").splitlines()
    assert [json.loads(line)["id"] for line in lines] == ["original", "external"]


def test_job_continues_after_browser_closes_and_keeps_mixed_results(tmp_path):
    started, release = threading.Event(), threading.Event()

    def tree(filters, cutoff, http):
        def pages():
            started.set()
            assert release.wait(5)
            yield [post("tree", "future", cutoff + 1), post("tree", "latest", cutoff)]
            yield [post("tree", "same", cutoff - 3)]
            yield [post("tree", "old", cutoff - 5)]
        yield "main", pages()

    def bitget(filters, cutoff, http):
        yield "flash", iter([[post("bitget", "same", cutoff - 3)],
                             [post("bitget", "other", cutoff - 4)]])
        yield "important", iter([[post("bitget", "same", cutoff - 3, True)]])

    adapters = {"tree": SimpleNamespace(streams=tree), "bitget": SimpleNamespace(streams=bitget)}
    app = create_app(tmp_path, sheets=OfflineSheets(), adapters=adapters)
    with TestClient(app, base_url=LOCAL):
        browser = TestClient(app, base_url=LOCAL)
        try:
            response = browser.post("/api/jobs", headers={"X-Wirelog": "1"},
                                    json={"target": 3, "filters": {"tree": ["crypto"], "bitget": ["all"]}})
            assert response.status_code == 202
            jid = response.json()["id"]
            assert started.wait(5)
            assert browser.get(f"/api/jobs/{jid}").json()["status"] == "fetching"
        finally:
            browser.close()
            release.set()
        deadline = time.monotonic() + 5
        while app.state.store.get(jid)["status"] not in {"waiting_google", "failed"}:
            assert time.monotonic() < deadline
            time.sleep(.02)

    # A new service/client must read the same rows, status, progress and raw files.
    with TestClient(create_app(tmp_path, sheets=OfflineSheets(), adapters=adapters), base_url=LOCAL) as client:
        job = client.get("/api/jobs").json()["jobs"][0]
        assert job["id"] == jid and job["status"] == "waiting_google" and job["ready"] == 1
        assert job["progress"]["sources"]["tree"]["selected"] == 2
        assert job["progress"]["sources"]["bitget"]["selected"] == 1
        selected = client.get(f"/api/jobs/{jid}/rows", params={"limit": 2}).json()
        assert selected["total"] == 3
        rows = selected["rows"] + client.get(f"/api/jobs/{jid}/rows?offset=2").json()["rows"]
        assert [(r[2], r[6]) for r in rows] == [("Tree News", "latest"), ("Bitget", "same"), ("Tree News", "same")]
        assert rows[1][5] is True
        for channel, label in (("tree", "Tree News"), ("bitget", "Bitget")):
            raw = client.get(f"/api/jobs/{jid}/raw/{channel}")
            assert raw.status_code == 200 and raw.headers["content-type"].startswith("text/plain")
            messages = [json.loads(line) for line in raw.text.splitlines()]
            assert [(m["id"], m["body"]) for m in messages] == [(r[6], r[0]) for r in rows if r[2] == label]


def test_source_retries_and_failure_at_an_older_page(tmp_path):
    attempts, delays = [], []

    def source(filters, cutoff, http):
        def pages():
            yield [post("tree", "first", cutoff - 1)]
            attempts.append(1)
            raise RuntimeError("publisher sent HTTP 503")
        yield "history", pages()

    store = Store(tmp_path)
    jid = store.create(2, {"tree": ["all"]})
    worker = Worker(store, OfflineSheets(), {"tree": SimpleNamespace(streams=source)})
    worker.delay = delays.append
    worker.process(store.claim())
    job = store.get(jid)
    assert len(attempts) == 4 and delays == [2, 4, 8]
    assert job["status"] == "failed" and job["progress"]["retries"] == 3
    assert "page 2" in job["reason"] and "503" in job["reason"] and "three retries" in job["reason"]
    assert job["ready"] == 0 and store.rows(jid, 0, 10) == []


def test_exhausted_source_fails_without_partial_success(tmp_path):
    def source(filters, cutoff, http):
        yield "history", iter([[post("tree", "one", cutoff)]])

    store = Store(tmp_path)
    jid = store.create(2, {"tree": ["all"]})
    Worker(store, OfflineSheets(), {"tree": SimpleNamespace(streams=source)}).process(store.claim())
    job = store.get(jid)
    assert job["status"] == "failed" and "1 matching" in job["reason"] and "Requested 2" in job["reason"]
    assert not job["ready"]


@pytest.mark.parametrize("previous_status", ["fetching", "exporting"])
def test_service_restart_marks_unfinished_work_interrupted(tmp_path, previous_status):
    store = Store(tmp_path)
    jid = store.create(1, {"tree": ["all"]})
    store.update(jid, status=previous_status)
    with TestClient(create_app(tmp_path, sheets=OfflineSheets()), base_url=LOCAL) as client:
        job = client.get(f"/api/jobs/{jid}").json()
        assert job["status"] == "interrupted" and job["finished"] and job["reason"]
