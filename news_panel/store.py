import json
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from .sources.base import DISPLAY_ZONE


def now():
    return time.time_ns() // 1_000_000


def history_rows(posts):
    """Append the source publication time in milliseconds when the job identifies it."""
    published = {post.link: post.timestamp for post in posts}
    for post in posts:
        row = post.cells()
        source_time = post.source_timestamp
        if source_time is None and isinstance(post.source_link, str) and post.source_link != post.link:
            source_time = published.get(post.source_link)
        if source_time is not None:
            row.append(source_time)
        if post.repost_note:
            # Keep the optional source time and provider at indexes 9 and 10.
            row.extend([None] * (11 - len(row)))
            row.append(post.repost_note)
        yield row


def write_raw_files(directory, filters, posts):
    directory.mkdir(parents=True, exist_ok=True)
    for channel in filters:
        path = directory / f"{channel}.txt"
        tmp = path.with_suffix(".tmp")
        with tmp.open("w", encoding="utf-8", newline="\n") as out:
            for post in posts:
                if post.channel == channel:
                    out.write(json.dumps(post.raw, ensure_ascii=False, separators=(",", ":")) + "\n")
        os.replace(tmp, path)


class Store:
    def __init__(self, path):
        self.root = Path(path)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = self.root / "archive.sqlite3"
        with self.db() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                BEGIN IMMEDIATE;
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, created INTEGER NOT NULL, target INTEGER NOT NULL,
                    filters TEXT NOT NULL, status TEXT NOT NULL, reason TEXT DEFAULT '',
                    progress TEXT DEFAULT '{}', ready INTEGER DEFAULT 0,
                    sheet_id TEXT DEFAULT '', creating INTEGER DEFAULT 0, finished INTEGER,
                    start_date TEXT, end_date TEXT, result_count INTEGER);
                CREATE TABLE IF NOT EXISTS results (
                    job TEXT NOT NULL, position INTEGER NOT NULL, cells TEXT NOT NULL,
                    PRIMARY KEY(job, position));
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(jobs)")}
            for name, kind in (("start_date", "TEXT"), ("end_date", "TEXT"), ("result_count", "INTEGER")):
                if name not in columns:
                    db.execute(f"ALTER TABLE jobs ADD COLUMN {name} {kind}")
            db.execute("""UPDATE jobs SET result_count=(SELECT COUNT(*) FROM results WHERE job=jobs.id)
                          WHERE ready=1 AND result_count IS NULL""")

    @contextmanager
    def db(self):
        conn = sqlite3.connect(self.path, timeout=15)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def create(self, target, filters, start_date=None, end_date=None):
        jid = uuid.uuid4().hex
        with self.db() as db:
            # Older archives require a non-null target; date-range jobs have no count limit.
            db.execute("INSERT INTO jobs(id,created,target,filters,status,start_date,end_date) VALUES(?,?,?,?,?,?,?)",
                       (jid, now(), target if target is not None else 0, json.dumps(filters), "queued", start_date, end_date))
        return jid

    @staticmethod
    def unpack(row):
        if row is None:
            return None
        data = dict(row)
        for field in ("filters", "progress"):
            data[field] = json.loads(data[field])
        if data["start_date"] is not None:
            data["target"] = None
        return data

    def get(self, jid):
        with self.db() as db:
            return self.unpack(db.execute("SELECT * FROM jobs WHERE id=?", (jid,)).fetchone())

    def history(self, offset, limit):
        with self.db() as db:
            rows = db.execute("SELECT * FROM jobs ORDER BY created DESC, rowid DESC LIMIT ? OFFSET ?",
                              (limit, offset)).fetchall()
            return {"jobs": [self.unpack(r) for r in rows], "total": db.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]}

    def update(self, jid, **fields):
        allowed = {"status", "reason", "progress", "ready", "sheet_id", "creating", "finished"}
        if not fields or set(fields) - allowed:
            raise ValueError("Invalid job update")
        if "progress" in fields:
            fields["progress"] = json.dumps(fields["progress"])
        assignments = ", ".join(f"{key}=?" for key in fields)
        with self.db() as db:
            db.execute(f"UPDATE jobs SET {assignments} WHERE id=?", (*fields.values(), jid))

    def claim(self):
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM jobs WHERE status IN ('queued','export_queued') ORDER BY created,rowid LIMIT 1").fetchone()
            if row:
                db.execute("UPDATE jobs SET status=?,reason='',finished=NULL WHERE id=?",
                           ("exporting" if row["ready"] else "fetching", row["id"]))
            return self.unpack(row)

    def interrupt(self):
        with self.db() as db:
            db.execute("UPDATE jobs SET status='interrupted',reason=?,finished=? WHERE status IN ('fetching','exporting')",
                       ("The local service stopped before this job finished.", now()))

    def queue_exports(self, jid=None):
        with self.db() as db:
            if jid:
                return db.execute("""UPDATE jobs SET status='export_queued',reason='',finished=NULL
                                  WHERE id=? AND ready=1 AND status IN ('failed','waiting_google','interrupted')""", (jid,)).rowcount
            return db.execute("UPDATE jobs SET status='export_queued' WHERE status='waiting_google' AND ready=1").rowcount

    def raw_path(self, jid, channel):
        return self.root / "jobs" / jid / f"{channel}.txt"

    def save_results(self, jid, filters, posts):
        write_raw_files(self.root / "jobs" / jid, filters, posts)
        with self.db() as db:
            db.executemany("INSERT INTO results VALUES(?,?,?)",
                           ((jid, i, json.dumps(row, ensure_ascii=False)) for i, row in enumerate(history_rows(posts))))
            db.execute("UPDATE jobs SET ready=1,status='exporting',result_count=? WHERE id=?", (len(posts), jid))

    def rows(self, jid, offset, limit):
        with self.db() as db:
            rows = [json.loads(r[0]) for r in db.execute(
                "SELECT cells FROM results WHERE job=? AND position>=? ORDER BY position LIMIT ?", (jid, offset, limit))]
        for row in rows:
            if row[1].endswith("Z"):
                row[1] = datetime.fromisoformat(row[1]).astimezone(DISPLAY_ZONE).isoformat(timespec="milliseconds")
        return rows
