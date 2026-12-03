"""Run one Wirelog report on an ephemeral GitHub Actions runner."""
import json
import os
import re
import signal
import sys
import tempfile
import time
from pathlib import Path

from .app import ADAPTERS, JobInput
from .google_sheets import GoogleSheets
from .store import now, write_raw_files
from .worker import Worker


def write_json(path, value):
    with path.open("w", encoding="utf-8", newline="\n") as out:
        json.dump(value, out, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


class HostedStore:
    """The worker's single job, backed by an atomic private archive publication."""

    def __init__(self, root, job, publisher):
        self.root, self.job, self.publisher = root, job, publisher
        self.directory = root / "jobs" / job["id"]
        self.directory.mkdir(parents=True, exist_ok=True)
        self.last_publish = 0.0
        self.pending_results = False
        self.saved_rows = None

    def publish(self):
        write_json(self.directory / "job.json", self.job)
        index = self.root / "index.json"
        previous = json.loads(index.read_text(encoding="utf-8")) if index.exists() else []
        jobs = [job for job in previous if job["id"] != self.job["id"]]
        jobs.append(self.job)
        write_json(index, sorted(jobs, key=lambda job: job["created"], reverse=True))
        self.publisher.publish(self.root, self.job["id"], results=self.pending_results)
        self.pending_results = False
        self.last_publish = time.monotonic()

    def get(self, jid):
        return self.job

    def update(self, jid, **fields):
        self.job.update(fields)
        if set(fields) != {"progress"} or time.monotonic() - self.last_publish >= 40:
            self.publish()

    def save_results(self, jid, filters, posts):
        self.saved_rows = [post.cells() for post in posts]
        write_json(self.directory / "rows.json", self.saved_rows)
        write_raw_files(self.directory / "raw", filters, posts)
        # A retry after an interrupted export can load all its original rows and raw records.
        self.pending_results = True
        self.update(jid, ready=1, status="exporting", result_count=len(posts))

    def rows(self, jid, offset, limit):
        if self.saved_rows is None:
            self.saved_rows = json.loads((self.directory / "rows.json").read_text(encoding="utf-8"))
        return self.saved_rows[offset:offset + limit]


class HostedSheets(GoogleSheets):
    def status(self):
        if not self.token_file.is_file():
            raise RuntimeError("The raw files and rows are saved. Configure the WIRELOG_GOOGLE_TOKEN "
                               "Actions secret, then retry the export.")
        return super().status()


def run_job(root, jid, request, publisher, sheets, *, adapters=ADAPTERS):
    if not re.fullmatch(r"[0-9]+", jid):
        raise ValueError("Expected a numeric GitHub Actions run ID.")
    if publisher.restore(root, jid):
        job = json.loads((root / "jobs" / jid / "job.json").read_text(encoding="utf-8"))
        if job["status"] == "completed":
            return job
    else:
        job = {"id": jid, "created": now(), "target": None, "start_date": None, "end_date": None,
               "filters": {}, "status": "queued", "reason": "", "progress": {}, "ready": 0,
               "sheet_id": "", "creating": 0, "finished": None, "result_count": None}
    store = HostedStore(root, job, publisher)
    if not job["filters"]:
        try:
            spec = JobInput.model_validate_json(request)
            spec.check_filters()
            job.update(spec.model_dump())
        except ValueError as exc:
            store.update(jid, status="failed", reason=str(exc), finished=now())
            return job
    store.update(jid, status="exporting" if job["ready"] else "fetching", reason="", finished=None)
    try:
        Worker(store, sheets, adapters).process(job)
    except KeyboardInterrupt:
        store.update(jid, status="interrupted", reason="The GitHub Actions run was stopped.", finished=now())
    return job


def main():
    from .archive_sync import ArchivePublisher

    def interrupt(signum, frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    with tempfile.TemporaryDirectory() as credentials_directory:
        sheets = HostedSheets(Path(credentials_directory))
        token = os.environ.get("WIRELOG_GOOGLE_TOKEN")
        if token:
            # Keep credentials off the archive. GoogleSheets validates them at export,
            # so an invalid secret still leaves the collected rows and failure reason.
            with sheets.token_file.open("x", encoding="utf-8") as file:
                file.write(token)
        job = run_job(Path(os.environ["WIRELOG_ARCHIVE"]), os.environ["GITHUB_RUN_ID"],
                      os.environ["WIRELOG_REQUEST"], ArchivePublisher(), sheets)
    if job["status"] != "completed":
        sys.exit("The report failed. Open its private job history entry for the reason.")


if __name__ == "__main__":
    from .archive_sync import ArchiveError

    try:
        main()
    except ArchiveError as exc:
        # Archive errors report HTTP codes and configuration names, never response bodies.
        sys.exit(str(exc))
    except Exception as exc:
        sys.exit(f"The runner could not initialize or persist the report ({type(exc).__name__}).")
