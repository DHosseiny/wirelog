import heapq
import threading
from collections import defaultdict, deque
from contextlib import closing
from dataclasses import replace
from datetime import datetime

from .originals import recover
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


def _ordered_posts(readers, start, cutoff, progress, report, delay, check):
    posts, pending = {}, []
    while readers or pending:
        reader = max(readers, key=lambda x: x.frontier, default=None)
        # Wait for every stream to pass this timestamp, including ties and
        # copies of the same ID with a source link or an importance flag.
        if pending and (reader is None or -pending[0][0] > reader.frontier):
            _, key = heapq.heappop(pending)
            post, source = posts[key]
            yield key, post, source
            continue
        if reader.frontier < start:
            break
        check()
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
            source = post_key(p.source_link)
            if source == key:
                source = None
            if key in posts:
                previous, previous_source = posts[key]
                # Retain the linked copy even when the importance flag
                # came from another stream that omitted its source URL.
                if previous_source or source:
                    linked = previous if previous_source else p
                    if previous.important is True or p.important is True:
                        linked = replace(linked, important=True)
                    posts[key] = linked, previous_source or source
                elif p.important is True and previous.important is not True:
                    posts[key] = p, None
                continue
            posts[key] = p, source
            progress["sources"][p.channel]["seen"] += 1
            if p.timestamp >= start:
                heapq.heappush(pending, (-p.timestamp, key))
                if start:
                    progress["sources"][p.channel]["selected"] += 1
        report(progress)


def _select_posts(ordered, target):
    selected = {}
    reposts = defaultdict(list)
    for key, post, source in ordered:
        if source not in selected:
            # An original entering the result displaces its reposts. If one
            # of those was itself cited, its own copies now lack a source.
            include = deque([(key, post)])
            while include:
                original, item = include.popleft()
                selected[original] = item
                for copy, _ in reposts.get(original, ()):
                    del selected[copy]
                    include.extend(reposts.get(copy, ()))
                if len(selected) == target:
                    return selected
        if source is not None:
            reposts[source].append((key, post))
    return selected


def _refill(posts, ordered):
    # A recovered original can also appear on a later page of the regular feed.
    for key, post in posts.items():
        source = post_key(post.source_link)
        yield key, post, source if source != key else None
    for key, post, source in ordered:
        if key not in posts:
            yield key, post, source


def collect(job, adapters, http, report, delay, check):
    target, cutoff = job["target"], job["created"]
    start = 0
    if target is None:
        start = _midnight_ms(job["start_date"])
        cutoff = min(cutoff, _midnight_ms(job["end_date"]) + 86_400_000 - 1)
    progress = {"sources": {c: {"seen": 0, "selected": 0} for c in job["filters"]},
                "retries": 0, "activity": "Opening publisher feeds"}
    readers = []
    for channel, filters in job["filters"].items():
        def make(channel=channel, filters=filters):
            return dict(adapters[channel].streams(filters, cutoff, http))
        initial = make()
        if not initial:
            raise FeedError(f"{CHANNELS[channel]} returned no feeds for the selected filters.")
        for name, pages in initial.items():
            readers.append(Reader(channel, name, iter(pages), lambda name=name, make=make: iter(make()[name])))
    report(progress)
    ordered = _ordered_posts(readers, start, cutoff, progress, report, delay, check)
    posts = _select_posts(ordered, target)
    cache = {}
    while recover(posts, adapters, http, start, cutoff, progress, report, check, cache):
        # Several reposts can point to the same missing original. Refill the
        # remaining places from the same feed cursors, without restarting.
        posts = _select_posts(_refill(posts, ordered), target)
    if target is not None and len(posts) < target:
        raise FeedError(f"Selected feeds ran out after {len(posts):,} matching posts. Requested {target:,}.")
    if cache:
        progress["originals"] = {
            "recovered": sum(key in posts and original is not None for key, (original, _) in cache.items()),
            "kept": sum(bool(post.repost_note) for post in posts.values()),
        }
    result = sorted(posts.values(), key=lambda p: (-p.timestamp, p.channel, str(p.native_id)))
    for counts in progress["sources"].values():
        counts["selected"] = 0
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
