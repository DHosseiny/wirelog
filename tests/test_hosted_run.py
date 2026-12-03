import json
from types import SimpleNamespace

from news_panel.hosted_run import HostedSheets, run_job
from news_panel.sources.base import Post


class Archive:
    def __init__(self):
        self.updates = []

    def restore(self, root, jid):
        return (root / "jobs" / jid / "job.json").exists()

    def publish(self, root, jid, *, results):
        metadata = json.loads((root / "jobs" / jid / "job.json").read_text(encoding="utf-8"))
        self.updates.append((metadata, results))


class Sheets:
    def status(self):
        return {"configured": True, "connected": True}

    def export(self, store, jid):
        assert store.rows(jid, 0, 100)[0][0] == "Test news"
        store.update(jid, sheet_id="fake-sheet")


def fixture_feed(filters, cutoff, http):
    post = Post("tree", "x", cutoff, "Test news", "https://example.org", raw={"body": "Original"})
    yield "Recent", iter([[post]])


def test_hosted_run_persists_results_before_export_and_recovers(tmp_path):
    archive = Archive()
    request = json.dumps({"filters": {"tree": ["crypto"]}, "target": 1})
    adapters = {"tree": SimpleNamespace(streams=fixture_feed)}
    original = run_job(tmp_path, "123", request, archive, HostedSheets(tmp_path), adapters=adapters)
    assert original["status"] == "failed" and original["ready"] and "WIRELOG_GOOGLE_TOKEN" in original["reason"]
    directory = tmp_path / "jobs" / "123"
    assert json.loads((directory / "raw" / "tree.txt").read_text()) == {"body": "Original"}
    assert any(state["ready"] and results for state, results in archive.updates)
    assert json.loads((directory / "rows.json").read_text())[0][1].endswith("+03:30")
    resumed = run_job(tmp_path, "123", request, archive, Sheets(), adapters={})
    assert resumed["status"] == "completed" and resumed["sheet_id"] == "fake-sheet"
    assert resumed["created"] == original["created"]
    assert json.loads((tmp_path / "index.json").read_text()) == [resumed]
    writes = len(archive.updates)
    assert run_job(tmp_path, "123", request, archive, None, adapters={}) == resumed
    assert len(archive.updates) == writes


def test_invalid_dispatch_persists_reason_without_overwriting_other_jobs(tmp_path):
    archive = Archive()
    old = {"id": "b" * 32, "created": 1, "status": "completed"}
    (tmp_path / "index.json").write_text(json.dumps([old]))
    req = json.dumps({"filters": {"tree": ["not-a-filter"]}, "target": 1})
    job = run_job(tmp_path, "456", req, archive, None, adapters={})
    assert job["status"] == "failed" and "valid publisher filters" in job["reason"]
    assert json.loads((tmp_path / "index.json").read_text()) == [job, old]
