import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import pytest

from news_panel import hosted_signals
from news_panel.signals import SignalFeedError


@pytest.mark.parametrize("raw,expected_exchange,expected_action,expected_ticker_count", [
    ('{"count":37}', None, None, None),
    ('{"count":37,"exchange":"Upbit"}', "Upbit", None, None),
    ('{"count":37,"action":"Listing"}', None, "Listing", None),
    ('{"count":37,"exchange":"Upbit","action":"Delisting","ticker_count":"multi"}', "Upbit", "Delisting", "multi"),
])
def test_hosted_signals_returns_collector_result(monkeypatch, raw, expected_exchange, expected_action,
                                               expected_ticker_count):
    rows = [{"ticker": "XYZ"}]

    def collect(count, exchange=None, action=None, ticker_count=None):
        assert count == 37
        assert exchange == expected_exchange
        assert action == expected_action
        assert ticker_count == expected_ticker_count
        return {"rows": rows}

    monkeypatch.setattr(hosted_signals, "collect_signals", collect)
    assert hosted_signals.lookup(raw) == {"rows": rows, "query": json.loads(raw)}


@pytest.mark.parametrize("raw", [None, "invalid", "[]", "{}", '{"count":1,"other":"x"}', '{"count":true}', '{"count":0}',
                                 '{"count":1,"exchange":"unknown"}', '{"count":1,"exchange":[]}',
                                 '{"count":1,"action":"unknown"}', '{"count":1,"action":[]}',
                                 '{"count":1,"market":"Roadmap"}', '{"count":1,"exchange":"Coinbase","market":"Spot"}',
                                 '{"count":1,"include_missing_charts":"false"}', '{"count":1,"include_missing_charts":0}',
                                 '{"count":1,"ticker_count":"unknown"}', '{"count":1,"ticker_count":[]}',
                                 '{"count":1,"ticker_limit":true}', '{"count":1,"ticker_limit":0}',
                                 '{"count":1,"ticker_limit":1.5}', '{"count":1,"ticker_limit":"other"}',
                                 '{"count":1,"lbank_through_ms":false}', '{"count":1,"lbank_through_ms":0}',
                                 '{"count":1,"lbank_through_ms":172800001}', '{"count":1,"lbank_through_ms":1.5}'])
def test_invalid_signals_spec(raw):
    assert hosted_signals.lookup(raw)["error"]


@pytest.mark.parametrize("limit", [2, "first_two", "all"])
def test_hosted_coinbase_roadmap_query_preserves_filter(monkeypatch, limit):
    query = {"count": 3, "exchange": "Coinbase", "market": "Roadmap", "action": "Listing", "ticker_count": "multi",
             "ticker_limit": limit}

    def collect(**params):
        assert params == query
        return {"rows": []}

    monkeypatch.setattr(hosted_signals, "collect_signals", collect)
    assert hosted_signals.lookup(json.dumps(query)) == {"rows": [], "query": query}


def test_incremental_lookup_archives_prefix_reference_and_forwards_only_feed_parameters(monkeypatch):
    feed_params = {"count": 3, "before_listing": 42, "before_delisting": 12, "include_missing_charts": False,
                   "before_coin_listing": 12380, "after_coin_listing": 12393, "lbank_through_ms": 86_400_500}
    query = {**feed_params, "base_run": "99", "schema": "v3"}

    def collect(**params):
        assert params == feed_params
        return {"rows": []}

    monkeypatch.setattr(hosted_signals, "collect_signals", collect)
    assert hosted_signals.lookup(json.dumps(query)) == {"rows": [], "query": query}


def test_feed_failure_reaches_the_archived_result(monkeypatch):
    def unavailable(count):
        raise SignalFeedError("Telegram is unavailable.")

    monkeypatch.setattr(hosted_signals, "collect_signals", unavailable)
    assert hosted_signals.lookup('{"count":20}') == {"error": "Telegram is unavailable."}


