import json
from io import StringIO
from types import SimpleNamespace

import pytest

from news_panel.signal_charts import SignalCharts, SignalFeedError, _chart_key, _valid_chart


def test_coin_listing_chart_start_controls_worker_input_validation_and_cache(tmp_path):
    row = {"ticker": "ONE", "market": "Spot", "exchange": "Upbit", "action": "Listing", "id": 5,
           "channel": "coin_listing", "timestamp": "2026-11-13T04:46:42Z", "detected_at": "2026-11-13T04:46:40Z"}
    announced = {**row, "start_at": "2026-11-13T04:46:41.123456Z"}
    telegram = {**row, "start_at": row["timestamp"]}
    chart = {"tk": "ONE", "us": 1794545201123456, "mk": {"q": 1}}
    assert _valid_chart(chart, announced)
    assert _valid_chart(chart, {**row, "announcement_at": announced["start_at"]})
    assert _valid_chart({**chart, "us": 1794545202000000}, {**row, "announcement_at": "invalid"})
    assert not _valid_chart(chart, telegram)
    assert _valid_chart({**chart, "us": 1794545202000000}, row)
    assert _chart_key(announced) == _chart_key({**announced, "detected_at": None})
    assert _chart_key(announced) != _chart_key(telegram) == _chart_key(row)
    assert _chart_key(row) != _chart_key({**row, "channel": "NewListingsFeed", "detected_at": row["timestamp"]})

    viewer = SignalCharts(tmp_path)
    viewer.process = SimpleNamespace(stdin=StringIO(), stdout=StringIO('{"chart":null}\n' * 2), kill=lambda: None)
    assert list(viewer._generate([announced, row])) == [None, None]
    queries = [json.loads(line) for line in viewer.process.stdin.getvalue().splitlines()]
    assert [query["start_at"] for query in queries] == [announced["start_at"], row["timestamp"]]


def test_lbank_worker_is_optional_and_one_pair_failure_does_not_break_the_batch(tmp_path):
    rows = [{"id": 5, "ticker": ticker, "market": "Spot", "exchange": "Upbit", "action": "Delisting",
             "channel": "coin_listing", "timestamp": "2026-11-13T04:46:42Z", "start_at": "2026-11-13T04:46:41Z"}
            for ticker in ("ONE", "TWO")]
    second = {"tk": "TWO", "us": 1794545201000000, "mk": {"v": "lbank_spot", "a": {"s": [-1, 1]}}}
    viewer = SignalCharts(tmp_path)
    output = '{"error":"unavailable"}\n' + json.dumps({"chart": second}) + "\n"
    viewer.process = SimpleNamespace(stdin=StringIO(), stdout=StringIO(output), kill=lambda: None)
    viewer.attach_lbank(rows)
    queries = [json.loads(line) for line in viewer.process.stdin.getvalue().splitlines()]
    assert all(query["lbank_only"] and query["start_at"] == rows[0]["start_at"] for query in queries)
    assert rows[0]["lbank_chart_pending"] and "lbank_chart_key" not in rows[0]
    assert rows[1]["lbank_chart_key"].startswith("lb1-delisting-5-")


