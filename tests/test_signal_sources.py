from fastapi.testclient import TestClient

from news_panel import signals
from news_panel.app import create_app
from test_signals import chart_index, message, mock_feeds, page, viewer_chart


def coin(post_id, body, timestamp):
    return message(post_id, body, timestamp, "coin_listing")


def test_earlier_copy_across_page_boundary_changes_newest_signal(monkeypatch):
    notice = "https://upbit.com/service_center/notice?id=1234"
    headline = "[UPBIT] $ONE listed on Upbit (KRW, USDT)"
    monkeypatch.setattr(signals, "announcement_details", lambda *args, **kwargs: (None, None))
    calls = mock_feeds(monkeypatch, {
        None: page(message(91, "$ONE listed on Upbit spot", "2026-11-13T10:00:02Z"),
                   message(90, "$TWO listed on Upbit spot", "2026-11-13T10:00:01Z")),
    }, chart_index("upbit-spot-listing-one", "upbit-spot-listing-two"), coin_listing={
        None: page(coin(510, "Service update", "2026-11-13T10:00:01Z"), before=510),
        510: page(coin(509, f'<a href="{notice}">{headline}</a><br>Announcement', "2026-11-13T13:30:00+03:30")),
    })
    first_page = signals.collect_signals(1, action="Listing")
    newest, = first_page["rows"]
    assert newest["ticker"] == "TWO"
    assert calls.coin_cursors == [None, 510]
    cursors = first_page["resume_after"]
    assert cursors == {"listing": 91, "coin_listing": 510}
    repeat = signals.collect_signals(1, action="Listing", cached_count=1, after_listing=cursors["listing"],
                                     after_coin_listing=cursors["coin_listing"])
    assert repeat["rows"] == []

    first, earlier = signals.collect_signals(2, action="Listing")["rows"]
    assert first == newest
    assert (earlier["channel"], earlier["id"], earlier["timestamp"]) == ("coin_listing", 509, "2026-11-13T10:00:00Z")
    assert earlier["text"] == headline + "\nAnnouncement"
    assert (earlier["announcement_url"], earlier["currency"]) == (notice, "KRW, USDT")


def test_partial_duplicate_keeps_other_coins_and_original_positions_even_with_same_post_id(monkeypatch):
    mock_feeds(monkeypatch, {
        None: page(message(42, "$One, $TWO listed on Upbit spot", "2026-11-13T10:00:00Z")),
    }, chart_index("upbit-spot-listing-one", "upbit-spot-listing-two", "upbit-spot-listing-three"), coin_listing={
        None: page(coin(42, "[UPBIT] $ONE, $THREE listed on Upbit", "2026-11-13T10:00:05Z")),
    })
    rows = signals.collect_signals(2, action="Listing", ticker_count="multi")["rows"]
    assert [(r["channel"], r["ticker"], r["ticker_position"]) for r in rows] == [
        ("coin_listing", "THREE", 2), ("NewListingsFeed", "One", 1), ("NewListingsFeed", "TWO", 2)]
    assert all(r["id"] == 42 and r["ticker_count"] == 2 for r in rows)


def test_same_ticker_keeps_distinct_exchanges_actions_markets_and_utc_dates(monkeypatch):
    index = chart_index("binance-spot-listing-one", "binance-futures-listing-one",
                        "binance-spot-delisting-one", "upbit-spot-listing-one")
    index.update(chart_index("binance-spot-listing-one", day="2026-11-12"))
    calls = mock_feeds(monkeypatch, {
        None: page(message(20, "$ONE listed on Binance spot", "2026-11-13T00:00:01Z"),
                   message(19, "$ONE listed on Binance futures", "2026-11-13T00:00:00Z")),
    }, index, coin_listing={
        None: page(coin(34, "[UPBIT] $ONE listed on Upbit", "2026-11-13T00:00:03Z"),
                   coin(33, "[BINANCE] Binance Will Delist $ONE on 2026-11-20", "2026-11-13T00:00:02Z"),
                   coin(32, "[BINANCE] Binance Will List $ONE", "2026-11-13T03:29:59+03:30")),
    })
    rows = signals.collect_signals(10)["rows"]
    assert [signals._chart_slug(r) for r in rows] == [
        "upbit-spot-listing-one-2026-11-13", "binance-spot-delisting-one-2026-11-13",
        "binance-spot-listing-one-2026-11-13", "binance-futures-listing-one-2026-11-13",
        "binance-spot-listing-one-2026-11-12"]
    assert calls.coin_cursors == [None]


