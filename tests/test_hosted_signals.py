import json

import pytest

from news_panel import hosted_signals
from news_panel.signals import SignalFeedError


@pytest.mark.parametrize("raw,expected_exchange,expected_action", [
    ('{"count":37}', None, None),
    ('{"count":37,"exchange":"Upbit"}', "Upbit", None),
    ('{"count":37,"action":"Listing"}', None, "Listing"),
    ('{"count":37,"exchange":"Upbit","action":"Delisting"}', "Upbit", "Delisting"),
])
def test_hosted_signals_returns_collector_result(monkeypatch, raw, expected_exchange, expected_action):
    rows = [{"ticker": "XYZ"}]

    def collect(count, exchange=None, action=None):
        assert count == 37
        assert exchange == expected_exchange
        assert action == expected_action
        return {"rows": rows}

    monkeypatch.setattr(hosted_signals, "collect_signals", collect)
    assert hosted_signals.lookup(raw) == {"rows": rows, "query": json.loads(raw)}


@pytest.mark.parametrize("raw", [None, "invalid", "[]", "{}", '{"count":1,"other":"x"}', '{"count":true}', '{"count":0}',
                                 '{"count":1,"exchange":"unknown"}', '{"count":1,"exchange":[]}',
                                 '{"count":1,"action":"unknown"}', '{"count":1,"action":[]}'])
def test_invalid_signals_spec(raw):
    assert hosted_signals.lookup(raw)["error"]


def test_feed_failure_reaches_the_archived_result(monkeypatch):
    def unavailable(count):
        raise SignalFeedError("Telegram is unavailable.")

    monkeypatch.setattr(hosted_signals, "collect_signals", unavailable)
    assert hosted_signals.lookup('{"count":20}') == {"error": "Telegram is unavailable."}