SAVED = {"count": 3, "schema": "v3", "action": "Listing", "lbank_through_ms": 86_400_500}
RETRY = {**SAVED, "base_run": "2", "cached_count": 3, "after_listing": 33, "lbank_retry": "only"}


def _row(ticker, post, **fields):
    return {"ticker": ticker, "exchange": "Binance", "market": "Spot", "action": "Listing", "id": post,
            "timestamp": "2025-01-01T00:00:00Z", "channel": "NewListingsFeed", **fields}


def test_retry_only_extends_missing_history_across_pages_without_feeds_or_primary(monkeypatch, tmp_path):
    missing = _row("XYZ", 31, chart_key="cb1-saved", lbank_chart_pending=True)
    pages = {
        "1": {"query": SAVED, "rows": [_row("DONE", 33, lbank_chart_pending=True),
                                       _row("OTHER", 32, chart_pending=True), missing, _row("ABC", 31)]},
        "2": {"query": {**SAVED, "base_run": "1"}, "resume_after": {"listing": 35, "coin_listing": 20},
              "rows": [_row("DONE", 33, lbank_chart_key="lb1-complete"), {**missing, "text": "latest"}]},
    }

    def generate(self, rows, *, lbank_only):
        assert lbank_only and self.directory == tmp_path
        assert self.lbank_through_ms == SAVED["lbank_through_ms"]
        assert [(row["id"], row["ticker"]) for row in rows] == [(31, "XYZ")]
        yield rows[0], {"tk": "XYZ", "us": 1_735_689_600_000_000, "mk": {"v": "lbank_spot", "a": {"s": [0, 86400]}},
                        "lbank_through_ms": self.lbank_through_ms}

    def publish(content, run_id, directory):
        pages[run_id] = json.loads(content)

    publisher = SimpleNamespace(read_signals=pages.__getitem__, publish_signals=publish)
    monkeypatch.setattr(hosted_signals, "collect_signals", lambda **kw: pytest.fail("unexpected feed lookup"))
    monkeypatch.setattr(hosted_signals.SignalCharts, "attach", lambda *args: pytest.fail("unexpected primary lookup"))
    monkeypatch.setattr(hosted_signals.SignalCharts, "_generate", generate)
    hosted_signals.publish_lookup(json.dumps({**RETRY, "lbank_through_ms": 60_000}), "3", tmp_path, publisher)
    result = pages["3"]
    assert result["query"] == RETRY
    assert result["resume_after"] == pages["2"]["resume_after"]
    assert result["retry_count"] == 1
    patch, = result["rows"]
    assert patch["text"] == "latest" and patch["chart_key"] == "cb1-saved" and "lbank_chart_pending" not in patch
    assert patch["lbank_chart_key"].startswith("lb1-listing-31-")
    assert (tmp_path / (patch["lbank_chart_key"] + ".json")).is_file()
    # A concurrent retry from the original base can use the completed file.
    monkeypatch.setattr(hosted_signals.SignalCharts, "_generate", lambda *a, **k: pytest.fail("unexpected fetch"))
    cached = hosted_signals.lookup(json.dumps(RETRY), publisher=publisher, directory=tmp_path)
    assert cached["rows"] == [patch] and cached["retry_count"] == 1
    # A completed patch clears stale pending rows on subsequent retries.
    hosted_signals.publish_lookup(json.dumps({**RETRY, "base_run": "3"}), "4", tmp_path, publisher)
    assert pages["4"]["rows"] == [] and pages["4"]["retry_count"] == 0
    assert pages["4"]["query"]["base_run"] == "3"


