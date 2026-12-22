import json

import pytest
import requests
from fastapi.testclient import TestClient

from news_panel import signals
from news_panel.announcement_currency import ListingDetails
from news_panel.app import create_app
from test_signals import chart_index, message, mock_feeds, page, viewer_chart


def coin(post_id, body, timestamp):
    return message(post_id, body, timestamp, "coin_listing")


@pytest.mark.parametrize("published, announcement, start", [
    ("2026-11-13T18:59:59.999999+09:00", "2026-11-13T09:59:59.999999Z", "2026-11-13T09:59:59.999999Z"),
    ("2026-11-13T19:00:00.000001+09:00", "2026-11-13T10:00:00.000001Z", "2026-11-13T10:00:00Z"),
    ("invalid", None, "2026-11-13T10:00:00Z"),
    (None, None, "2026-11-13T10:00:00Z"),
])
def test_coin_listing_uses_earlier_publication_or_telegram_for_each_coin(monkeypatch, published, announcement, start):
    source = "https://upbit.com/service_center/notice?id=1234"
    text = f'[UPBIT] $ONE, $TWO will be delisted from Upbit<br><a href="{source}">Announcement</a>'
    mock_feeds(monkeypatch, {}, chart_index("upbit-spot-delisting-one", "upbit-spot-delisting-two"),
               coin_listing={None: page(coin(510, text, "2026-11-13T13:30:00+03:30"))})
    downloads = []

    def download(url):
        downloads.append(url)
        if published is None:
            raise requests.Timeout
        return json.dumps({"data": {"first_listed_at": published, "listed_at": "2026-11-13T11:00:00Z"}}).encode()

    monkeypatch.setattr("news_panel.announcement_currency._download", download)
    rows = signals.collect_signals(1, action="Delisting", include_missing_charts=False)["rows"]
    assert [r["ticker"] for r in rows] == ["ONE", "TWO"]
    assert all(r["timestamp"] == "2026-11-13T10:00:00Z" and r["start_at"] == start and
               r["announcement_at"] == announcement and r["trade_times"] is None for r in rows)
    assert downloads == ["https://api-manager.upbit.com/api/v1/announcements/1234"]


def test_saved_publication_survives_an_outage_only_for_the_same_announcement(tmp_path, monkeypatch):
    source = "https://upbit.com/service_center/notice?id=1234"
    text = f'[UPBIT] $ONE will be delisted from Upbit<br><a href="{source}">Announcement</a>'
    posts = {None: page(coin(510, text, "2026-11-13T10:00:00Z"))}
    mock_feeds(monkeypatch, {}, chart_index("upbit-spot-delisting-one"), coin_listing=posts)
    published = "2026-11-13T09:59:58Z"
    monkeypatch.setattr("news_panel.announcement_currency._json", lambda url: {"data": {"first_listed_at": published}})
    options = dict(count=1, action="Delisting", chart_dir=tmp_path, include_missing_charts=False)
    assert signals.collect_signals(**options)["rows"][0]["start_at"] == published
    monkeypatch.setattr("news_panel.announcement_currency._json", lambda url: None)
    saved, = signals.collect_signals(**options)["rows"]
    assert saved["start_at"] == saved["announcement_at"] == published
    posts[None] = posts[None].replace("id=1234", "id=1235")
    other, = signals.collect_signals(**options)["rows"]
    assert other["announcement_at"] is None and other["start_at"] == other["timestamp"]


