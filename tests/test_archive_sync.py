import base64
import gzip
import hashlib
import json

import pytest

from news_panel.archive_sync import ArchiveError, ArchivePublisher


class Reply:
    def __init__(self, value=None, status=200):
        self.content = value if isinstance(value, bytes) else json.dumps(value).encode()
        self.status_code = status
        self.headers = {}

    def json(self):
        return json.loads(self.content)


class GithubArchive:
    def __init__(self):
        self.head = "initial"
        self.trees = {"base": {"candles/567.json": b'{"candles":[]}'}}
        self.commits = {"initial": "base"}
        self.blobs = {}
        self.race = False
        self.status_once = None

    @property
    def files(self):
        return self.trees[self.commits[self.head]]

    def request(self, method, url, *, timeout, allow_redirects, **options):
        assert timeout and allow_redirects is False
        path = url.removeprefix("https://api.github.com/repos/example/wirelog")
        body = options.get("json")
        if self.status_once:
            status, self.status_once = self.status_once, None
            return Reply(status=status)
        if path == "/git/ref/heads/archive":
            return Reply({"object": {"sha": self.head}})
        if path.startswith("/contents/"):
            assert options["headers"]["Accept"] == "application/vnd.github.raw+json"
            ref = options["params"]["ref"]
            files = self.files if ref == "archive" else self.trees[self.commits[ref]]
            name = path.removeprefix("/contents/")
            return Reply(files[name]) if name in files else Reply(status=404)
        if path == "/git/blobs":
            content = base64.b64decode(body["content"])
            key = hashlib.sha256(content).hexdigest()
            self.blobs[key] = content
            return Reply({"sha": key}, 201)
        if path.startswith("/git/commits/"):
            return Reply({"tree": {"sha": self.commits[path.rsplit("/", 1)[1]]}})
        if path == "/git/trees":
            new = self.trees[body["base_tree"]].copy()
            for entry in body["tree"]:
                new[entry["path"]] = entry["content"].encode() if "content" in entry else self.blobs[entry["sha"]]
            key = next((name for name, old in self.trees.items() if old == new), f"tree{len(self.trees)}")
            self.trees[key] = new
            return Reply({"sha": key}, 201)
        if path == "/git/commits":
            assert len(body["parents"]) == 1
            key = f"commit{len(self.commits)}"
            self.commits[key] = body["tree"]
            return Reply({"sha": key}, 201)
        if path == "/git/refs/heads/archive":
            assert method == "PATCH" and body["force"] is False
            if self.race:
                self.race = False
                other = {"id": "456", "created": 20, "filters": {"tree": ["crypto"]}}
                self.trees["concurrent"] = {**self.files, "index.json": json.dumps([other]).encode(),
                                            "jobs/456/job.json": json.dumps(other).encode()}
                self.commits["another"] = "concurrent"
                self.head = "another"
                return Reply(status=422)
            self.head = body["sha"]
            return Reply()
        raise AssertionError(path)


@pytest.fixture
def archive(monkeypatch):
    monkeypatch.setenv("GITHUB_REPOSITORY", "example/wirelog")
    monkeypatch.setenv("GITHUB_TOKEN", "test-token")
    monkeypatch.setattr("news_panel.archive_sync.time.sleep", lambda _: None)
    publisher = ArchivePublisher()
    assert publisher.session.headers["Authorization"] == "Bearer test-token"
    publisher.session = GithubArchive()
    return publisher


def save_job(root, identifier="123", ready=True):
    directory = root / "jobs" / identifier
    (directory / "raw").mkdir(parents=True)
    meta = {"id": identifier, "created": 10, "filters": {"tree": ["crypto"]}, "ready": ready}
    (directory / "job.json").write_text(json.dumps(meta))
    (directory / "rows.json").write_bytes(b'[["story"]]')
    (directory / "raw" / "tree.txt").write_bytes(b'{"foo":"bar"}\n')
    return meta


def test_concurrent_commits_keep_both_jobs_and_restore_every_file(archive, tmp_path):
    root = tmp_path / "source"
    restored = tmp_path / "restored"
    save_job(root)
    (root / "index.json").write_text("stale index")  # Never read from the previous checkout.
    archive.session.race = True
    archive.publish(root, "123", results=True)
    files = archive.session.files
    assert files["candles/567.json"] == b'{"candles":[]}'
    assert [job["id"] for job in json.loads(files["index.json"])] == ["456", "123"]
    assert archive.restore(restored, "123") is True
    for name in ("job.json", "rows.json", "raw/tree.txt"):
        assert (root / "jobs/123" / name).read_bytes() == (restored / "jobs/123" / name).read_bytes()
    head = archive.session.head
    archive.publish(root, "123", results=True)
    assert archive.session.head == head
    assert archive.restore(restored, "999") is False


