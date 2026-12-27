"""Publish each Wirelog result and its associated files together on the archive branch."""

import base64
import gzip
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from tempfile import NamedTemporaryFile

import requests

from .sources.base import CHANNELS


TREE_BATCH_BYTES = 4 * 1024 * 1024
SIGNAL_CHARTS = (("chart_key", "chart_pending"), ("published_chart_key", "chart_pending"),
                 ("lbank_chart_key", "lbank_chart_pending"))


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
        repo = os.environ.get("GITHUB_REPOSITORY", "")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_-][A-Za-z0-9._-]*", repo):
            raise ArchiveError("Expected GITHUB_REPOSITORY in owner/repository format.")
        token = os.environ.get("GITHUB_TOKEN")
        if not token:
            raise ArchiveError("GITHUB_TOKEN is required to update the archive branch.")
        self.api = f"https://api.github.com/repos/{repo}"
        self._published_charts = {}
        self._pack_index = None
        self.session = requests.Session()
        self.session.headers.update({"Authorization": f"Bearer {token}",
                                     "Accept": "application/vnd.github+json",
                                     "X-GitHub-Api-Version": "2022-11-28"})

    def _request(self, method, path, *, allowed=(), **kwargs):
        url = self.api + path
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
        response = self._request("GET", "/git/ref/heads/archive", allowed=(404,))
        if response.status_code == 404:
            raise ArchiveError("The archive branch is missing from the Wirelog repository.")
        return response.json()["object"]["sha"]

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

        def job_files(head):
            old_index = self._read("index.json", head, optional=True)
            index = [] if old_index is None else json.loads(old_index)
            if not isinstance(index, list):
                raise ArchiveError("The archive index must contain a JSON array.")
            previous = next((item for item in index if item["id"] == job_id), None)
            if job.get("ready") and not results and not (previous and previous.get("ready")):
                raise ArchiveError("Publish the result files before marking the job ready.")
            index = [item for item in index if item["id"] != job_id]
            index.append(job)
            index.sort(key=lambda item: (item["created"], item["id"]), reverse=True)
            index_content = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            return [*entries, self._blob("index.json", index_content)]

        self._commit(head, f"Save Wirelog job {job_id}", job_files)

    def read_signals(self, run_id):
        """Read a completed lookup, never a partial progress snapshot."""
        if not isinstance(run_id, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", run_id):
            raise ValueError("Invalid signals run ID.")
        data = self._read(f"signals/{run_id}.json", "archive", optional=True)
        if not data:
            raise ValueError("The saved signals lookup is missing.")
        result = json.loads(data)
        if not isinstance(result, dict) or not isinstance(result.get("rows"), list):
            raise ValueError("The saved signals lookup has no table.")
        return result

    def _chart_packs(self, root, references, head):
        """Group immutable histories in display order for cold browser loads."""
        # Another run may have published more packs since the last checkpoint.
        data = self._read("signal-packs/index.json", head, optional=True)
        self._pack_index = json.loads(data) if data else {}
        packs, additions = [], {}
        # Primary charts are read in row order, regardless of which provider
        # supplied them. LBank comparisons are read in a separate pass.
        for supplemental in (False, True):
            batch, size = [], 0

            def flush():
                if len(batch) < 2:
                    return
                # The individual files remain canonical. Preserve all decimal
                # digits and delta columns without parsing and re-encoding them.
                body = b"{" + b",".join(b'"' + key.encode() + b'":' + path.read_bytes()
                                        for key, path in batch) + b"}"
                digest = hashlib.sha256(body).hexdigest()
                packs.append(self._blob(f"signal-packs/{digest}.gz", gzip.compress(body, compresslevel=2, mtime=0)))
                additions.update(dict.fromkeys((key for key, _ in batch), digest))

            for key, links in references.items():
                if ((links[0][1] == "lbank_chart_pending") != supplemental or key in self._pack_index or
                        any(item.get(flag) for item, flag in links)):
                    continue
                path = _local_file(root, key + ".json")
                length = path.stat().st_size
                if length > TREE_BATCH_BYTES // 2:
                    continue
                if size + length > TREE_BATCH_BYTES or len(batch) >= 32:
                    flush()
                    batch, size = [], 0
                batch.append((key, path))
                size += length
            flush()
        return packs, additions

    def publish_signals(self, content, run_id, directory, *, preview=False):
        """Publish only changed charts from the sparse archive checkout, alongside their lookup."""
        head = self._head()
        result = json.loads(content)
        folder = "signal-progress" if preview else "signals"
        path = f"{folder}/{_job_id(run_id)}.json"
        entries = []
        references = {}
        misses = set()
        for row in result.get("rows", []):
            # Miss records travel with the sparse checkout. They contain no
            # prices and must never be packed or downloaded as chart data.
            if miss := row.get("lbank_miss_key"):
                if not re.fullmatch(r"lbm1-(listing|delisting)-[1-9][0-9]*-[a-f0-9]{24}", miss):
                    raise ValueError("Invalid LBank miss key.")
                misses.add(miss)
            for field, flag in SIGNAL_CHARTS:
                if key := row.get(field):
                    references.setdefault(key, []).append((row, flag))
        pending, stamps = {}, {}
        packs, additions = [], {}
        if references or misses:
            root = Path(directory).resolve()
            changed = set(subprocess.check_output(
                ["git", "ls-files", "--modified", "--others", "--", "*.json"], cwd=root, text=True,
            ).splitlines())
            for key in sorted(references.keys() | misses):
                if not re.fullmatch(r"[a-z0-9-]{1,120}", key):
                    raise ValueError("Invalid signal chart key.")
                name = key + ".json"
                chart = _local_file(root, name)
                if not chart.is_file():
                    raise ArchiveError("Missing signal chart " + name)
                if name in changed:
                    # Checkpoints publish into the remote archive, not the
                    # checkout. Only upload each local revision once per run.
                    stamp = chart.stat().st_mtime_ns
                    if self._published_charts.get(key) == stamp:
                        continue
                    data = chart.read_bytes()
                    target = "signal-charts/" + name
                    # A day of 1-second prices can exceed a whole inline tree batch.
                    if len(data) >= TREE_BATCH_BYTES:
                        blob = self._blob(target, data)
                    else:
                        blob = {"path": target, "mode": "100644", "type": "blob", "content": data.decode("utf-8")}
                    if any(row.get(flag) for row, flag in references.get(key, ())):
                        # The race check only needs identity and coverage. Avoid retaining
                        # a second, decoded copy of every day-long price series.
                        info = json.loads(data)
                        pending[key] = (blob, info["tk"], info["us"], info.get("stats", {}).get("coverage_s", 0))
                    else:
                        # Recheck pending files at every checkpoint, even when
                        # another publisher already completed the remote copy.
                        stamps[key] = stamp
                        entries.append(blob)
            if len(references) >= 16:
                # Pack once per group of completed charts. Reuse packs across
                # runs and filters. A failed optimization must not lose results.
                try:
                    packs, additions = self._chart_packs(root, references, head)
                except (ArchiveError, ValueError, OSError):
                    packs, additions = [], {}

        def signal_files(revision):
            # A concurrent lookup can finish a chart while this run is still collecting.
            files = entries + packs
            revised = False
            if additions:
                if revision != head:
                    previous = self._read("signal-packs/index.json", revision, optional=True)
                    self._pack_index = json.loads(previous) if previous else {}
                index = {**self._pack_index, **additions}
                files.append({"path": "signal-packs/index.json", "mode": "100644", "type": "blob",
                              "content": json.dumps(index, separators=(",", ":"))})
            for key, (blob, ticker, micros, coverage) in pending.items():
                existing = self._read(blob["path"], revision, optional=True)
                try:
                    saved = json.loads(existing) if existing else None
                except ValueError:
                    saved = None
                if (not isinstance(saved, dict) or not saved.get("mk")
                        or saved.get("us") != micros or saved.get("tk") != ticker):
                    saved = None
                if saved and not (saved.get("encours") or saved.get("incomplete")):
                    for row, flag in references[key]:
                        row.pop(flag, None)
                    revised = True
                elif not saved or saved.get("stats", {}).get("coverage_s", 0) <= coverage:
                    files.append(blob)
            if self._pack_index or additions:
                grouped = {}
                for key, links in references.items():
                    if any(row.get(flag) for row, flag in links):
                        continue
                    digest = additions.get(key) or self._pack_index.get(key)
                    if digest:
                        grouped.setdefault(digest, []).append(key)
                if grouped:
                    result["chart_packs"] = grouped
                    revised = True
            files.append({"path": path, "mode": "100644", "type": "blob",
                          "content": json.dumps(result) if revised else content.decode("utf-8")})
            return files

        self._commit(head, f"Save Wirelog signals {run_id}", signal_files)
        self._published_charts.update(stamps)
        if additions:
            self._pack_index.update(additions)

    def _commit(self, head, message, files):
        for attempt in range(4):
            tree_entries = files(head)
            current = self._request("GET", "/git/commits/" + head).json()["tree"]["sha"]
            # Inline chart files in bounded requests so a large lookup needs only a few writes.
            tree, batch, size = current, [], 0
            for index, entry in enumerate(tree_entries, 1):
                batch.append(entry)
                size += len(entry.get("content", ""))
                if size >= TREE_BATCH_BYTES or index == len(tree_entries):
                    tree = self._request("POST", "/git/trees",
                                         json={"base_tree": tree, "tree": batch}).json()["sha"]
                    batch, size = [], 0
            if tree == current:
                return
            commit = self._request("POST", "/git/commits", json={
                "message": message, "tree": tree, "parents": [head],
            }).json()["sha"]
            update = self._request("PATCH", "/git/refs/heads/archive", json={"sha": commit, "force": False},
                                   allowed=(409, 422))
            if update.status_code == 200:
                return
            # A different publisher may have advanced the archive while our blobs were uploaded.
            new_head = self._head()
            if new_head == head:
                raise ArchiveError(f"GitHub declined the archive update (HTTP {update.status_code}).")
            head = new_head
            if attempt < 3:
                time.sleep(2 ** attempt)
        raise ArchiveError("The archive changed during all four attempts to save this result.")


if __name__ == "__main__":
    ArchivePublisher().publish_signals(Path(sys.argv[1]).read_bytes(), os.environ["GITHUB_RUN_ID"],
                                       os.environ["WIRELOG_SIGNAL_CHART_DIR"])