@pytest.mark.parametrize("day", ["2026-11-12", "2026-11-13"])
def test_coin_listing_uses_the_available_chart_when_publication_crosses_utc_midnight(monkeypatch, day):
    source = "https://upbit.com/service_center/notice?id=1234"
    text = f'[UPBIT] $ONE will be delisted from Upbit<br><a href="{source}">Announcement</a>'
    mock_feeds(monkeypatch, {}, chart_index("upbit-spot-delisting-one", day=day),
               coin_listing={None: page(coin(510, text, "2026-11-13T00:00:01Z"))})
    monkeypatch.setattr("news_panel.announcement_currency._json", lambda url: {
        "data": {"first_listed_at": "2026-11-12T23:59:58Z"}})
    row, = signals.collect_signals(1, action="Delisting", include_missing_charts=False)["rows"]
    assert signals._chart_slug(row) == f"upbit-spot-delisting-one-{day}"
    assert row["start_at"] == "2026-11-12T23:59:58Z"
    assert row["timestamp"] == "2026-11-13T00:00:01Z"


def test_coin_listing_uses_the_same_notice_for_publication_and_scheduled_trading(monkeypatch):
    code = "a" * 32
    article = f"https://www.binance.com/en/support/announcement/detail/{code}"
    text = f'[BINANCE] Binance Will List $MON<br><a href="{article}">Announcement</a>'
    mock_feeds(monkeypatch, {None: page(message(90, "Service update"))}, chart_index("binance-spot-listing-mon"),
               coin_listing={None: page(coin(510, text, "2026-11-13T04:46:42Z"))})
    downloads = []

    def download(url):
        downloads.append(url)
        if url.startswith("https://t.me/"):
            return b""
        body = "<p>Binance will open trading for MON/USDT at 2026-11-13 10:00 (UTC).</p>"
        return json.dumps({"data": {"publishDate": 1794545201123, "body": body}}).encode()

    monkeypatch.setattr("news_panel.announcement_currency._download", download)
    row, = signals.collect_signals(1, action="Listing", include_missing_charts=False)["rows"]
    assert row["announcement_at"] == row["start_at"] == "2026-11-13T04:46:41.123Z"
    assert row["trade_times"]["current"] == ["2026-11-13T10:00:00Z"]
    assert row["currency"] == "USDT"
    assert [url for url in downloads if not url.startswith("https://t.me/")] == [
        f"https://www.binance.com/bapi/composite/v1/public/cms/article/detail/query?articleCode={code}"]


@pytest.mark.parametrize("account, expected", [("CoinbaseAssets", "2026-11-12T20:08:41.406Z"), ("Other", None)])
def test_coin_listing_uses_only_official_status_links_for_the_generated_chart(tmp_path, monkeypatch, account, expected):
    status = f"https://x.com/{account}/status/2120972067927458269"
    text = f'[COINBASE] Pearl ($PEARL) listed on Coinbase spot<br><a href="{status}">Announcement</a>'
    mock_feeds(monkeypatch, {None: page(message(90, "Service update"))}, {},
               coin_listing={None: page(coin(12356, text, "2026-11-12T20:08:49Z"))})
    monkeypatch.setattr("news_panel.announcement_currency._download", lambda url: b"")
    monkeypatch.setattr(signals.SignalCharts, "_generate", lambda self, rows: map(viewer_chart, rows))
    row, = signals.collect_signals(1, action="Listing", exchange="Coinbase", chart_dir=tmp_path)["rows"]
    assert row["announcement_at"] == expected
    assert row["start_at"] == (expected or row["timestamp"])
    assert row["chart_key"]


def test_earlier_copy_across_page_boundary_changes_newest_signal(monkeypatch):
    notice = "https://upbit.com/service_center/notice?id=1234"
    headline = "[UPBIT] $ONE listed on Upbit (KRW, USDT)"
    monkeypatch.setattr("news_panel.announcement_currency._json", lambda url: None)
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
    assert earlier["announcement_at"] is None and earlier["start_at"] == earlier["timestamp"]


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


