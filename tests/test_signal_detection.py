from types import SimpleNamespace

import pytest
import requests

from news_panel import signal_detection as detection


# CryptoListing's public BFC event, 2026-09-10 04:40:01.537571 UTC.
BFC_US = 1789015201537571
ROW = {"exchange": "Upbit", "market": "Spot", "action": "Listing", "ticker": "BFC",
       "timestamp": "2026-09-10T08:10:03+03:30", "detected_at": None}
EVENT = {"cex": "upbit", "type": "spot_listing", "ticker": "BFC", "detected_at_us": BFC_US}


def catalog(monkeypatch, response):
    calls = []

    def get(self, url):
        calls.append(url)
        if isinstance(response, Exception):
            raise response
        return SimpleNamespace(json=lambda: response)

    monkeypatch.setattr(detection.HTTP, "get", get)
    return calls


def test_fills_only_missing_rows_in_one_request(monkeypatch):
    existing = dict(ROW, detected_at="2026-09-10T04:40:02.000Z")
    future = dict(ROW, exchange="Binance", market="Futures", ticker="牛")
    wallet = dict(ROW, exchange="Robinhood", market=None, ticker="ONE")
    rows = [existing.copy(), ROW.copy(), future, wallet, dict(ROW, action="Delisting")]
    calls = catalog(monkeypatch, {"events": [EVENT, EVENT,
        dict(EVENT, cex="binance", type="futures_listing", ticker="牛", detected_at_us=BFC_US + 1),
        dict(EVENT, cex="robinhood", type="cex_listing", ticker="ONE", detected_at_us=BFC_US + 2),
        dict(EVENT, cex="robinhood", type="wallet_listing", ticker="ONE", detected_at_us=BFC_US + 3)]})
    assert detection.fill_chart_detection_times(rows) is rows
    assert calls == [detection.ANNOUNCEMENTS_URL]
    assert rows[0] == existing
    assert [r["detected_at"] for r in rows[1:4]] == [
        "2026-09-10T04:40:01.537571Z", "2026-09-10T04:40:01.537572Z", "2026-09-10T04:40:01.537574Z"]
    assert all(r["detected_source"] == "CryptoListing.ws" for r in rows[1:4])
    assert rows[4]["detected_at"] is None


def test_listing_and_delisting_for_the_same_ticker_use_their_own_detections(monkeypatch):
    rows = [ROW.copy(), dict(ROW, action="Delisting")]
    catalog(monkeypatch, {"events": [EVENT, dict(EVENT, type="spot_delisting", detected_at_us=BFC_US + 1)]})
    detection.fill_chart_detection_times(rows)
    assert [row["detected_at"] for row in rows] == ["2026-09-10T04:40:01.537571Z", "2026-09-10T04:40:01.537572Z"]


def test_no_request_when_no_fallback_is_needed(monkeypatch):
    calls = catalog(monkeypatch, {"events": []})
    rows = [dict(ROW, detected_at="2026-09-10T04:40:02Z"), dict(ROW, exchange="Coinbase")]
    detection.fill_chart_detection_times(rows)
    assert calls == []


def test_does_not_match_an_adjacent_utc_event_day(monkeypatch):
    row = dict(ROW, timestamp="2026-09-10T03:30:01+03:30")
    # One second before UTC midnight, two seconds before this post.
    catalog(monkeypatch, {"events": [dict(EVENT, detected_at_us=1788998399000000)]})
    assert detection.fill_chart_detection_times([row]) == [dict(ROW, timestamp=row["timestamp"])]


@pytest.mark.parametrize("response", [
    requests.Timeout(), ValueError("invalid JSON"), {"events": {}},
    {"events": [None, dict(EVENT, type={}), dict(EVENT, detected_at_us=str(BFC_US)),
                dict(EVENT, detected_at_us=10**30), dict(EVENT, detected_at_us=BFC_US + 600_000_000)]},
    {"events": [EVENT, dict(EVENT, detected_at_us=BFC_US + 100_000)]},
])
def test_unavailable_malformed_distant_and_ambiguous_events_leave_row_unchanged(monkeypatch, response):
    catalog(monkeypatch, response)
    rows = [ROW.copy()]
    assert detection.fill_chart_detection_times(rows) == [ROW]