def test_failed_progress_is_saved_and_raw_results_are_optional(archive, tmp_path):
    save_job(tmp_path, ready=False)
    archive.session.status_once = 503
    archive.publish(tmp_path, "123")
    assert "jobs/123/job.json" in archive.session.files
    assert "jobs/123/rows.json" not in archive.session.files
    assert archive.restore(tmp_path / "other", "123")
    assert not (tmp_path / "other/jobs/123/rows.json").exists()


def test_ready_job_requires_its_result_files(archive, tmp_path):
    save_job(tmp_path)
    with pytest.raises(ArchiveError, match="result files"):
        archive.publish(tmp_path, "123")
    archive.publish(tmp_path, "123", results=True)
    del archive.session.files["jobs/123/raw/tree.txt"]
    destination = tmp_path / "restore"
    with pytest.raises(ArchiveError, match="404"):
        archive.restore(destination, "123")
    assert not (destination / "jobs/123/job.json").exists()


def test_invalid_dispatch_can_save_its_failure_without_sources(archive, tmp_path):
    meta = save_job(tmp_path, ready=False)
    meta.update(filters={}, status="failed", reason="Choose a source.")
    (tmp_path / "jobs/123/job.json").write_text(json.dumps(meta))
    archive.publish(tmp_path, "123")
    assert json.loads(archive.session.files["index.json"]) == [meta]


def test_missing_archive_branch_never_falls_back_to_main(archive, tmp_path):
    save_job(tmp_path)
    archive.session.status_once = 404
    with pytest.raises(ArchiveError, match="archive branch is missing"):
        archive.publish(tmp_path, "123", results=True)
    assert not archive.session.blobs


def test_archived_misses_are_shared_separately_from_price_data(archive, tmp_path, monkeypatch):
    key = "lbm1-listing-123-" + "a" * 24
    data = json.dumps({"key": key, "version": 1, "tk": "AAA", "us": 1, "lbank_unavailable": True}).encode()
    (tmp_path / f"{key}.json").write_bytes(data)
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output", lambda *args, **kwargs: key + ".json\n")
    result = {"rows": [{"lbank_miss_key": key}]}
    content = json.dumps(result).encode()
    archive.publish_signals(content, "41", tmp_path, preview=True)
    assert archive.session.files[f"signal-charts/{key}.json"] == data
    with pytest.raises(ValueError, match="missing"):
        archive.read_signals("41")
    archive.publish_signals(content, "41", tmp_path)
    assert archive.read_signals("41") == result
    assert not any(name.startswith("signal-packs/") for name in archive.session.files)
    with pytest.raises(ValueError, match="miss key"):
        archive.publish_signals(b'{"rows":[{"lbank_miss_key":"../other"}]}', "42", tmp_path)


def test_read_signals_requires_a_valid_table_and_run_id(archive):
    archive.session.files["signals/73.json"] = b'{"error":"unavailable"}'
    with pytest.raises(ValueError, match="no table"):
        archive.read_signals("73")
    for bad in ("../signals/73", "0", "1.5", 73, None):
        with pytest.raises(ValueError, match="run ID"):
            archive.read_signals(bad)


def test_signal_lookup_publishes_new_charts_atomically_and_reuses_saved_ones(archive, tmp_path, monkeypatch):
    chart = b'{"mk":{"q":0.001}}'
    (tmp_path / "cb1-new.json").write_bytes(chart)
    (tmp_path / "cb1-old.json").write_bytes(chart)
    archive.session.files["signal-charts/cb1-old.json"] = chart
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output", lambda *args, **kwargs: "cb1-new.json\n")
    data = b'{"rows":[{"chart_key":"cb1-new"},{"chart_key":"cb1-old"},{"exchange":"Upbit"}]}'
    archive.session.race = True
    archive.publish_signals(data, "654", tmp_path)
    assert archive.session.files["signals/654.json"] == data
    assert archive.session.files["signal-charts/cb1-new.json"] == chart
    assert archive.session.files["signal-charts/cb1-old.json"] == chart
    assert "jobs/456/job.json" in archive.session.files
    with pytest.raises(ArchiveError, match="Missing signal chart"):
        archive.publish_signals(b'{"rows":[{"chart_key":"missing"}]}', "655", tmp_path)
    assert "signals/655.json" not in archive.session.files


def test_slow_signal_lookup_keeps_a_completed_chart_from_another_run(archive, tmp_path, monkeypatch):
    complete = b'{"tk":"CARDS","us":123,"mk":{"q":0.001},"stats":{"coverage_s":86400}}'
    archive.session.files["signal-charts/cb1-old.json"] = complete
    (tmp_path / "cb1-old.json").write_text('{"tk":"CARDS","us":123,"encours":true,"stats":{"coverage_s":2}}')
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output", lambda *args, **kwargs: "cb1-old.json\n")
    archive.publish_signals(b'{"rows":[{"chart_key":"cb1-old","chart_pending":true}]}', "656", tmp_path)
    assert archive.session.files["signal-charts/cb1-old.json"] == complete
    assert json.loads(archive.session.files["signals/656.json"])["rows"] == [{"chart_key": "cb1-old"}]


