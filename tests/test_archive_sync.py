import base64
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
        self.trees = {"base": {"notes.md": b"preserve"}}
        self.commits = {"initial": "base"}
        self.blobs = {}
        self.race = False
        self.private = True
        self.status_once = None

    @property
    def files(self):
        return self.trees[self.commits[self.head]]

    def request(self, method, url, *, timeout, allow_redirects, **options):
        assert timeout and allow_redirects is False
        path = url.removeprefix("https://api.github.com/repos/example/archive")
        body = options.get("json")
        if self.status_once:
            status, self.status_once = self.status_once, None
            return Reply(status=status)
        if not path:
            return Reply({"private": self.private})
        if path == "/git/ref/heads/main":
            return Reply({"object": {"sha": self.head}})
        if path.startswith("/contents/"):
            assert options["headers"]["Accept"] == "application/vnd.github.raw+json"
            files = self.trees[self.commits[options["params"]["ref"]]]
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
                new[entry["path"]] = self.blobs[entry["sha"]]
            key = next((name for name, old in self.trees.items() if old == new), f"tree{len(self.trees)}")
            self.trees[key] = new
            return Reply({"sha": key}, 201)
        if path == "/git/commits":
            assert len(body["parents"]) == 1
            key = f"commit{len(self.commits)}"
            self.commits[key] = body["tree"]
            return Reply({"sha": key}, 201)
        if path == "/git/refs/heads/main":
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
    monkeypatch.setenv("WIRELOG_ARCHIVE_REPOSITORY", "example/archive")
    monkeypatch.setenv("WIRELOG_ARCHIVE_TOKEN", "test-token")
    monkeypatch.setattr("news_panel.archive_sync.time.sleep", lambda _: None)
    publisher = ArchivePublisher()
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
    assert files["notes.md"] == b"preserve"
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


def test_long_run_renews_only_its_archive_permission(archive, monkeypatch):
    archive.session.headers = {}
    archive.installation = "73"
    archive.renew_at = 0
    monkeypatch.setenv("WIRELOG_APP_PRIVATE_KEY", "test pem")
    monkeypatch.setenv("WIRELOG_APP_ID", "891")
    monkeypatch.setattr("news_panel.archive_sync.crypt.RSASigner.from_string", lambda key: object())
    monkeypatch.setattr("news_panel.archive_sync.jwt.encode", lambda signer, claims: b"signed-test-jwt")
    previous_request = archive.session.request
    calls = []

    def request(method, url, **kwargs):
        if url == "https://api.github.com/app/installations/73/access_tokens":
            assert method == "POST"
            assert kwargs["headers"]["Authorization"] == "Bearer signed-test-jwt"
            assert kwargs["json"] == {"repositories": ["archive"], "permissions": {"contents": "write"}}
            calls.append(url)
            return Reply({"token": "new-archive-token"}, 201)
        return previous_request(method, url, **kwargs)

    archive.session.request = request
    assert archive._head() == "initial"
    assert len(calls) == 1
    assert archive.session.headers["Authorization"] == "Bearer new-archive-token"


def test_rejects_public_archive_and_invalid_paths(archive, tmp_path):
    save_job(tmp_path)
    archive.session.private = False
    with pytest.raises(ArchiveError, match="private repository"):
        archive.publish(tmp_path, "123", results=True)
    assert not archive.session.blobs
    with pytest.raises(ValueError, match="job ID"):
        archive.restore(tmp_path, "../tokens")
    path = tmp_path / "jobs/123/job.json"
    data = json.loads(path.read_text())
    data["filters"] = {"../private": []}
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="source list"):
        archive.publish(tmp_path, "123", results=True)