def test_short_primary_reuses_main_chart_and_requests_fine_prices_up_to_delayed_exit(tmp_path):
    row = {"ticker": "ONE", "market": "Spot", "exchange": "Coinbase", "action": "Listing", "id": 5,
           "timestamp": "2026-11-13T04:46:41Z"}
    primary = {"tk": "ONE", "us": 1794545201000000, "stats": {"coverage_s": 86_400},
               "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, 1200], "c": [100, 1]},
                      "tr": {"t": [-10, 1_200_000_010], "p": [100, 1]}, "d": {"s": [86340], "c": [110]}}}
    path = tmp_path / f"{_chart_key(row)}.json"
    path.write_text(json.dumps(primary))
    with SignalCharts(tmp_path, lbank_through_ms=1_200_000) as viewer:
        viewer.attach([row])
        viewer.attach_lbank([row])
        assert viewer.process is None
        assert "lbank_chart_key" not in row

    viewer = SignalCharts(tmp_path, lbank_through_ms=1_200_500)
    extended = {"tk": "ONE", "us": primary["us"], "lbank_through_ms": 1_200_500, "lbank_coverage_ms": 1_201_000,
                "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, 1201], "c": [100, 2]}}}
    viewer.process = SimpleNamespace(stdin=StringIO(), stdout=StringIO(json.dumps({"chart": extended}) + "\n"),
                                     kill=lambda: None)
    viewer.attach([row])
    viewer.attach_lbank([row])
    query = json.loads(viewer.process.stdin.getvalue())
    assert query["lbank_only"] and query["lbank_through_ms"] == 1_200_500
    assert path.stem == row["chart_key"] and json.loads(path.read_text()) == primary
    saved = tmp_path / f"{row['lbank_chart_key']}.json"
    assert json.loads(saved.read_text()) == extended
    with SignalCharts(tmp_path, lbank_through_ms=1_200_500) as viewer:
        viewer.attach([row])
        viewer.attach_lbank([row])
        assert viewer.process is None
        assert row["lbank_chart_key"] == saved.stem


def test_legacy_lbank_cache_is_reused_or_extended_without_losing_saved_history(tmp_path, monkeypatch):
    row = {"ticker": "ONE", "market": "Spot", "exchange": "Upbit", "action": "Listing", "id": 5,
           "timestamp": "2026-11-13T04:46:41Z"}
    old_key = _chart_key(row, lbank_only=True)
    old_chart = {"tk": "ONE", "us": 1794545201000000, "stats": {"coverage_s": 3600},
                 "mk": {"v": "lbank_spot", "q": 1, "tr": {"t": [-10, 3_600_000_010], "p": [100, 1]}}}
    path = tmp_path / f"{old_key}.json"
    path.write_text(json.dumps(old_chart))
    requests = []

    def generate(self, rows, *, lbank_only):
        assert lbank_only and rows == [row]
        requests.append(self.lbank_through_ms)
        if len(requests) == 1:
            raise SignalFeedError("Temporary worker error.")
        else:
            yield row, {**old_chart, "stats": {"coverage_s": 7201}, "lbank_through_ms": self.lbank_through_ms,
                        "mk": {"v": "lbank_spot", "q": 1, "tr": {"t": [-10, 7_201_000_010], "p": [100, 5]}}}

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    for through in (1_200_500, 3_600_500, 7_200_500):
        with SignalCharts(tmp_path, lbank_through_ms=through) as viewer:
            viewer.attach_lbank([row])
        assert (row["lbank_chart_key"] == old_key) == (through < 7_200_500)
        assert bool(row.get("lbank_chart_pending")) == (through == 3_600_500)
    assert requests == [3_600_500, 7_200_500]
    assert json.loads(path.read_text()) == old_chart


def test_lbank_replies_refill_six_slots_without_waiting_for_the_first_coin(tmp_path):
    rows = [{"id": i + 1, "ticker": f"COIN{i}", "market": "Spot", "exchange": "Upbit",
             "action": "Listing", "timestamp": "2026-11-13T04:46:41Z"} for i in range(9)]
    through = 86_400_500
    order = [4, 6, 7, 8, 2, 1, 3, 5, 0]
    sent = StringIO()
    done = []

    def reply():
        queries = [json.loads(line) for line in sent.getvalue().splitlines()]
        assert [q["lbank_request_id"] for q in queries] == list(range(min(6 + len(done), len(rows))))
        assert all(q["lbank_through_ms"] == through for q in queries)
        i = order[len(done)]
        if i == 1:
            return json.dumps({"lbank_request_id": i, "error": "temporary outage"}) + "\n"
        chart = {"tk": rows[i]["ticker"], "us": 1794545201000000, "lbank_through_ms": through,
                 "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, 86401], "c": [100, 1]}}}
        return json.dumps({"lbank_request_id": i, "chart": None if i == 2 else chart, "lbank_unavailable": i == 2}) + "\n"

    def complete(row):
        i = order[len(done)]
        assert row is rows[i]
        assert bool(row.get("lbank_chart_pending")) == (i == 1)
        assert all(rows[j].get("lbank_chart_pending") for j in order[len(done) + 1:])
        if i in (1, 2):
            assert "lbank_chart_key" not in row
            assert ("lbank_miss_key" in row) == (i == 2)
        else:
            assert (tmp_path / f"{row['lbank_chart_key']}.json").exists()
        done.append(i)

    viewer = SignalCharts(tmp_path, lbank_through_ms=through)
    viewer.process = SimpleNamespace(stdin=sent, stdout=SimpleNamespace(readline=reply), kill=lambda: None)
    viewer.attach_lbank(rows, on_complete=complete)
    assert done == order


def test_failed_worker_preserves_confirmed_miss_and_marks_unanswered_rows_for_retry(tmp_path):
    rows = [{"id": i + 1, "ticker": f"COIN{i}", "market": "Spot", "exchange": "Upbit",
             "action": "Listing", "timestamp": "2026-11-13T04:46:41Z"} for i in range(3)]
    reply = '{"lbank_request_id":1,"chart":null,"lbank_unavailable":true}\n'
    viewer = SignalCharts(tmp_path)
    viewer.process = SimpleNamespace(stdin=StringIO(), stdout=StringIO(reply * 2), kill=lambda: None)
    done = []
    viewer.attach_lbank(rows, on_complete=done.append)
    assert done == [rows[1]]
    assert [row.get("lbank_chart_pending") for row in rows] == [True, None, True]


def test_defer_lbank_reuses_only_verified_complete_history_covering_the_requested_exit(tmp_path):
    rows = [{"id": 5, "ticker": ticker, "market": "Spot", "exchange": "Upbit", "action": "Listing",
             "timestamp": "2026-11-13T04:46:41Z"} for ticker in ("READY", "SHORT", "PARTIAL", "WRONG", "PRIMARY")]
    for row in rows:
        ticker = row["ticker"]
        longer = 86_400_500
        if ticker == "PRIMARY":
            key = row["chart_key"] = _chart_key(row)
        else:
            source = {**row, "market": "Futures"} if ticker == "WRONG" else row
            key = _chart_key(source, lbank_only=True, lbank_through_ms=longer)
        seconds = 1200 if ticker == "SHORT" else 86401
        chart = {"tk": ticker, "us": 1794545201000000, "lbank_through_ms": longer,
                 "lbank_coverage_ms": seconds * 1000, "incomplete": ticker == "PARTIAL",
                 "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, seconds], "c": [100, 1]}}}
        (tmp_path / f"{key}.json").write_text(json.dumps(chart))
    pending = []
    with SignalCharts(tmp_path, lbank_through_ms=1_200_500) as viewer:
        viewer.attach_lbank(rows, defer=pending.extend)
        assert viewer.process is None
    assert rows[0]["lbank_chart_key"] == _chart_key(rows[0], lbank_only=True, lbank_through_ms=86_400_500)
    assert pending == rows[1:4]
    assert all(row["lbank_chart_pending"] for row in pending)
    assert "lbank_chart_key" not in rows[4] and "lbank_chart_pending" not in rows[4]


def lbank_row(**fields):
    return {"ticker": "ONE", "market": "Spot", "exchange": "Upbit", "action": "Listing", "id": 5,
            "timestamp": "2026-11-13T04:46:41Z", **fields}


def lbank_worker(directory, *replies, through=1_200_500):
    viewer = SignalCharts(directory, lbank_through_ms=through)
    lines = "".join(json.dumps({"lbank_request_id": i, **reply}) + "\n" for i, reply in enumerate(replies))
    viewer.process = SimpleNamespace(stdin=StringIO(), stdout=StringIO(lines), kill=lambda: None)
    return viewer


confirmed_miss = {"chart": None, "lbank_unavailable": True}


def test_verified_miss_is_reused_across_durations_only_for_the_exact_signal(tmp_path):
    row = lbank_row(channel="coin_listing", start_at="2026-11-13T04:46:40.123456Z")
    pending = []
    with SignalCharts(tmp_path, lbank_through_ms=1_200_500) as viewer:
        viewer.attach_lbank([row], defer=pending.extend)
    assert pending == [row] and row["lbank_chart_pending"]
    done = []
    lbank_worker(tmp_path, confirmed_miss).attach_lbank(pending, on_complete=done.append)
    assert done == [row]
    key = _chart_key(row, lbank_only=True).replace("lb1-", "lbm1-", 1)
    assert row["lbank_miss_key"] == key
    assert "lbank_chart_key" not in row and "lbank_chart_pending" not in row
    marker, = tmp_path.glob("*.json")
    assert marker.stem == key
    assert json.loads(marker.read_bytes()) == {"version": 1, "key": key, "tk": "ONE",
                                              "us": 1794545200123456, "lbank_unavailable": True}
    for through in (None, 60_500, 86_400_500):
        repeat = {**row, "lbank_chart_pending": True}
        changed = [{**row, **change} for change in (
            {"id": 6}, {"ticker": "TWO"}, {"exchange": "Bithumb"}, {"market": "Futures"},
            {"action": "Delisting"}, {"start_at": "2026-11-13T04:46:40.123457Z"},
        )]
        pending = []
        with SignalCharts(tmp_path, lbank_through_ms=through) as viewer:
            viewer.attach_lbank([repeat, *changed], defer=pending.extend)
            assert viewer.process is None
        assert repeat == row
        assert pending == changed and all("lbank_miss_key" not in item for item in changed)


def test_inconclusive_worker_responses_remain_retryable_alongside_cached_misses(tmp_path):
    replies = [{"chart": None}, {**confirmed_miss, "lbank_unavailable": 1}, {**confirmed_miss, "encours": True},
               {**confirmed_miss, "incomplete": True}, {**confirmed_miss, "error": "timeout"}, confirmed_miss]
    rows = [lbank_row(id=i + 1) for i in range(len(replies))]
    lbank_worker(tmp_path, *replies).attach_lbank(rows)
    assert all(item["lbank_chart_pending"] and "lbank_miss_key" not in item for item in rows[:-1])
    assert "lbank_chart_pending" not in rows[-1]
    assert [file.stem for file in tmp_path.glob("*.json")] == [rows[-1]["lbank_miss_key"]]
    retry = []
    with SignalCharts(tmp_path, lbank_through_ms=1_200_500) as viewer:
        viewer.attach_lbank(rows, defer=retry.extend)
    assert retry == rows[:-1]
    # The worker stops before replying. This does not invalidate a cached decision.
    lbank_worker(tmp_path).attach_lbank(rows)
    assert all(item["lbank_chart_pending"] for item in rows[:-1])
    assert "lbank_chart_pending" not in rows[-1]


def test_damaged_missing_or_mismatched_miss_files_are_rechecked_and_repaired(tmp_path):
    row = lbank_row()
    lbank_worker(tmp_path, confirmed_miss).attach_lbank([row])
    path = tmp_path / (row["lbank_miss_key"] + ".json")
    marker = json.loads(path.read_bytes())
    for bad in (None, "{", [], {"tk": "TWO"}, {"us": marker["us"] + 1}, {"version": 2}, {"version": True},
                {"key": "lbm1-other"}, {"lbank_unavailable": 1}, {"incomplete": True}):
        if bad is None:
            path.unlink()
        else:
            path.write_text(bad if isinstance(bad, str) else json.dumps({**marker, **bad} if isinstance(bad, dict) else bad))
        viewer = lbank_worker(tmp_path, confirmed_miss)
        viewer.attach_lbank([row])
        assert viewer.process.stdin.getvalue()
        assert row["lbank_miss_key"] == marker["key"] and "lbank_chart_pending" not in row
        assert json.loads(path.read_bytes()) == marker


def test_complete_full_day_history_wins_over_a_miss_and_a_legacy_primary_flag(tmp_path):
    row = lbank_row()
    lbank_worker(tmp_path, confirmed_miss).attach_lbank([row])
    primary = {"tk": "ONE", "us": 1794545201000000, "lbank_unavailable": True,
               "mk": {"v": "binance_perp", "q": 1, "tr": {"t": [-10, 20], "p": [100, 1]}}}
    (tmp_path / f"{_chart_key(row)}.json").write_text(json.dumps(primary))
    key = _chart_key(row, lbank_only=True, lbank_through_ms=86_400_500)
    saved = {"tk": "ONE", "us": 1794545201000000, "lbank_through_ms": 86_400_500,
             "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, 86401], "c": [100, 1]}}}
    (tmp_path / f"{key}.json").write_text(json.dumps(saved))
    for through in (None, 1_200_500, 86_400_500):
        with SignalCharts(tmp_path, lbank_through_ms=through) as viewer:
            viewer.attach([row])
            viewer.attach_lbank([row], defer=lambda _: pytest.fail("A complete history was already available"))
        assert row["chart_key"] == _chart_key(row) and row["lbank_chart_key"] == key
        assert "lbank_miss_key" not in row and "lbank_chart_pending" not in row


@pytest.mark.parametrize("source, flags", [
    ("legacy", {}), ("legacy", {"incomplete": True}), ("legacy", {"encours": True}),
    ("primary", {}), ("primary", {"incomplete": True}), ("other", {}), ("other", {"incomplete": True}),
    ("exact", {"encours": True}),
])
def test_lost_extension_preserves_partial_prices_and_never_becomes_a_miss(tmp_path, source, flags):
    row = lbank_row()
    target = 86_400_500
    through = {"other": 1_200_500, "exact": target}.get(source)
    key = _chart_key(row, lbank_only=source != "primary", lbank_through_ms=through)
    if source == "primary":
        row["chart_key"] = key
    seconds = 86401 if flags else 1201
    chart = {"tk": "ONE", "us": 1794545201000000, **flags,
             "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, seconds], "c": [100, 1]}}}
    if through:
        chart["lbank_through_ms"] = through
    path = tmp_path / f"{key}.json"
    path.write_text(json.dumps(chart))
    pending = []
    with SignalCharts(tmp_path, lbank_through_ms=target) as viewer:
        viewer.attach_lbank([row], defer=pending.extend)
    assert pending == [row] and row["lbank_chart_pending"]
    lbank_worker(tmp_path, confirmed_miss, through=target).attach_lbank(pending)
    assert row["chart_key" if source == "primary" else "lbank_chart_key"] == key
    assert row["lbank_chart_pending"] and "lbank_miss_key" not in row
    assert list(tmp_path.glob("*.json")) == [path] and json.loads(path.read_bytes()) == chart


def test_shorter_snapshot_cannot_replace_the_saved_day_during_retry(tmp_path):
    row = lbank_row()
    through = 86_400_500
    key = _chart_key(row, lbank_only=True, lbank_through_ms=through)
    saved = {"tk": "ONE", "us": 1794545201000000, "lbank_through_ms": through, "incomplete": True,
             "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, 86401], "c": [100, 1]}}}
    path = tmp_path / f"{key}.json"
    path.write_text(json.dumps(saved))
    shorter = {**saved, "incomplete": False,
               "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, 120], "c": [100, 1]}}}
    lbank_worker(tmp_path, {"chart": shorter}, through=through).attach_lbank([row])
    assert row["lbank_chart_key"] == key and row["lbank_chart_pending"]
    assert json.loads(path.read_bytes()) == saved


@pytest.mark.parametrize("flags, settled", [
    ({}, False), ({"lbank_unavailable_verified": True}, True),
    ({"lbank_unavailable_verified": True, "encours": True}, False),
    ({"lbank_unavailable_verified": True, "incomplete": True}, False),
])
def test_only_verified_completed_primary_misses_are_durable(tmp_path, flags, settled):
    row = lbank_row()
    row["chart_key"] = _chart_key(row)
    primary = {"tk": "ONE", "us": 1794545201000000, "lbank_unavailable": True, **flags,
               "mk": {"v": "binance_spot", "q": 1, "a": {"s": [-1, 600], "c": [100, 2]}}}
    path = tmp_path / (row["chart_key"] + ".json")
    path.write_text(json.dumps(primary))
    pending = []
    with SignalCharts(tmp_path, lbank_through_ms=86_400_500) as viewer:
        viewer.attach_lbank([row], defer=pending.extend)
    assert pending == ([] if settled else [row])
    assert ("lbank_chart_pending" in row) != settled
    assert ("lbank_miss_key" in row) == settled
    assert [file.stem for file in tmp_path.glob("lbm1-*.json")] == ([row["lbank_miss_key"]] if settled else [])
    assert json.loads(path.read_bytes()) == primary


@pytest.mark.parametrize("partial", [None, "legacy", "alternate"])
def test_settled_short_market_is_not_retried_for_the_same_exit(tmp_path, partial):
    row = lbank_row()
    through = 1_200_500
    key = _chart_key(row, lbank_only=True, lbank_through_ms=through)
    closed = {"tk": "ONE", "us": 1794545201000000, "lbank_through_ms": through,
              "mk": {"v": "lbank_spot", "q": 1, "a": {"s": [-1, 120], "c": [100, 1]}}}
    (tmp_path / f"{key}.json").write_text(json.dumps(closed))
    if partial:
        retry = {**closed, "encours": True, "lbank_coverage_ms": 3_600_000}
        other = 86_400_500 if partial == "alternate" else None
        retry["lbank_through_ms"] = other
        other_key = _chart_key(row, lbank_only=True, lbank_through_ms=other)
        (tmp_path / f"{other_key}.json").write_text(json.dumps(retry))
    with SignalCharts(tmp_path, lbank_through_ms=through) as viewer:
        viewer.attach_lbank([row], defer=lambda _: pytest.fail("The exact interval was already checked"))
    assert row["lbank_chart_key"] == key
    assert "lbank_chart_pending" not in row and "lbank_miss_key" not in row
    sibling = lbank_row(id=6)
    lbank_worker(tmp_path, through=through).attach_lbank([row, sibling])
    assert sibling["lbank_chart_pending"] and "lbank_chart_pending" not in row
    with SignalCharts(tmp_path, lbank_through_ms=through + 1) as viewer:
        pending = []
        viewer.attach_lbank([row], defer=pending.extend)
    assert pending == [row] and row["lbank_chart_pending"]
