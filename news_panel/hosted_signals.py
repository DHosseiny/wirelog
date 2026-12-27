"""Collect a Signals tab lookup for the hosted panel."""
import json
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor

from .archive_sync import ArchiveError, ArchivePublisher
from .signal_charts import SignalCharts, coin_listing_start
from .signals import COIN_LISTING, SignalFeedError, _event_key, collect_signals, saved_signal_timestamp


def _retry_base(request, publisher):
    """Read the same chain of completed tables as hosted.latestSignals."""
    if (request["lbank_retry"] not in ("only", "refresh") or publisher is None
            or not isinstance(request.get("schema"), str) or not request["schema"]
            or any(type(request.get(key)) is not int or request[key] < 1 for key in ("count", "cached_count"))):
        raise ValueError("Invalid LBank retry request.")
    filters = ("schema", "exchange", "market", "action", "ticker_count", "ticker_limit")
    pages, seen = [], set()
    run = request.get("base_run")
    while True:
        if not isinstance(run, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", run) or run in seen:
            raise ValueError("Invalid saved signals history.")
        seen.add(run)
        page = publisher.read_signals(run)
        query = page.get("query") if isinstance(page, dict) else None
        if (not isinstance(query, dict) or not isinstance(page.get("rows"), list)
                or query.get("include_missing_charts", True) is not request.get("include_missing_charts", True)
                or any(query.get(key) != request.get(key) or type(query.get(key)) is not type(request.get(key))
                       for key in filters)):
            raise ValueError("The saved signals lookup does not match these filters.")
        pages.append(page)
        if "base_run" not in query:
            break
        run = query["base_run"]
    latest = pages[0]
    query = latest["query"]
    saved = query.get("lbank_through_ms")
    requested = request.get("lbank_through_ms", saved)
    if type(saved) is not int or type(requested) is not int or not 1 <= requested <= saved <= 172_800_000:
        raise ValueError("Invalid LBank retry duration.")
    # Keep the entire saved horizon, even when viewing a shorter exit.
    request["lbank_through_ms"] = saved
    retries = _pending_rows(row for page in reversed(pages) for row in page["rows"])
    # A still-pending market may get retried many times. Bypass the previous
    # retry page only if every one of its patches is about to be replaced.
    if (request["lbank_retry"] == query.get("lbank_retry") == "only"
            and query.get("base_run") and retries == latest["rows"]):
        request["base_run"] = query["base_run"]
    return retries, latest.get("resume_after") or latest.get("empty_after")


def _merge_detection(winner, other):
    # A later report may supply the verified detection and its charts.
    verified = other.get("detected_at") and not other.get("detected_source")
    needs_detection = (not winner.get("detected_at") or winner.get("detected_source")
                       or not winner.get("newlistings_url") and other.get("newlistings_url"))
    if winner["action"] != "Listing" or not verified or not needs_detection:
        return winner
    merged = {**winner, "detected_at": other["detected_at"], "newlistings_url": other.get("newlistings_url")}
    merged.pop("detected_source", None)
    if winner.get("channel") != COIN_LISTING:
        for field in ("lbank_chart_key", "lbank_chart_pending", "lbank_miss_key", "chart_key", "chart_pending"):
            if field.startswith("chart_") and not winner.get("chart_key"):
                continue
            merged.pop(field, None)
            if other.get(field):
                merged[field] = other[field]
    return merged


def _pending_rows(rows):
    """Mirror mergeSignalRows so a later patch also supersedes an old pending flag."""
    events, announcements = {}, {}
    for row in rows:
        stamp = saved_signal_timestamp(row)
        mixed = row.get("channel") == COIN_LISTING
        if mixed and row.get("announcement_url") and row.get("announcement_at"):
            announcements[row["announcement_url"]] = row["announcement_at"]
        key = _event_key(row)
        priority = stamp, mixed, row["id"]
        current = events.get(key)
        winner = row
        if current:
            previous, other = current
            if previous < priority:
                priority, winner, other = previous, other, row
            winner = _merge_detection(winner, other)
        events[key] = priority, winner
    pending = []
    for _, row in events.values():
        if row.get("lbank_chart_pending") is not True:
            continue
        row = row.copy()
        if row.get("channel") == COIN_LISTING and not row.get("announcement_at"):
            if published := announcements.get(row.get("announcement_url")):
                row.update(announcement_at=published, start_at=None)
                row["start_at"] = coin_listing_start(row)
        pending.append(row)
    return pending


def lookup(raw, *, defer_lbank=None, publisher=None, directory=None):
    try:
        request = json.loads(raw)
    except (TypeError, ValueError):
        return {"error": "Enter a valid JSON signals request."}
    allowed = {"count", "exchange", "action", "ticker_count", "ticker_limit", "market", "include_missing_charts",
               "lbank_through_ms", "lbank_retry",
               "before_listing", "before_delisting", "before_coin_listing",
               "after_listing", "after_delisting", "after_coin_listing", "cached_count", "oldest", "base_run", "schema"}
    if not isinstance(request, dict) or "count" not in request or request.keys() - allowed:
        return {"error": "Provide a signal count."}
    try:
        if "lbank_retry" in request:
            retries, cursor = _retry_base(request, publisher)
        params = {k: v for k, v in request.items() if k not in ("base_run", "schema", "lbank_retry")}
        if defer_lbank is not None:
            params["defer_lbank"] = defer_lbank
        if request.get("lbank_retry") == "only":
            result = {"rows": []}
            if cursor:
                result["resume_after"] = cursor
        else:
            result = collect_signals(**params)
        if "lbank_retry" in request:
            fresh = {_event_key(row) for row in result["rows"]}
            retries = [row for row in retries if _event_key(row) not in fresh]
            if retries:
                with SignalCharts(directory, lbank_through_ms=request["lbank_through_ms"]) as viewer:
                    viewer.attach_lbank(retries, defer=defer_lbank)
                result["rows"].extend(retries)
                if "empty_after" in result:
                    result["resume_after"] = result.pop("empty_after")
            result["retry_count"] = len(retries)
        return {**result, "query": request}
    except (ValueError, SignalFeedError, ArchiveError) as exc:
        return {"error": str(exc)}


def publish_lookup(raw, run_id, directory, publisher):
    """Make the table available before the last market finishes a long lookup."""
    pending = []
    result = lookup(raw, defer_lbank=pending.extend, publisher=publisher, directory=directory)

    def snapshot(progress=None):
        data = result if progress is None else {**result, "lbank_progress": progress}
        return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()

    if pending and "query" in result:
        # The worker mutates rows as replies arrive. Give the publisher an
        # immutable snapshot and keep at most one upload in flight.
        total, done = len(pending), 0
        last_count, last_time = 0, time.monotonic()
        upload = None
        with ThreadPoolExecutor(max_workers=1) as pool:
            def finish_upload():
                if upload:
                    try:
                        upload.result()
                    except Exception as error:
                        # The final atomic publish retries anything the checkpoint missed.
                        print(f"Skipped a progress update ({type(error).__name__}).", flush=True)

            def checkpoint():
                nonlocal last_count, last_time, upload
                if upload and not upload.done():
                    return
                finish_upload()
                last_count, last_time = done, time.monotonic()
                progress = {"done": done, "total": total}
                upload = pool.submit(publisher.publish_signals, snapshot(progress), run_id, directory, preview=True)
                print(f"LBank histories checked: {done}/{total}", flush=True)

            def completed(row):
                nonlocal done
                done += 1
                if done < total and (done - last_count >= 48 or time.monotonic() - last_time >= 180):
                    checkpoint()

            if total >= 12:
                checkpoint()
            with SignalCharts(directory, lbank_through_ms=result["query"].get("lbank_through_ms")) as viewer:
                viewer.attach_lbank(pending, on_complete=completed)
            finish_upload()
    publisher.publish_signals(snapshot(), run_id, directory)


if __name__ == "__main__":
    publisher = ArchivePublisher()
    # The market reader subprocess has no need for the archive credential.
    os.environ.pop("GITHUB_TOKEN", None)
    publish_lookup(os.environ.get("WIRELOG_REQUEST"), os.environ["GITHUB_RUN_ID"],
                   os.environ["WIRELOG_SIGNAL_CHART_DIR"], publisher)
