"""Collect a Signals tab lookup for the hosted panel."""
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor

from .archive_sync import ArchivePublisher
from .signal_charts import SignalCharts
from .signals import SignalFeedError, collect_signals


def lookup(raw, *, defer_lbank=None):
    try:
        request = json.loads(raw)
    except (TypeError, ValueError):
        return {"error": "Enter a valid JSON signals request."}
    allowed = {"count", "exchange", "action", "ticker_count", "ticker_limit", "market", "include_missing_charts",
               "lbank_through_ms",
               "before_listing", "before_delisting", "before_coin_listing",
               "after_listing", "after_delisting", "after_coin_listing", "cached_count", "oldest", "base_run", "schema"}
    if not isinstance(request, dict) or "count" not in request or request.keys() - allowed:
        return {"error": "Provide a signal count."}
    try:
        params = {k: v for k, v in request.items() if k not in ("base_run", "schema")}
        if defer_lbank is not None:
            params["defer_lbank"] = defer_lbank
        return {**collect_signals(**params), "query": request}
    except (ValueError, SignalFeedError) as exc:
        return {"error": str(exc)}


def publish_lookup(raw, run_id, directory, publisher):
    """Make the table available before the last market finishes a long lookup."""
    pending = []
    result = lookup(raw, defer_lbank=pending.extend)

    def snapshot(progress=None):
        data = result if progress is None else {**result, "lbank_progress": progress}
        return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()

    if pending:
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