def test_lbank_charts_publish_and_finish_independently_of_primary_charts(archive, tmp_path, monkeypatch):
    complete = b'{"tk":"ONE","us":123,"mk":{"v":"lbank_spot"},"stats":{"coverage_s":3600}}'
    partial = b'{"tk":"ONE","us":123,"mk":{"q":1},"encours":true,"stats":{"coverage_s":2}}'
    archive.session.files["signal-charts/lb1-old.json"] = complete
    (tmp_path / "cb1-new.json").write_bytes(partial)
    (tmp_path / "lb1-old.json").write_bytes(partial)
    (tmp_path / "lb1-new.json").write_bytes(complete)
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output",
                        lambda *args, **kwargs: "cb1-new.json\nlb1-old.json\nlb1-new.json\n")
    rows = [{"chart_key": "cb1-new", "chart_pending": True, "lbank_chart_key": "lb1-old", "lbank_chart_pending": True},
            {"lbank_chart_key": "lb1-new"}]
    archive.publish_signals(json.dumps({"rows": rows}).encode(), "657", tmp_path)
    files = archive.session.files
    assert files["signal-charts/cb1-new.json"] == partial
    assert files["signal-charts/lb1-old.json"] == files["signal-charts/lb1-new.json"] == complete
    del rows[0]["lbank_chart_pending"]
    assert json.loads(files["signals/657.json"])["rows"] == rows


def test_large_lbank_history_uses_a_blob_and_publishes_with_the_lookup(archive, tmp_path, monkeypatch):
    chart = b'{"mk":{"v":"lbank_spot"},"stats":{"coverage_s":86400.5}}'.ljust(4 * 1024 * 1024)
    (tmp_path / "lb1-day.json").write_bytes(chart)
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output", lambda *args, **kwargs: "lb1-day.json\n")
    result = b'{"rows":[{"lbank_chart_key":"lb1-day"}]}'
    archive.publish_signals(result, "658", tmp_path)
    assert archive.session.files["signals/658.json"] == result
    assert archive.session.files["signal-charts/lb1-day.json"] == chart
    assert list(archive.session.blobs.values()) == [chart]


def test_preview_does_not_finish_lookup_or_lose_concurrent_completion_on_final_publish(archive, tmp_path, monkeypatch):
    complete = b'{"tk":"ONE","us":123,"mk":{"v":"lbank_spot"},"stats":{"coverage_s":86400.5}}'
    archive.session.files["signal-charts/lb1-old.json"] = complete
    (tmp_path / "lb1-old.json").write_text('{"tk":"ONE","us":123,"encours":true,"stats":{"coverage_s":10}}')
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output", lambda *args, **kwargs: "lb1-old.json\n")
    row = {"lbank_chart_key": "lb1-old", "lbank_chart_pending": True}
    progress = {"done": 1, "total": 12}
    preview = json.dumps({"rows": [row], "lbank_progress": progress}).encode()
    archive.publish_signals(preview, "659", tmp_path, preview=True)
    assert "signals/659.json" not in archive.session.files
    expected = {"rows": [{"lbank_chart_key": "lb1-old"}]}
    assert json.loads(archive.session.files["signal-progress/659.json"]) == {**expected, "lbank_progress": progress}

    # The final snapshot still has the original pending flag from the worker.
    archive.publish_signals(json.dumps({"rows": [row]}).encode(), "659", tmp_path)
    assert archive.session.files["signal-charts/lb1-old.json"] == complete
    assert json.loads(archive.session.files["signals/659.json"]) == expected


def test_published_and_generated_histories_share_primary_packs_across_checkpoints(archive, tmp_path, monkeypatch):
    rows = []
    primary = []
    supplements = []
    for i in range(8):
        key = f"cl1-{i:024x}" if i % 2 else f"cb1-listing-{i + 1}-test"
        lbank = f"lb1-listing-{i + 1}-test"
        primary.append(key)
        supplements.append(lbank)
        field = "published_chart_key" if i % 2 else "chart_key"
        rows.append({field: key, "lbank_chart_key": lbank})
        for name in (key, lbank):
            chart = {"tk": str(i), "us": 1794545202123456, "mk": {"q": 1, "tr": {"t": [-10, 20], "p": [100, 8]}}}
            (tmp_path / f"{name}.json").write_text(json.dumps(chart))
    changed = "\n".join(f"{key}.json" for key in primary + supplements)
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output", lambda *args, **kwargs: changed)
    data = json.dumps({"rows": rows}).encode()
    archive.publish_signals(data, "664", tmp_path, preview=True)
    archive.publish_signals(data, "664", tmp_path)
    files = archive.session.files
    result = json.loads(files["signals/664.json"])
    assert result == json.loads(files["signal-progress/664.json"])
    assert result["rows"] == rows
    assert list(result["chart_packs"].values()) == [primary, supplements]
    for digest, keys in result["chart_packs"].items():
        packed = json.loads(gzip.decompress(files[f"signal-packs/{digest}.gz"]))
        for key in keys:
            path = f"{key}.json"
            assert files["signal-charts/" + path] == (tmp_path / path).read_bytes()
            assert packed[key] == json.loads(files["signal-charts/" + path])


