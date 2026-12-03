"""Publish each Wirelog job and its history entry in one private archive commit."""

import base64
import json
import os
import re
import time
from pathlib import Path
from tempfile import NamedTemporaryFile

import requests
from google.auth import crypt, jwt

from .sources.base import CHANNELS


class ArchiveError(RuntimeError):
    pass


def _job_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]{0,19}|[0-9a-f]{32}", value):
        raise ValueError("Invalid archive job ID.")
    return value


def _metadata(content, job_id):
    data = json.loads(content)
    if not isinstance(data, dict) or data.get("id") != job_id or type(data.get("created")) is not int:
        raise ValueError("Invalid archive job metadata.")
    filters = data.get("filters")
    if not isinstance(filters, dict) or filters.keys() - CHANNELS.keys():
        raise ValueError("Invalid archive source list.")
    if not filters and (data.get("status") != "failed" or data.get("ready")):
        raise ValueError("Invalid archive source list.")
    return data


def _local_file(root, relative):
    path = (root / relative).resolve()
    if not path.is_relative_to(root):
        raise ValueError("Archive file is outside the job directory.")
    return path


def _write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    out = NamedTemporaryFile(dir=path.parent, delete=False)
    temp = Path(out.name)
    try:
        with out:
            out.write(content)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


class ArchivePublisher:
    def __init__(self):
        repo = os.environ.get("WIRELOG_ARCHIVE_REPOSITORY", "")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*", repo):
            raise ArchiveError("Configure WIRELOG_ARCHIVE_REPOSITORY as owner/repository.")
        token = os.environ.get("WIRELOG_ARCHIVE_TOKEN")
        if not token:
            raise ArchiveError("Configure WIRELOG_ARCHIVE_TOKEN for the private job archive.")
        self.api = f"https://api.github.com/repos/{repo}"
        self.session = requests.Session()
        self.session.headers.update({"Authorization": f"Bearer {token}",
                                     "Accept": "application/vnd.github+json",
                                     "X-GitHub-Api-Version": "2022-11-28"})
        self.private_checked = False
        self.installation = os.environ.get("WIRELOG_APP_INSTALLATION_ID")
        if self.installation and not re.fullmatch(r"[1-9][0-9]*", self.installation):
            raise ArchiveError("Invalid archive App installation ID.")
        self.renew_at = time.monotonic() + 50 * 60

    def _renew(self):
        # GitHub App installation tokens expire after one hour. Long reports must
        # still save to the exact same repository with the same limited permission.
        now = int(time.time())
        try:
            signer = crypt.RSASigner.from_string(os.environ["WIRELOG_APP_PRIVATE_KEY"])
            signed = jwt.encode(signer, {"iss": os.environ["WIRELOG_APP_ID"], "iat": now - 60,
                                         "exp": now + 480}).decode("ascii")
        except (ValueError, KeyError):
            raise ArchiveError("Could not sign the archive App token renewal.") from None
        token = self._send("POST", f"https://api.github.com/app/installations/{self.installation}/access_tokens",
                           headers={"Authorization": f"Bearer {signed}"},
                           json={"repositories": [self.api.rsplit("/", 1)[1]],
                                 "permissions": {"contents": "write"}}).json()["token"]
        self.session.headers["Authorization"] = f"Bearer {token}"
        self.renew_at = time.monotonic() + 50 * 60

    def _request(self, method, path, *, allowed=(), **kwargs):
        if self.installation and time.monotonic() >= self.renew_at:
            self._renew()
        return self._send(method, self.api + path, allowed=allowed, **kwargs)

    def _send(self, method, url, *, allowed=(), **kwargs):
        for attempt in range(4):
            try:
                response = self.session.request(method, url, timeout=(10, 90),
                                                allow_redirects=False, **kwargs)
            except (requests.Timeout, requests.ConnectionError):
                if attempt == 3:
                    raise ArchiveError("Could not reach the GitHub job archive after four attempts.") from None
            else:
                code = response.status_code
                if 200 <= code < 300 or code in allowed:
                    return response
                throttled = code == 403 and ("Retry-After" in response.headers or
                                             response.headers.get("X-RateLimit-Remaining") == "0")
                if (code not in (408, 429, 500, 502, 503, 504) and not throttled) or attempt == 3:
                    raise ArchiveError(f"GitHub archive {method} {url} returned HTTP {code}.")
            time.sleep(2 ** attempt)

    def _head(self):
        if not self.private_checked:
            if self._request("GET", "").json().get("private") is not True:
                raise ArchiveError("The destination for saved jobs must be a private repository.")
            self.private_checked = True
        ref = self._request("GET", "/git/ref/heads/main").json()
        return ref["object"]["sha"]

    def _read(self, path, revision, *, optional=False):
        response = self._request("GET", "/contents/" + path, params={"ref": revision},
                                 headers={"Accept": "application/vnd.github.raw+json"},
                                 allowed=(404,) if optional else ())
        return None if response.status_code == 404 else response.content

    def restore(self, archive_path, job_id):
        root = Path(archive_path).resolve()
        prefix = f"jobs/{_job_id(job_id)}/"
        head = self._head()
        content = self._read(prefix + "job.json", head, optional=True)
        if content is None:
            return False
        job = _metadata(content, job_id)
        if job.get("ready"):
            for name in self._result_files(job):
                _write(_local_file(root, prefix + name), self._read(prefix + name, head))
        # A local ready flag is visible only after all of the job's files are on disk.
        _write(_local_file(root, prefix + "job.json"), content)
        return True

    @staticmethod
    def _result_files(job):
        return ["rows.json", *(f"raw/{channel}.txt" for channel in job["filters"])]

    def _blob(self, path, content):
        if len(content) >= 100 * 1024 * 1024:
            raise ArchiveError(f"Archive file {path} reaches GitHub's 100 MiB file limit.")
        blob = self._request("POST", "/git/blobs", json={
            "content": base64.b64encode(content).decode("ascii"), "encoding": "base64",
        }).json()
        return {"path": path, "mode": "100644", "type": "blob", "sha": blob["sha"]}

    def publish(self, archive_path, job_id, *, results=False):
        root = Path(archive_path).resolve()
        prefix = f"jobs/{_job_id(job_id)}/"
        content = _local_file(root, prefix + "job.json").read_bytes()
        job = _metadata(content, job_id)
        head = self._head()
        entries = [self._blob(prefix + "job.json", content)]
        if results:
            for name in self._result_files(job):
                entries.append(self._blob(prefix + name, _local_file(root, prefix + name).read_bytes()))

        for attempt in range(4):
            old_index = self._read("index.json", head, optional=True)
            index = [] if old_index is None else json.loads(old_index)
            if not isinstance(index, list):
                raise ArchiveError("The private archive index must contain a JSON array.")
            previous = next((item for item in index if item["id"] == job_id), None)
            if job.get("ready") and not results and not (previous and previous.get("ready")):
                raise ArchiveError("Publish the result files before marking the job ready.")
            index = [item for item in index if item["id"] != job_id]
            index.append(job)
            index.sort(key=lambda item: (item["created"], item["id"]), reverse=True)
            index_content = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            tree_entries = [*entries, self._blob("index.json", index_content)]
            current = self._request("GET", "/git/commits/" + head).json()["tree"]["sha"]
            tree = self._request("POST", "/git/trees",
                                 json={"base_tree": current, "tree": tree_entries}).json()["sha"]
            if tree == current:
                return
            commit = self._request("POST", "/git/commits", json={
                "message": f"Save Wirelog job {job_id}", "tree": tree, "parents": [head],
            }).json()["sha"]
            update = self._request("PATCH", "/git/refs/heads/main", json={"sha": commit, "force": False},
                                   allowed=(409, 422))
            if update.status_code == 200:
                return
            # A different publisher may have advanced main while our blobs were uploaded.
            new_head = self._head()
            if new_head == head:
                raise ArchiveError(f"GitHub declined the archive update (HTTP {update.status_code}).")
            head = new_head
            if attempt < 3:
                time.sleep(2 ** attempt)
        raise ArchiveError("The archive changed during all four attempts to save this job.")
