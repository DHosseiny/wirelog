import json
from io import StringIO
from types import SimpleNamespace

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
            yield {**old_chart, "stats": {"coverage_s": 7201}, "lbank_through_ms": self.lbank_through_ms,
                   "mk": {"v": "lbank_spot", "q": 1, "tr": {"t": [-10, 7_201_000_010], "p": [100, 5]}}}

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    for through in (1_200_500, 3_600_500, 7_200_500):
        with SignalCharts(tmp_path, lbank_through_ms=through) as viewer:
            viewer.attach_lbank([row])
        assert (row["lbank_chart_key"] == old_key) == (through < 7_200_500)
        assert bool(row.get("lbank_chart_pending")) == (through == 3_600_500)
    assert requests == [3_600_500, 7_200_500]
    assert json.loads(path.read_text()) == old_chart