@pytest.mark.parametrize("has_new", [True, False])
def test_retry_refresh_collects_incrementally_and_appends_only_nonoverlapping_patches(monkeypatch, tmp_path, has_new):
    query = {**RETRY, "lbank_retry": "refresh"}
    old = [_row("XYZ", 33, lbank_chart_pending=True), _row("ABC", 32, lbank_chart_pending=True)]
    fresh = [_row("NEW", 34, lbank_chart_pending=True), _row("XYZ", 33)] if has_new else []
    page = {"query": SAVED, "rows": old}
    pending = []

    def collect(*, defer_lbank, **params):
        assert params == {k: v for k, v in query.items() if k not in ("base_run", "schema", "lbank_retry")}
        defer_lbank(fresh[:1])
        return {"rows": fresh.copy(), "resume_after" if has_new else "empty_after": {"listing": 36}}

    monkeypatch.setattr(hosted_signals, "collect_signals", collect)
    result = hosted_signals.lookup(json.dumps(query), publisher=SimpleNamespace(read_signals=lambda run: page),
                                   directory=tmp_path, defer_lbank=pending.extend)
    retried = old[1:] if has_new else old
    assert result == {"rows": fresh + retried, "query": query, "resume_after": {"listing": 36},
                      "retry_count": len(retried)}
    assert pending == fresh[:1] + retried
    assert pending[-1] is result["rows"][-1]


def test_retry_keeps_earliest_events_and_uses_verified_detection_and_announcements():
    pending = _row("ABC", 31, lbank_chart_pending=True, chart_key="cb1-stale", lbank_miss_key="lbm1-stale")
    verified = {**pending, "id": 32, "timestamp": "2025-01-01T00:01:00Z", "chart_key": "cb1-linked",
                "detected_at": "2024-12-31T23:59:58Z", "newlistings_url": "https://example.test/abc"}
    verified.pop("lbank_miss_key")
    notice = _row("XYZ", 13, channel="coin_listing", announcement_url="https://example.test/xyz")
    saved = [pending, {**notice, "announcement_at": "2024-12-31T23:59:57Z"},
             _row("SAME", 12, channel="coin_listing", lbank_chart_pending=True),
             _row("same", 34), verified, {**notice, "lbank_chart_pending": True}]
    first, second = hosted_signals._pending_rows(saved)
    assert first["id"] == 31 and first["detected_at"] == verified["detected_at"]
    assert first["chart_key"] == "cb1-linked" and "lbank_miss_key" not in first
    assert second["id"] == 13 and second["start_at"] == "2024-12-31T23:59:57Z"


def test_repeated_unresolved_retry_does_not_grow_history(tmp_path):
    pending = _row("XYZ", 33, lbank_chart_pending=True)
    pages = {"1": {"query": SAVED, "rows": [pending]},
             "2": {"query": {**RETRY, "base_run": "1"}, "rows": [pending], "resume_after": {"listing": 37}}}
    result = hosted_signals.lookup(json.dumps(RETRY), publisher=SimpleNamespace(read_signals=pages.__getitem__),
                                   directory=tmp_path, defer_lbank=lambda rows: None)
    assert result["query"]["base_run"] == "1"
    assert result["rows"] == [pending] and result["resume_after"] == {"listing": 37}


@pytest.mark.parametrize("change", [{"schema": "old"}, {"action": "Delisting"}, {"exchange": "Coinbase"},
                                     {"include_missing_charts": False}, {"ticker_count": "single"}, {"ticker_limit": 2},
                                     {"market": "Roadmap"}, {"base_run": "2"}, {"base_run": "../bad"}])
def test_invalid_or_mismatched_retry_history_never_falls_back_to_full_collection(monkeypatch, change):
    pages = {"1": {"query": {**SAVED, **change}, "rows": []},
             "2": {"query": {**SAVED, "base_run": "1"}, "rows": []}}
    monkeypatch.setattr(hosted_signals, "collect_signals", lambda **kw: pytest.fail("unexpected feed lookup"))
    result = hosted_signals.lookup(json.dumps({**RETRY, "lbank_retry": "refresh"}),
                                   publisher=SimpleNamespace(read_signals=pages.__getitem__))
    assert "error" in result


