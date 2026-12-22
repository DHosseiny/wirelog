from types import SimpleNamespace

import requests

from news_panel import newlistings_detection as detection


def catalog_item(symbols, clock, href="/listings/upbit/coin-123", date="Sep 10, 2026"):
    return (f'<li><span>{date}</span><a href="{href}"><b>{symbols}</b> · KRW and USDT'
            f' · detected {clock} UTC</a></li>')


def serve(monkeypatch, response):
    calls = []

    def get(self, url):
        assert url == "https://newlistings.pro/upbit-websocket-listings"
        calls.append(url)
        if isinstance(response, Exception):
            raise response
        return SimpleNamespace(content=("<ul>" + response + "</ul>").encode())

    monkeypatch.setattr(detection.HTTP, "get", get)
    return calls


def signal(ticker, timestamp, others=""):
    return {"ticker": ticker, "exchange": "Upbit", "action": "Listing", "market": "Spot",
            "text": f"${ticker}{others} listed on Upbit spot (KRW)・", "timestamp": timestamp,
            "detected_at": None, "newlistings_url": None}


def test_recovers_exact_publisher_times_for_matching_unlinked_rows_in_one_request(monkeypatch):
    first = catalog_item("$BFC", "04:40:02.810044")
    group = catalog_item("$HEMI, $USELESS", "10:25:32.770336", date="Sep 8, 2026")
    cp = catalog_item("$CP", "03:21:45.248702", date="Sep 8, 2026")
    calls = serve(monkeypatch, first + first + group + cp)
    rows = [signal("BFC", "2026-09-10T08:10:03+03:30"),
            signal("HEMI", "2026-09-08T10:25:33Z", ", $USELESS"), signal("CP", "2026-09-08T03:21:45Z")]
    rows.append({**rows[1], "ticker": "USELESS"})
    detection.fill_newlistings_detection_times(rows)
    assert len(calls) == 1
    assert [row["detected_at"] for row in rows] == [
        "2026-09-10T04:40:02.810044Z", "2026-09-08T10:25:32.770336Z", "2026-09-08T03:21:45.248702Z",
        "2026-09-08T10:25:32.770336Z",
    ]
    assert all(row["newlistings_url"] is None for row in rows)


def test_ambiguous_mismatched_and_malformed_records_are_left_unresolved(monkeypatch):
    entries = [
        catalog_item("$ONE", "04:40:02.100000"), catalog_item("$ONE", "04:40:02.900000"),
        catalog_item("$TWO, $OTHER", "04:40:02.900000"),
        catalog_item("$OLD", "03:40:02.900000"), catalog_item("$FUTURE", "04:40:09.900000"),
        catalog_item("$BAD", "04:40:02.900000", date="Feb 31, 2026"),
        catalog_item("$WRONG", "04:40:02.900000", href="/listings/bithumb/wrong"),
        catalog_item("$EXTERNAL", "04:40:02.900000", href="https://other.example/listings/upbit/one"),
    ]
    serve(monkeypatch, "".join(entries))
    rows = [signal(coin, "2026-09-10T04:40:03Z") for coin in
            ["ONE", "TWO", "OLD", "FUTURE", "BAD", "WRONG", "EXTERNAL", "MISSING"]]
    detection.fill_newlistings_detection_times(rows)
    assert all(row["detected_at"] is None for row in rows)


def test_coin_listing_matches_upbit_catalog_without_rewriting_the_message(monkeypatch):
    serve(monkeypatch, catalog_item("$ONE, $TWO", "04:40:02.810044"))
    text = "[UPBIT] $ONE, $TWO listed on Upbit (KRW, BTC)"
    row = {**signal("TWO", "2026-09-10T04:40:03Z"), "channel": "coin_listing", "text": text}
    detection.fill_newlistings_detection_times([row])
    assert row["detected_at"] == "2026-09-10T04:40:02.810044Z"
    assert row["text"] == text


def test_catalog_is_optional_and_only_used_for_missing_upbit_spot_times(monkeypatch):
    calls = serve(monkeypatch, requests.Timeout())
    row = signal("BFC", "2026-09-10T04:40:03Z")
    existing = {**row, "detected_at": "2026-09-10T04:40:02.000Z"}
    detection.fill_newlistings_detection_times([existing, {**row, "exchange": "Bithumb"},
                                               {**row, "action": "Delisting"}, {**row, "market": "Futures"}])
    assert calls == []
    assert existing["detected_at"] == "2026-09-10T04:40:02.000Z"
    detection.fill_newlistings_detection_times([row])
    assert len(calls) == 1
    assert row["detected_at"] is None