def test_earlier_post_borrows_only_the_matching_tickers_detection_across_pages(monkeypatch):
    detail = "https://newlistings.pro/listings/upbit/one-two-123"
    detected = "2026-11-13T09:59:59.987654Z"
    source = "https://upbit.com/service_center/notice?id=1234"
    earlier = "[UPBIT] $ONE, $THREE listed on Upbit (KRW)"
    index = chart_index("upbit-spot-listing-one", "upbit-spot-listing-two", "upbit-spot-listing-three")
    calls = mock_feeds(monkeypatch, {
        None: page(message(43, "Service update", "2026-11-13T10:01:00Z"), before=43),
        43: page(message(42, f'<a href="{detail}">$One, $TWO listed on Upbit spot</a>', "2026-11-13T10:00:02Z")),
    }, index, coin_listing={
        None: page(coin(510, f'<a href="{source}">{earlier}</a>', "2026-11-13T10:00:00Z")),
    })
    lookups = []

    def lookup(url, ticker, exchange, market, published):
        lookups.append((url, ticker))
        return ListingDetails(detected, "BTC", trade_times={"current": ["2026-11-13T11:00:00Z"], "previous": []})

    monkeypatch.setattr(signals, "listing_details", lookup)
    monkeypatch.setattr("news_panel.announcement_currency._json", lambda url: {
        "data": {"first_listed_at": "2026-11-13T09:59:57Z"}})
    monkeypatch.setattr(signals, "announcement_details", lambda *args, **kwargs: (None, None))
    result = signals.collect_signals(2, action="Listing", ticker_count="multi", include_missing_charts=False)
    two, one, three = result["rows"]
    assert calls.cursors == [None, 43]
    assert result["resume_after"] == {"listing": 43, "coin_listing": 510}
    assert lookups == [(detail, "TWO")]
    assert (one["channel"], one["id"], one["timestamp"], one["text"]) == (
        "coin_listing", 510, "2026-11-13T10:00:00Z", earlier)
    assert (one["announcement_url"], one["currency"], one["trade_times"]) == (source, "KRW", None)
    assert (two["ticker_position"], one["ticker_position"], three["ticker_position"]) == (2, 1, 2)
    assert one["newlistings_url"] == two["newlistings_url"] == detail
    assert one["detected_at"] == two["detected_at"] == detected
    assert one["start_at"] == three["start_at"] == "2026-11-13T09:59:57Z"
    assert "start_at" not in two
    assert three["newlistings_url"] is three["detected_at"] is None


def test_one_successful_detection_is_shared_even_if_another_tickers_page_load_fails(monkeypatch):
    detail = "https://newlistings.pro/listings/bithumb/one-two-three-123"
    detected = "2026-11-13T04:46:41.123456Z"
    body = f'<a href="{detail}">$ONE, $TWO, $THREE listed on Bithumb spot</a>'
    index = chart_index(*(f"bithumb-spot-listing-{coin}" for coin in ("one", "two", "three")))
    calls = mock_feeds(monkeypatch, {None: page(message(42, body))}, index,
                       coin_listing={None: page(coin(12, "[BITHUMB] $THREE listed on Bithumb", "2026-11-13T04:46:41Z"))})
    monkeypatch.setattr(signals, "listing_details", lambda url, ticker, *args:
                        ListingDetails(detected if ticker == "ONE" else None))
    rows = signals.collect_signals(2, action="Listing", ticker_limit="all")["rows"]
    assert [row["ticker"] for row in rows] == ["ONE", "TWO", "THREE"]
    assert all(row["detected_at"] == detected and row["newlistings_url"] == detail for row in rows)
    assert calls.chart_catalog == 0


