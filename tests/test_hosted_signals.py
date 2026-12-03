import pytest

from news_panel import hosted_signals
from news_panel.signals import SignalFeedError


def test_hosted_signals_returns_collector_result(monkeypatch):
    rows = [{"ticker": "XYZ"}]

    def collect(count):
        assert count == 37
        return {"rows": rows}

    monkeypatch.setattr(hosted_signals, "collect_signals", collect)
    assert hosted_signals.lookup('{"count":37}') == {"rows": rows}


@pytest.mark.parametrize("raw", [None, "invalid", "[]", "{}", '{"count":1,"other":"x"}', '{"count":true}', '{"count":0}'])
def test_invalid_signals_spec(raw):
    assert hosted_signals.lookup(raw)["error"]


def test_feed_failure_reaches_the_archived_result(monkeypatch):
    def unavailable(count):
        raise SignalFeedError("Telegram is unavailable.")

    monkeypatch.setattr(hosted_signals, "collect_signals", unavailable)
    assert hosted_signals.lookup('{"count":20}') == {"error": "Telegram is unavailable."}
