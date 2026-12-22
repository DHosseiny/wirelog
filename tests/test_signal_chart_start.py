import json
from io import StringIO
from types import SimpleNamespace

from news_panel.signal_charts import SignalCharts, _chart_key, _valid_chart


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