def test_filtered_out_feed_post_can_supply_detection_without_changing_the_selection(monkeypatch):
    detail = "https://newlistings.pro/listings/bithumb/one-two-three-123"
    body = f'<a href="{detail}">$ONE, $TWO, $THREE listed on Bithumb spot</a>'
    mock_feeds(monkeypatch, {None: page(message(42, body))}, chart_index("bithumb-spot-listing-three"),
               coin_listing={None: page(coin(12, "[BITHUMB] $THREE listed on Bithumb", "2026-11-13T04:46:41Z"))})
    downloads = []

    def download(url):
        downloads.append(url)
        return (b'<section aria-labelledby="h-announcement"><p><span>Detected</span> on '
                b'<time datetime="2026-11-13T04:46:40.123Z">04:46:40 UTC</time></p></section>')

    monkeypatch.setattr("news_panel.announcement_currency._download", download)
    row, = signals.collect_signals(1, action="Listing", ticker_count="single", ticker_limit=4)["rows"]
    assert (row["channel"], row["ticker"], row["ticker_position"]) == ("coin_listing", "THREE", 1)
    assert row["detected_at"] == "2026-11-13T04:46:40.123Z"
    assert downloads == [detail]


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
    detail = "https://newlistings.pro/listings/upbit/one-123"
    detected = "2026-11-13T09:59:59.123456Z"
    lookups = []

    def lookup(url, *args):
        lookups.append(url)
        return ListingDetails(detected)

    monkeypatch.setattr(signals, "listing_details", lookup)
    index = chart_index("upbit-spot-listing-one", "upbit-spot-listing-two")
    mock_feeds(monkeypatch, {
        None: page(message(15, f'<a href="{detail}">$ONE listed on Upbit spot</a>', "2026-11-13T10:00:02Z")),
        10: page(message(9, "$TWO listed on Upbit spot", "2026-11-13T09:00:00Z")),
    }, index, coin_listing={
        None: page(coin(50, "Service update", "2026-11-13T10:00:01Z")),
        50: page(coin(49, "[UPBIT] $ONE listed on Upbit", "2026-11-13T10:00:00Z")),
    })
    result = signals.collect_signals(3, action="Listing", cached_count=1, after_listing=10, before_listing=10,
                                     after_coin_listing=50, before_coin_listing=50)
    assert [(r["id"], r["ticker"]) for r in result["rows"]] == [(49, "ONE"), (9, "TWO")]
    assert result["resume_after"] == {"listing": 15, "coin_listing": 50}
    assert result["rows"][0]["detected_at"] == detected
    assert lookups == [detail]


def test_history_feed_detection_does_not_move_coin_listing_telegram_start(tmp_path, monkeypatch):
    detail = "https://newlistings.pro/listings/bithumb/one-123"
    detected = "2026-11-13T04:46:41.987654Z"
    event = {"cex": "bithumb", "ticker": "ONE", "type": "spot_listing", "detected_at_us": 1794545202123456}
    mock_feeds(monkeypatch, {
        None: page(message(10, "Other news")),
        10: page(message(9, f'<a href="{detail}">$ONE listed on Bithumb spot</a>', "2026-11-13T04:46:44Z"),
                 message(8, "$TWO listed on Bithumb spot", "2026-11-13T04:45:00Z")),
    }, index={}, chart_events=[event], coin_listing={
        None: page(coin(53, "[BITHUMB] $MISS listed on Bithumb", "2026-11-13T04:46:43Z"),
                   coin(52, "[BITHUMB] $ONE listed on Bithumb", "2026-11-13T04:46:42Z")),
    })
    anchors = []

    def generate(self, rows):
        for row in rows:
            if row["ticker"] == "ONE":
                anchors.append(row["start_at"])
            yield None if row["ticker"] == "MISS" else viewer_chart(row, incomplete="detected_source" in row)

    monkeypatch.setattr(signals, "listing_details", lambda *args: ListingDetails(detected))
    monkeypatch.setattr(signals.SignalCharts, "_generate", generate)
    one, two = signals.collect_signals(3, action="Listing", cached_count=1, after_listing=10, before_listing=10,
                                      after_coin_listing=50, chart_dir=tmp_path)["rows"]
    assert (one["id"], two["id"]) == (52, 8)
    assert anchors == ["2026-11-13T04:46:42Z"]
    assert one["detected_at"] == detected
    assert one["chart_pending"] and "detected_source" not in one
    chart = json.loads((tmp_path / f"{one['chart_key']}.json").read_bytes())
    assert chart["us"] == 1794545202000000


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