def test_tied_telegram_times_prefer_dedicated_channel(monkeypatch):
    timestamp = "2026-11-13T10:00:00Z"
    mock_feeds(monkeypatch, {}, chart_index("bithumb-spot-delisting-one"), delistings={
        None: page(message(100, "$ONE delisted from Bithumb spot", timestamp, "DelistingsFeed")),
    }, coin_listing={
        None: page(coin(1, "[BITHUMB] $ONE will be delisted from Bithumb", timestamp)),
    })
    row, = signals.collect_signals(2, action="Delisting")["rows"]
    assert (row["channel"], row["id"]) == ("DelistingsFeed", 100)


def test_non_upbit_generates_only_the_winning_posts_missing_chart(tmp_path, monkeypatch):
    mock_feeds(monkeypatch, {
        None: page(message(10, "$A listed on Bithumb spot", "2026-11-13T10:00:02Z")),
    }, index={}, coin_listing={
        None: page(coin(35, "[UPBIT] $A listed on Upbit", "2026-11-13T10:00:03Z"),
                   coin(34, "[BITHUMB] $A listed on Bithumb", "2026-11-13T10:00:01Z")),
    })
    generated = []

    def generate(self, rows):
        for row in rows:
            generated.append((row["channel"], row["id"]))
            yield viewer_chart(row)

    monkeypatch.setattr(signals.SignalCharts, "_generate", generate)
    options = dict(count=3, exchange="non-upbit", action="Listing", chart_dir=tmp_path)
    row, = signals.collect_signals(**options)["rows"]
    assert row["chart_key"] and row["exchange"] == "Bithumb"
    assert signals.collect_signals(**options, include_missing_charts=False)["rows"] == []
    assert generated == [("coin_listing", 34)]


def test_fresh_report_repeated_in_another_channels_history_does_not_consume_the_gap(monkeypatch):
    index = chart_index("upbit-spot-listing-one", "upbit-spot-listing-two")
    mock_feeds(monkeypatch, {
        None: page(message(15, "$ONE listed on Upbit spot", "2026-11-13T10:00:02Z")),
        10: page(message(9, "$TWO listed on Upbit spot", "2026-11-13T09:00:00Z")),
    }, index, coin_listing={
        None: page(coin(50, "Service update", "2026-11-13T10:00:01Z")),
        50: page(coin(49, "[UPBIT] $ONE listed on Upbit", "2026-11-13T10:00:00Z")),
    })
    result = signals.collect_signals(3, action="Listing", cached_count=1, after_listing=10, before_listing=10,
                                     after_coin_listing=50, before_coin_listing=50)
    assert [(r["id"], r["ticker"]) for r in result["rows"]] == [(49, "ONE"), (9, "TWO")]
    assert result["resume_after"] == {"listing": 15, "coin_listing": 50}


def test_api_resumes_coin_listing_independently_of_dedicated_feed(tmp_path, monkeypatch):
    index = chart_index(*(f"upbit-spot-listing-{ticker}" for ticker in ("a", "b", "c", "d", "e", "f")))
    calls = mock_feeds(monkeypatch, {
        None: page(message(13, "$A listed on Upbit spot", "2026-11-13T10:00:04Z"),
                   message(12, "$E listed on Upbit spot", "2026-11-13T10:00:02Z")),
        10: page(message(9, "$D listed on Upbit spot", "2026-11-13T10:00:00Z")),
    }, index, coin_listing={
        None: page(coin(91, "[UPBIT] $B listed on Upbit", "2026-11-13T10:00:03Z"),
                   coin(90, "[UPBIT] $F listed on Upbit", "2026-11-13T10:00:02Z")),
        80: page(coin(79, "[UPBIT] $C listed on Upbit", "2026-11-13T10:00:01Z")),
    })
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        for field in ("after_coin_listing", "before_coin_listing"):
            assert client.get("/api/signals", params={field: 0}).status_code == 422
        response = client.get("/api/signals", params={
            "action": "Listing", "count": 8, "cached_count": 4, "after_listing": 12, "before_listing": 10,
            "after_coin_listing": 90, "before_coin_listing": 80,
        })
    assert response.status_code == 200
    assert [row["ticker"] for row in response.json()["rows"]] == ["A", "B", "C", "D"]
    assert calls.cursors == [None, 10]
    assert calls.coin_cursors == [None, 80]
