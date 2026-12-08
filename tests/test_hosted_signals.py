import pytest

from news_panel import hosted_signals
from news_panel.signals import SignalFeedError


@pytest.mark.parametrize("raw,expected_exchange", [('{"count":37}', None), ('{"count":37,"exchange":"Upbit"}', "Upbit")])
def test_hosted_signals_returns_collector_result(monkeypatch, raw, expected_exchange):
    rows = [{"ticker": "XYZ"}]

    def collect(count, exchange=None):
        assert count == 37
        assert exchange == expected_exchange
        return {"rows": rows}

    monkeypatch.setattr(hosted_signals, "collect_signals", collect)
    assert hosted_signals.lookup(raw) == {"rows": rows}


@pytest.mark.parametrize("raw", [None, "invalid", "[]", "{}", '{"count":1,"other":"x"}', '{"count":true}', '{"count":0}',
                                 '{"count":1,"exchange":"unknown"}', '{"count":1,"exchange":[]}'])
def test_invalid_signals_spec(raw):
    assert hosted_signals.lookup(raw)["error"]


def test_feed_failure_reaches_the_archived_result(monkeypatch):
    def unavailable(count):
        raise SignalFeedError("Telegram is unavailable.")

    monkeypatch.setattr(hosted_signals, "collect_signals", unavailable)
    assert hosted_signals.lookup('{"count":20}') == {"error": "Telegram is unavailable."}
