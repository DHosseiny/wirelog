import json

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