@pytest.mark.parametrize("change", [{"lbank_retry": "unknown"}, {"lbank_retry": None}, {"base_run": 2},
                                     {"base_run": ""}, {"cached_count": 0}, {"count": True},
                                     {"lbank_through_ms": 86_400_501}])
def test_invalid_retry_request(change):
    result = hosted_signals.lookup(json.dumps({**RETRY, **change}),
                                   publisher=SimpleNamespace(read_signals=lambda run: {"query": SAVED, "rows": []}))
    assert "error" in result


@pytest.mark.parametrize("row", [None, {}, _row("XYZ", "../unsafe"), _row("XYZ", 1, detected_at="2025-01-01"),
                                 _row("XYZ", 1, announcement_url=[]), _row("XYZ", 1, start_at=True)])
def test_invalid_archived_retry_row(row):
    publisher = SimpleNamespace(read_signals=lambda run: {"query": SAVED, "rows": [row]})
    assert "error" in hosted_signals.lookup(json.dumps(RETRY), publisher=publisher)


def test_hosted_full_day_lookup_previews_before_and_during_collection_then_publishes_once(monkeypatch, tmp_path):
    query = {"count": 51, "include_missing_charts": False, "lbank_through_ms": 86_400_500}
    snapshots = []
    initial, partial = Event(), Event()

    class ObservedPool(ThreadPoolExecutor):
        # Synchronize with actual task completion, including Future.done(), without timed sleeps.
        def submit(self, fn, *args, **kwargs):
            event = partial if snapshots else initial
            future = super().submit(fn, *args, **kwargs)
            future.add_done_callback(lambda _: event.set())
            return future

    def collect(*, defer_lbank, **params):
        assert params == query
        rows = [{"ticker": "SAVED", "lbank_chart_key": "lb1-saved"}]
        rows.extend({"ticker": f"COIN{i}", "lbank_chart_pending": True} for i in range(50))
        defer_lbank(rows[1:])
        return {"rows": rows}

    def extend(self, pending, *, on_complete):
        assert self.lbank_through_ms == 86_400_500
        assert self.directory == tmp_path
        assert len(pending) == 50 and initial.wait(5)
        assert len(snapshots) == 1 and snapshots[0][0]
        for i, row in enumerate(pending):
            if i == 48:
                assert partial.wait(5)
                assert len(snapshots) == 2 and snapshots[1][0]
            row.pop("lbank_chart_pending")
            if i != 3:  # A confirmed miss is a finished lookup, too.
                row["lbank_chart_key"] = f"lb1-{i}"
            on_complete(row)

    def publish(content, run_id, directory, *, preview=False):
        snapshots.append((preview, json.loads(content), run_id, directory))

    monkeypatch.setattr(hosted_signals, "ThreadPoolExecutor", ObservedPool)
    monkeypatch.setattr(hosted_signals, "collect_signals", collect)
    monkeypatch.setattr(hosted_signals.SignalCharts, "attach_lbank", extend)
    hosted_signals.publish_lookup(json.dumps(query), "1234", tmp_path, SimpleNamespace(publish_signals=publish))
    assert [preview for preview, *_ in snapshots] == [True, True, False]
    for (preview, data, run_id, directory), done in zip(snapshots, (0, 48, 50), strict=True):
        assert (run_id, directory, data["query"]) == ("1234", tmp_path, query)
        assert data["rows"][0]["lbank_chart_key"] == "lb1-saved"
        assert sum(bool(row.get("lbank_chart_pending")) for row in data["rows"]) == 50 - done
        if preview:
            assert data["lbank_progress"] == {"done": done, "total": 50}
        else:
            assert "lbank_progress" not in data
            assert data["rows"][4] == {"ticker": "COIN3"}
            assert data["rows"][-1]["lbank_chart_key"] == "lb1-49"
