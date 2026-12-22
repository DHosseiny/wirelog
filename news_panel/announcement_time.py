"""Original publication times from exchange notices and official X posts."""
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone

from bs4 import Comment

from .trade_times_korea import KST


def reuse_announcement_times(rows, directory):
    """Keep known publication times across local lookups, including temporary publisher outages."""
    linked = [row for row in rows if row.get("channel") == "coin_listing" and row.get("announcement_url")]
    if not directory or not linked:
        return
    try:
        directory.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(directory / "announcement-times.sqlite3", timeout=1)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS notices (url TEXT PRIMARY KEY, published TEXT NOT NULL)")
            for row in linked:
                url = row["announcement_url"]
                if row.get("announcement_at"):
                    db.execute("INSERT OR REPLACE INTO notices VALUES (?, ?)", (url, row["announcement_at"]))
                else:
                    saved = db.execute("SELECT published FROM notices WHERE url = ?", (url,)).fetchone()
                    if saved:
                        row["announcement_at"] = _published(saved[0])
    except (OSError, sqlite3.Error):
        # A read-only or unavailable cache must not prevent a Telegram fallback.
        return


def x_published_at(path):
    """The high bits of an official account's status ID give the publication millisecond."""
    post = re.fullmatch(r"/\w+/status/([1-9][0-9]{14,18})/?", path)
    if not post:
        return None
    milliseconds = (int(post[1]) >> 22) + 1288834974657
    stamp = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=milliseconds)
    return stamp.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _published(value, local_zone=None):
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})?", value
    ):
        return None
    try:
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is None:
            if local_zone is None:
                return None
            stamp = stamp.replace(tzinfo=local_zone)
        return stamp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except (ValueError, OverflowError):
        return None


def upbit_published_at(notice, notice_id):
    """Read the original Upbit API timestamp. listed_at can be a revision."""
    if not isinstance(notice, dict) or not notice_id:
        return None
    key = "id" if str(notice_id).isdecimal() else "uuid"
    if key in notice and str(notice[key]).lower() != str(notice_id).lower():
        return None
    return _published(notice.get("first_listed_at"))


def _bithumb_url(path):
    if isinstance(path, str) and re.fullmatch(r"/notice/[0-9]+", path):
        return "https://feed.bithumb.com" + path
    return None


def bithumb_feed_published_at(notices, path):
    """Match the exact notice in Bithumb's recent notices API, which uses KST."""
    url = _bithumb_url(path)
    if not url or not isinstance(notices, list):
        return None
    stamps = {_published(item.get("published_at"), KST) for item in notices
              if isinstance(item, dict) and item.get("pc_url") == url}
    return stamps.pop() if len(stamps) == 1 else None


def bithumb_published_at(soup, path):
    """Bithumb prints a bare KST timestamp after the notice title, before updates."""
    url = _bithumb_url(path)
    if not url or soup is None:
        return None
    for tag in soup.select('link[rel="canonical"][href], meta[property="og:url"][content]'):
        if tag.get("href", tag.get("content")) not in (url, path):
            return None
    published = soup.select_one('meta[property="article:published_time"][content]')
    if published is not None:
        return _published(published["content"], KST)
    heading = soup.select_one("main h2") or soup.select_one("h2")
    if heading is None:
        return None
    # Only the first text after the title can be the publication line. Never
    # search the article for a date, which could be the scheduled trading time.
    for text in heading.find_all_next(string=True):
        if isinstance(text, Comment) or heading in text.parents or not text.strip():
            continue
        if text.parent.get("itemprop") == "dateModified":
            return None
        return _published(text.strip(), KST)
    return None
