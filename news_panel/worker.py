import heapq
import threading
from contextlib import closing
from datetime import datetime

from .sources.base import CHANNELS, DISPLAY_ZONE, FeedError, HTTP
from .sources.post_links import post_key
from .store import now


class ShuttingDown(Exception):
    pass


class Reader:
    def __init__(self, channel, name, pages, reopen):
        self.channel, self.name, self.pages, self.reopen = channel, name, pages, reopen
        self.frontier = float("inf")
        self.page_num = self.best_page = self.failures = 0

    def next(self, progress, report, delay):
        while True:
            try:
                if self.pages is None:
                    self.pages = self.reopen()
                page = next(self.pages, None)
                if page is not None:
                    if not page:
                        raise FeedError("An empty page was yielded without an end-of-feed marker.")
                    for post in page:
                        if (post.channel != self.channel or not post.native_id or post.timestamp <= 0
                                or not post.text.strip() or not post.link):
                            raise FeedError(f"Incomplete post {post.native_id!r}.")
                self.page_num += 1
                if self.page_num > self.best_page:
                    self.best_page, self.failures = self.page_num, 0
                return page
            except ShuttingDown:
                raise
            except Exception as exc:
                detail = f"{CHANNELS[self.channel]} / {self.name}, page {self.page_num+1}: {exc}"
                if self.failures >= 3:
                    raise FeedError(f"{detail} (three retries exhausted)") from exc
                self.failures += 1
                progress["retries"] += 1
                progress["activity"] = f"Retry {self.failures}/3 · {detail}"
                report()
                delay(2 ** self.failures)
                # Restart only this publisher stream. Previously seen IDs remain deduplicated.
                self.pages, self.page_num = None, 0


def _midnight_ms(day):
    midnight = datetime.fromisoformat(day).replace(tzinfo=DISPLAY_ZONE)
    return int(midnight.timestamp()) * 1_000


def collect(job, adapters, http, report, delay, check):
    target, cutoff = job["target"], job["created"]
    start = 0
    if target is None:
        start = _midnight_ms(job["start_date"])
        cutoff = min(cutoff, _midnight_ms(job["end_date"]) + 86_400_000 - 1)
    progress = {"sources": {c: {"seen": 0, "selected": 0} for c in job["filters"]},
                "retries": 0, "activity": "Opening publisher feeds"}
    readers, posts, top = [], {}, []
    reposts = set()
    for channel, filters in job["filters"].items():
        def make(channel=channel, filters=filters):
            return dict(adapters[channel].streams(filters, cutoff, http))
        initial = make()
        if not initial:
            raise FeedError(f"{CHANNELS[channel]} returned no feeds for the selected filters.")
        for name, pages in initial.items():
            readers.append(Reader(channel, name, iter(pages), lambda name=name, make=make: iter(make()[name])))
    report(progress)
    while readers:
        check()
        reader = max(readers, key=lambda x: x.frontier)
        boundary = top[0] if target is not None and len(top) == target else start
        if reader.frontier < boundary:
            break
        progress["activity"] = f"Fetching {CHANNELS[reader.channel]} · {reader.name}"
        report(progress)
        page = reader.next(progress, lambda: report(progress), delay)
        if page is None:
            readers.remove(reader)
            continue
        reader.frontier = min(p.timestamp for p in page)
        for p in page:
            if p.timestamp > cutoff:
                continue
            key = p.channel, str(p.native_id)
            if key in reposts:
                continue
            previous = posts.get(key)
            if previous is None:
                progress["sources"][p.channel]["seen"] += 1
            source = post_key(p.source_link)
            if source and source[0] in job["filters"] and source != key:
                reposts.add(key)
                # Another stream may have already shown this ID without its source link.
                if previous is not None:
                    del posts[key]
                    if target is not None:
                        top = heapq.nlargest(target, (post.timestamp for post in posts.values()))
                        heapq.heapify(top)
                    elif previous.timestamp >= start:
                        progress["sources"][p.channel]["selected"] -= 1
                continue
            if previous is not None:
                if p.important is True and previous.important is not True:
                    posts[key] = p
                continue
            posts[key] = p
            if target is None:
                if p.timestamp >= start:
                    progress["sources"][p.channel]["selected"] += 1
            elif len(top) < target:
                heapq.heappush(top, p.timestamp)
            elif p.timestamp > top[0]:
                heapq.heapreplace(top, p.timestamp)
        report(progress)
    if target is not None and len(posts) < target:
        raise FeedError(f"Selected feeds ran out after {len(posts):,} matching posts. Requested {target:,}.")
    result = sorted((p for p in posts.values() if p.timestamp >= start),
                    key=lambda p: (-p.timestamp, p.channel, str(p.native_id)))
    if target is not None:
        del result[target:]
        for p in result:
            progress["sources"][p.channel]["selected"] += 1
    progress["activity"] = "Fetched and ordered all requested posts"
    report(progress)
    return result


class Worker:
    def __init__(self, store, sheets, adapters):
        self.store, self.sheets, self.adapters = store, sheets, adapters
        self.stop_event, self.wake = threading.Event(), threading.Event()
        self.thread = threading.Thread(target=self.run, name="wirelog-collector", daemon=True)

    def check(self):
        if self.stop_event.is_set():
            raise ShuttingDown()

    def delay(self, seconds):
        if self.stop_event.wait(seconds):
            raise ShuttingDown()

    def start(self):
        self.store.interrupt()
        if self.sheets.status()["connected"]:
            self.store.queue_exports()
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        self.wake.set()
        self.thread.join(timeout=3)

    def run(self):
        while not self.stop_event.is_set():
            job = self.store.claim()
            if job:
                self.process(job)
            else:
                self.wake.wait(1)
                self.wake.clear()

    def process(self, job):
        jid = job["id"]
        try:
            if not job["ready"]:
                with closing(HTTP()) as http:
                    result = collect(job, self.adapters, http,
                        lambda p: self.store.update(jid, progress=p), self.delay, self.check)
                self.check()
                self.store.save_results(jid, job["filters"], result)
            if not self.sheets.status()["connected"]:
                self.store.update(jid, status="waiting_google", reason="Posts and raw files are ready. Connect Google to create the Sheet.")
                # Consent can finish between checking the account and publishing this state.
                if self.sheets.status()["connected"]:
                    self.store.queue_exports(jid)
                    self.wake.set()
                return
            for attempt in range(4):
                self.check()
                try:
                    self.sheets.export(self.store, jid)
                    break
                except Exception as exc:
                    if attempt == 3:
                        raise RuntimeError(f"Google export failed after three retries: {exc}") from exc
                    p = self.store.get(jid)["progress"]
                    p["retries"] = p.get("retries", 0) + 1
                    p["activity"] = f"Google export retry {attempt+1}/3 · {exc}"
                    self.store.update(jid, progress=p)
                    self.delay(2 ** (attempt + 1))
            self.store.update(jid, status="completed", reason="", finished=now())
        except ShuttingDown:
            self.store.update(jid, status="interrupted", reason="The local service stopped before this job finished.", finished=now())
        except Exception as exc:
            self.store.update(jid, status="failed", reason=str(exc) or type(exc).__name__, finished=now())
