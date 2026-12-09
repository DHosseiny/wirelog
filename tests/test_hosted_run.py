import json
from contextlib import nullcontext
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
        row = store.rows(jid, 0, 100)[0]
        assert row[0] == "Test news" and row[9] == store.get(jid)["created"] - 20_000
        store.update(jid, sheet_id="fake-sheet")


def fixture_feed(filters, cutoff, http):
    post = Post("tree", "x", cutoff, "Test news", "https://example.org", raw={"body": "Original"},
                source_link="https://example.org/original", source_timestamp=cutoff - 20_000)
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


def test_hosted_export_refreshes_expired_google_credentials_outside_job_archive(tmp_path, monkeypatch):
    credentials = tmp_path / "credentials"
    credentials.mkdir()
    sheets = HostedSheets(credentials)
    sheets.token_file.write_text('{"token":"expired"}')
    refreshes = []
    credential = SimpleNamespace(valid=False, refresh=refreshes.append, to_json=lambda: '{"token":"refreshed"}')
    monkeypatch.setattr("news_panel.google_sheets.Credentials.from_authorized_user_file", lambda *args: credential)
    monkeypatch.setattr("news_panel.google_sheets.AuthorizedSession", nullcontext)
    monkeypatch.setattr(sheets, "_write", lambda session, store, jid: store.update(jid, sheet_id="exported-sheet"))
    archive = tmp_path / "archive"
    job = run_job(archive, "123", '{"filters":{"tree":["crypto"]},"target":1}',
                  Archive(), sheets, adapters={"tree": SimpleNamespace(streams=fixture_feed)})
    assert job["status"] == "completed" and len(refreshes) == 1
    assert json.loads(sheets.token_file.read_text()) == {"token": "refreshed"}
    assert not list(archive.rglob("google-token.json"))