def test_signal_packs_round_trip_and_reuse_only_completed_charts(archive, tmp_path, monkeypatch):
    rows = [{"chart_key": f"cb1-{i}", "lbank_chart_key": f"lb1-{i}"} for i in range(10)]
    rows[0]["lbank_chart_pending"] = rows[-1]["chart_pending"] = True
    pending = {"lb1-0", "cb1-9"}
    charts = {}
    for row in rows:
        for field in ("chart_key", "lbank_chart_key"):
            key = row[field]
            body = json.dumps({"tk": key, "us": 1794545201123456, "encours": key in pending,
                               "mk": {"v": "lbank_spot", "q": 1.23456789012345e-8,
                                      "a": {"s": [-1.123456, 86402], "c": [123456, -19]}},
                               "stats": {"coverage_s": 1 if key in pending else 86400.5}}).encode()
            charts[key] = body
            (tmp_path / f"{key}.json").write_bytes(body)
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output",
                        lambda *args, **kwargs: "\n".join(f"{key}.json" for key in charts))
    archive.publish_signals(json.dumps({"rows": rows}).encode(), "660", tmp_path)
    files = archive.session.files
    index = json.loads(files["signal-packs/index.json"])
    packs = json.loads(files["signals/660.json"])["chart_packs"]
    assert set(index) == charts.keys() - pending
    assert list(packs.values()) == [[f"cb1-{i}" for i in range(9)], [f"lb1-{i}" for i in range(1, 10)]]
    for digest, keys in packs.items():
        body = gzip.decompress(files[f"signal-packs/{digest}.gz"])
        assert hashlib.sha256(body).hexdigest() == digest
        assert list(json.loads(body)) == keys
        for key in keys:
            assert index[key] == digest
            assert charts[key] in body
    for key, body in charts.items():
        assert files[f"signal-charts/{key}.json"] == body

    # An independent lookup can use the persisted index without another blob upload.
    fresh = ArchivePublisher()
    fresh.session = archive.session
    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output", lambda *args, **kwargs: "")
    monkeypatch.setattr(fresh, "_blob", lambda *args: pytest.fail("uploaded a duplicate pack"))
    fresh.publish_signals(json.dumps({"rows": rows[1:-1]}).encode(), "661", tmp_path)
    reused = json.loads(fresh.session.files["signals/661.json"])["chart_packs"]
    assert set(reused) == set(packs)
    assert {key for keys in reused.values() for key in keys} == set(index) - {"cb1-0", "lb1-9"}


def test_pack_index_keeps_additions_by_another_lookup_between_checkpoints(archive, tmp_path, monkeypatch):
    def publish(publisher, run, start, *, preview=False):
        rows = [{"lbank_chart_key": f"lb1-{i}"} for i in range(start, start + 16)]
        for row in rows:
            key = row["lbank_chart_key"]
            (tmp_path / f"{key}.json").write_text(json.dumps({"tk": key, "mk": {"v": "lbank_spot"}}))
        publisher.publish_signals(json.dumps({"rows": rows}).encode(), run, tmp_path, preview=preview)

    monkeypatch.setattr("news_panel.archive_sync.subprocess.check_output",
                        lambda *args, **kwargs: "\n".join(p.name for p in tmp_path.glob("*.json")))
    other = ArchivePublisher()
    other.session = archive.session
    publish(archive, "662", 0, preview=True)
    publish(other, "663", 16)
    publish(archive, "662", 32)
    index = json.loads(archive.session.files["signal-packs/index.json"])
    assert set(index) == {f"lb1-{i}" for i in range(48)}
    for digest in set(index.values()):
        assert f"signal-packs/{digest}.gz" in archive.session.files


def test_rejects_invalid_paths(archive, tmp_path):
    save_job(tmp_path)
    with pytest.raises(ValueError, match="job ID"):
        archive.restore(tmp_path, "../tokens")
    path = tmp_path / "jobs/123/job.json"
    data = json.loads(path.read_text())
    data["filters"] = {"../private": []}
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="source list"):
        archive.publish(tmp_path, "123", results=True)
