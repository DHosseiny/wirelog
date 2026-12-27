import hashlib
import json
from datetime import datetime
from html import escape
from types import SimpleNamespace

import pytest
import requests
from fastapi.testclient import TestClient

from news_panel import signals
from news_panel.announcement_currency import ListingDetails
from news_panel.app import create_app
from news_panel.signal_charts import SignalCharts


@pytest.mark.parametrize("headline,ticker,exchange,action,market,currency", [
    ("$ORBIO added to Robinhood assets・", "ORBIO", "Robinhood", "Listing", None, None),
    ("\n$AXIS live on Binance Alpha 2.0・\n$OTHER listed on Upbit spot", "AXIS", "Binance", "Listing", "Alpha", None),
    ("$哈基米, $PONS listed on Binance futures", "哈基米", "Binance", "Listing", "Futures", None),
    ("$A\u0301,\t$9A, $A\u0301 listed on Binance spot", "A\u0301", "Binance", "Listing", "Spot", None),
    ("$FIGHT listed on Bithumb spot・", "FIGHT", "Bithumb", "Listing", "Spot", None),
    ("$ON, $SANC, $SQD listed on Bithumb spot", "ON", "Bithumb", "Listing", "Spot", None),
    ("$ONE listed on Coinbase spot ・", "ONE", "Coinbase", "Listing", "Spot", None),
    ("$PYR delisted from Bithumb spot", "PYR", "Bithumb", "Delisting", "Spot", None),
    ("$MANTRA delisted from Upbit spot", "MANTRA", "Upbit", "Delisting", "Spot", None),
    ("$GLMR, $GNS delisted from Binance spot", "GLMR", "Binance", "Delisting", "Spot", None),
    ("$PTB, $MITO delisted from Binance perps", "PTB", "Binance", "Delisting", "Futures", None),
    ("$AXIS, $PEARL added to Coinbase roadmap・", "AXIS", "Coinbase", "Listing", "Roadmap", None),
    ("$INX listed on Coinbase International futures", "INX", "Coinbase", "Listing", "Futures", None),
    ("$TIME delisted from Coinbase spot", "TIME", "Coinbase", "Delisting", "Spot", None),
    ("$TRIA, $NEO, $IMX delisted from Coinbase futures", "TRIA", "Coinbase", "Delisting", "Futures", None),
    ("$REZ listed on Upbit spot", "REZ", "Upbit", "Listing", "Spot", None),
    ("$PYUSD listed on Upbit spot (KRW)・", "PYUSD", "Upbit", "Listing", "Spot", "KRW"),
    ("\ufeff$REZ listed on Upbit spot\r\nLater update", "REZ", "Upbit", "Listing", "Spot", None),
    ("$PYUSD, $JPYC listed on Upbit spot (KRW, BTC,USDT)・", "PYUSD", "Upbit", "Listing", "Spot", "KRW, BTC, USDT"),
    ("$MON listed on Binance spot・\nPairs: MON/USDT, MON/USDC and MON/TRY", "MON", "Binance", "Listing", "Spot",
     "USDT, USDC, TRY"),
    ("$BTC listed on Coinbase spot ・\nTrading BTC-USD", "BTC", "Coinbase", "Listing", "Spot", "USD"),
])
def test_signal_headlines_and_first_ticker(headline, ticker, exchange, action, market, currency):
    row = signals.parse_signal(headline)
    assert (row["ticker"], row["exchange"], row["action"], row["market"], row["currency"]) == (
        ticker, exchange, action, market, currency)


@pytest.mark.parametrize("headline", [
    "$SANC listed on Upbit spot (USD)", "$CLEAR live on Binance alpha", "$INX listed on Coinbase International pre-market",
    "$SANC listed on Upbit spot (BTC, EUR)", "$SANC listed on Upbit spot KRW", "$PREDICT listed on Binance pre-market・",
    "$XDC live on Robinhood spot・", "$ONE listed on Bybit perps", "$ONE delisted on Binance spot",
    "$ONE listed on Bithumb futures", "$ONE delisted on Bithumb spot",
    "$ONE flagged as monitored for delisting on Binance spot", "$ONE added to caution trading on Upbit spot",
    "$ONE listed on Binance futures and alpha", "$ONE listed on Binance spot: tomorrow", "$ONE listed on binance spot",
    "Token ($ONE) listed on Coinbase spot", "$ONE, TWO listed on Coinbase spot", "$ONE, $TW_O listed on Coinbase spot",
    "$\u0301A listed on Binance futures", "$ONE! listed on Binance spot", "$ONE added to Coinbase roadmap・・",
    "Other news\n$ONE listed on Coinbase spot", "\x1f$ONE listed on Binance spot",
])
def test_unsupported_or_malformed_headlines(headline):
    assert signals.parse_signal(headline) is None


def message(message_id, body, timestamp="2026-11-13T04:46:42+00:00", channel="NewListingsFeed"):
    return (f'<div class="tgme_widget_message" data-post="{channel}/{message_id}">'
            f'<div class="tgme_widget_message_text">{body}</div><span>100 views</span>edited '
            f'<a class="tgme_widget_message_date"><time datetime="{escape(timestamp)}">04:46</time></a></div>')


def page(*messages, before=None):
    more = "" if before is None else f'<a class="tme_messages_more" data-before="{before}"></a>'
    return f'<section class="tgme_channel_history">{more}{"".join(messages)}</section>'


def chart_index(*listings, day="2026-11-13"):
    return {f"{listing}-{day}": [12.4, 54000, 0] for listing in listings}


def mock_feeds(monkeypatch, pages, index=None, chart_events=(), delistings=None, coin_listing=None, *, lbank=False):
    calls = SimpleNamespace(chart_index=0, upbit_catalog=0, chart_catalog=0, charts={}, chart_requests=[],
                            cursors=[], delisting_cursors=[], coin_cursors=[], listing_searches=[])
    if index is None:
        index = chart_index("upbit-spot-listing-one")
    if delistings is None:
        delistings = {None: page('<div class="tme_no_messages_found">No posts found</div>')}
    if coin_listing is None:
        coin_listing = {None: page('<div class="tme_no_messages_found">No posts found</div>')}

    def get(self, url, params=None):
        if url.startswith("https://static.cryptolisting.ws/charts/"):
            slug = url.rsplit("/", 1)[1].removesuffix(".json")
            calls.chart_requests.append(slug)
            chart = calls.charts.get(slug, {"mk": {"tr": {"t": [1]}}})
            if isinstance(chart, Exception):
                raise chart
            return SimpleNamespace(json=lambda: chart)
        if url == "https://newlistings.pro/upbit-websocket-listings":
            calls.upbit_catalog += 1
            return SimpleNamespace(content=b"")
        if url == "https://cryptolisting.ws/data/recent-announcements.json":
            calls.chart_catalog += 1
            return SimpleNamespace(json=lambda: {"events": chart_events})
        if url == "https://static.cryptolisting.ws/peaks.json":
            calls.chart_index += 1
            if isinstance(index, Exception):
                raise index
            response = requests.Response()
            response.status_code = 200
            response._content = index if isinstance(index, bytes) else json.dumps(index).encode()
            return response
        cursor = (params or {}).get("before")
        if url == "https://t.me/s/coin_listing":
            calls.coin_cursors.append(cursor)
            result = coin_listing[cursor]
        elif url == "https://t.me/s/DelistingsFeed":
            calls.delisting_cursors.append(cursor)
            result = delistings[cursor]
        else:
            assert url == "https://t.me/s/NewListingsFeed"
            calls.cursors.append(cursor)
            calls.listing_searches.append((params or {}).get("q"))
            result = pages[cursor]
        if isinstance(result, Exception):
            raise result
        return SimpleNamespace(content=result.encode("utf-8"))

    monkeypatch.setattr(signals.HTTP, "get", get)
    if not lbank:
        monkeypatch.setattr(SignalCharts, "attach_lbank", lambda self, rows: None)
    return calls


def test_collect_pages_deduplicates_and_counts_accepted_messages(monkeypatch):
    multi = message(42, "<a><b>$A</b>, <b>$B</b> listed on <b>Upbit</b> spot (KRW)</a><a>・</a><br>$B more",
                    "2026-11-13T08:16:42+03:30")
    calls = mock_feeds(monkeypatch, {
        None: page(message(40, "Service"), message(41, "$FIGHT listed on Bithumb spot"), multi, multi, before=40),
        40: page(message(37, "$OLD added to Robinhood assets"), message(38, "$NEW listed on Binance spot"), multi),
    }, chart_index("upbit-spot-listing-a", "bithumb-spot-listing-fight", "binance-spot-listing-new",
                   "robinhood-wallet-listing-old"))
    rows = signals.collect_signals(3, include_missing_charts=False)["rows"]
    assert calls.chart_index == 1
    assert calls.cursors == [None, 40]
    assert [row["id"] for row in rows] == [42, 41, 38]
    assert rows[1]["exchange"] == "Bithumb" and rows[1]["ticker"] == "FIGHT"
    assert rows[0] == {"id": 42, "channel": "NewListingsFeed", "text": "$A, $B listed on Upbit spot (KRW)・\n$B more",
                       "timestamp": "2026-11-13T04:46:42Z", "ticker": "A", "ticker_count": 2, "exchange": "Upbit",
                       "action": "Listing", "market": "Spot", "currency": "KRW", "ticker_position": 1,
                       "announcement_url": None, "newlistings_url": None, "detected_at": None, "trade_times": None,
                       "chart_pending": True}


def test_schedules_loaded_for_requested_signals_even_with_known_currency(monkeypatch):
    source = "https://upbit.com/service_center/notice?id=1234"
    summary = "https://newlistings.pro/listings/upbit/one-123"
    body = f'<a href="{summary}">$ONE, $TWO listed on Upbit spot</a><a href="{source}">・</a>'
    known_detail = "https://newlistings.pro/listings/upbit/three-123"
    known = message(5, f'<a href="{known_detail}">$THREE listed on Upbit spot (KRW)</a><a href="{source}">・</a>')
    missing = f'<a href="{summary}">$FHE listed on Upbit spot</a><a href="{source}">・</a>'
    mock_feeds(monkeypatch, {None: page(message(6, missing), known, message(4, body),
                                       message(4, body), message(3, body))},
               chart_index("upbit-spot-listing-one", "upbit-spot-listing-three"))
    lookups = []

    detail_lookups = []

    def details(url, ticker, exchange, market, published):
        detail_lookups.append((url, ticker, exchange))
        return ListingDetails("2026-11-13T04:46:41.123Z", "BTC, USDT")

    schedule = {"current": ["2026-11-13T08:00:00Z"], "previous": ["2026-11-13T07:00:00Z"]}
    def lookup(url, ticker, exchange, market, published, *, need_currency, page):
        assert page.url == url
        lookups.append((url, ticker, exchange, need_currency))
        return None, schedule

    monkeypatch.setattr(signals, "listing_details", details)
    monkeypatch.setattr(signals, "announcement_details", lookup)
    rows = signals.collect_signals(2, include_missing_charts=False)["rows"]
    assert [(row["id"], row["currency"], row["announcement_url"]) for row in rows] == [
        (5, "KRW", source), (3, "BTC, USDT", source)]
    assert [row["newlistings_url"] for row in rows] == [known_detail, summary]
    assert all(row["detected_at"] == "2026-11-13T04:46:41.123Z" for row in rows)
    assert sorted(detail_lookups) == [(summary, "ONE", "Upbit"), (known_detail, "THREE", "Upbit")]
    assert sorted(lookups) == [(source, "ONE", "Upbit", True), (source, "THREE", "Upbit", False)]
    assert all(row["trade_times"] == schedule for row in rows)
    assert all("_announcement_urls" not in row for row in rows)


def test_newlistings_link_selects_the_exchange_listing_detail():
    detail = "https://newlistings.pro/listings/binance/axis-105c055rtm4?utm_source=tg"
    source = "https://x.com/BinanceWallet/status/123"
    others = ["https://newlistings.pro/listings/binance/", "https://newlistings.pro/listings/upbit/other",
              "https://newlistings.pro.example/listings/binance/other"]
    body = "".join(f'<a href="{url}"></a>' for url in others)
    body += f'<a href="{detail}">$AXIS live on Binance Alpha 2.0</a><a href="{source}">・</a>'
    rows, _, _ = signals._page(page(message(5, body)).encode())
    assert rows[0]["newlistings_url"] == detail
    assert rows[0]["announcement_url"] == source


def test_unavailable_coin_page_keeps_signal_without_detection_time(monkeypatch):
    detail = "https://newlistings.pro/listings/upbit/one-123"
    mock_feeds(monkeypatch, {None: page(message(5, f'<a href="{detail}">$ONE listed on Upbit spot (KRW)</a>'))})

    def unavailable(url):
        assert url == detail
        raise requests.Timeout()

    monkeypatch.setattr("news_panel.announcement_currency._download", unavailable)
    row, = signals.collect_signals(1)["rows"]
    assert row["detected_at"] is None
    assert row["timestamp"] == "2026-11-13T04:46:42Z" and row["currency"] == "KRW"


def test_linkless_signal_recovers_detection_before_returning_the_table(monkeypatch):
    event = {"cex": "upbit", "ticker": "ONE", "type": "spot_listing", "detected_at_us": 1794545202123456}
    mock_feeds(monkeypatch, {None: page(message(5, "$ONE listed on Upbit spot"))}, chart_events=[event])
    row, = signals.collect_signals(1)["rows"]
    assert row["detected_at"] == "2026-11-13T04:46:42.123456Z"
    assert row["detected_source"] == "CryptoListing.ws"
    assert row["timestamp"] == "2026-11-13T04:46:42Z"


def test_refresh_rereads_exchange_notice_linked_only_from_coin_page(monkeypatch):
    detail = "https://newlistings.pro/listings/upbit/one-123"
    source = "https://upbit.com/service_center/notice?id=1234"
    api = "https://api-manager.upbit.com/api/v1/announcements/1234"
    feeds = mock_feeds(monkeypatch, {None: page(message(5, f'<a href="{detail}">$ONE listed on Upbit spot (KRW)</a>'))})
    table = ("<table><tr><th>디지털 자산</th><th>입출금 개시 시점</th><th>거래지원 개시 시점</th></tr>"
             "<tr><td>ONE</td><td>11월 13일 14시</td><td>11월 13일 15시</td></tr></table>")
    revision = ("## ONE 거래지원 개시 시점 변경 안내\n"
                "- 기존 거래지원 개시 시점 : 2026-11-13 15:00 KST\n"
                "- 변경된 거래지원 개시 시점 : 2026-11-13 16:00 KST\n---\n")
    bodies = iter([table, revision + table])
    calls = []

    def download(url):
        calls.append(url)
        if url == detail:
            return f'<section aria-labelledby="h-announcement"><a href="{source}">ONE listing</a></section>'.encode()
        assert url == api
        return json.dumps({"data": {"title": "ONE", "body": next(bodies)}}).encode()

    monkeypatch.setattr("news_panel.announcement_currency._download", download)
    original, = signals.collect_signals(1)["rows"]
    updated, = signals.collect_signals(1)["rows"]
    assert original["announcement_url"] == source and updated["currency"] == "KRW"
    assert original["trade_times"] == {"current": ["2026-11-13T06:00:00Z"], "previous": []}
    assert updated["trade_times"] == {"current": ["2026-11-13T07:00:00Z"], "previous": ["2026-11-13T06:00:00Z"]}
    assert calls == [detail, api, detail, api]
    assert feeds.chart_index == 2


def test_exhaustion_and_no_match_pages(monkeypatch):
    calls = mock_feeds(monkeypatch, {
        None: page(message(8, "$MISS delisted on Bithumb spot"), before=8),
        8: page(message(2, "$HIT added to Robinhood assets"), message(3, "$MISS listed on Bybit spot")),
    }, chart_index("robinhood-wallet-listing-hit"))
    assert [row["id"] for row in signals.collect_signals(20)["rows"]] == [2]
    assert calls.cursors == [None, 8]


def test_exchange_selection_collects_requested_matches_across_pages(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {
        None: page(message(9, "$FHE listed on Binance futures"), message(8, "$B listed on Upbit spot"), before=8),
        8: page(message(7, "$C listed on Binance futures"), message(6, "$D listed on Upbit spot"), before=6),
        6: page(message(5, "$E listed on Binance spot")),
    }, chart_index("binance-futures-listing-c", "binance-spot-listing-e", "upbit-spot-listing-b"))
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        exchanges = client.get("/api/config").json()["signal_exchanges"]
        assert exchanges == ["Binance", "Bithumb", "Coinbase", "Robinhood", "Upbit", "non-upbit"]
        assert client.get("/api/signals", params={"exchange": "unknown"}).status_code == 422
        response = client.get("/api/signals", params={"count": 2, "exchange": "Binance", "include_missing_charts": False})
        assert response.status_code == 200
        assert [row["id"] for row in response.json()["rows"]] == [7, 5]
    assert calls.chart_index == 1
    assert calls.cursors == [None, 8, 6]


def test_cached_lookup_collects_all_new_posts_before_filling_only_the_gap(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {
        None: page(message(15, "$THREE listed on Upbit spot"), before=15),
        15: page(message(14, "$TWO listed on Upbit spot"), message(12, "$ONE listed on Upbit spot"), before=12),
        8: page(message(7, "$ONE listed on Upbit spot"), message(6, "$FOUR listed on Upbit spot")),
    }, chart_index(*("upbit-spot-listing-" + ticker for ticker in ("one", "two", "three", "four"))))
    params = {"exchange": "Upbit", "action": "Listing", "after_listing": 12, "before_listing": 8, "cached_count": 5}
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        small = client.get("/api/signals", params={**params, "count": 1})
        assert [row["id"] for row in small.json()["rows"]] == [15, 14]
        assert calls.cursors == [None, 15]
        larger = client.get("/api/signals", params={**params, "count": 8})
        assert [row["id"] for row in larger.json()["rows"]] == [15, 14, 7]
        assert calls.cursors == [None, 15, None, 15, 8]


def test_exhausted_history_only_checks_for_newer_signals(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {
        None: page(message(15, "$TWO listed on Upbit spot"), before=15),
        15: page(message(14, "$ONE listed on Upbit spot"), message(12, "$ONE listed on Upbit spot"), before=12),
    }, chart_index("upbit-spot-listing-one", "upbit-spot-listing-two"))
    params = {"count": 300, "exchange": "Upbit", "action": "Listing", "after_listing": 12, "cached_count": 5}
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        response = client.get("/api/signals", params=params)
        assert [row["id"] for row in response.json()["rows"]] == [15, 14]
        assert calls.cursors == [None, 15]
        repeat = client.get("/api/signals", params={**params, "after_listing": 15, "cached_count": 7})
        assert repeat.json()["rows"] == []
        assert calls.cursors == [None, 15, None]


def test_exhausted_channel_without_matches_can_resume_on_the_first_page(monkeypatch):
    pages = {
        None: page(message(15, "$ONE, $TWO listed on Upbit spot"), before=15),
        15: page(message(10, "$ONE, $THREE listed on Upbit spot")),
    }
    calls = mock_feeds(monkeypatch, pages)
    params = dict(count=300, exchange="Upbit", action="Listing", ticker_count="single")
    empty = signals.collect_signals(**params)
    assert empty == {"rows": [], "empty_after": {"listing": 15}}
    assert calls.cursors == [None, 15]
    pages[None] = page(message(16, "$ONE listed on Upbit spot"), before=16)
    update = signals.collect_signals(**params, after_listing=empty["empty_after"]["listing"])
    assert [row["id"] for row in update["rows"]] == [16]
    assert calls.cursors == [None, 15, None]


def test_cached_lookup_checks_both_channels_when_only_one_was_cached(monkeypatch):
    index = chart_index("upbit-spot-listing-one", "upbit-spot-delisting-two", "upbit-spot-delisting-three")
    calls = mock_feeds(monkeypatch, {
        None: page(message(12, "$ONE listed on Upbit spot"), before=12),
        12: page(message(9, "$ONE listed on Upbit spot", "2026-11-13T00:00:00Z")),
    }, index, delistings={
        None: page(message(12, "$TWO delisted from Upbit spot", "2026-11-13T05:00:00Z", "DelistingsFeed"),
                   message(11, "$THREE delisted from Upbit spot", "2026-11-13T01:00:00Z", "DelistingsFeed")),
    })
    params = dict(after_listing=12, before_listing=12, cached_count=1, oldest="2026-11-13T04:46:42Z")
    assert [row["id"] for row in signals.collect_signals(1, **params)["rows"]] == [12]
    assert [row["id"] for row in signals.collect_signals(3, **params)["rows"]] == [12, 11]
    assert calls.delisting_cursors == [None, None]


def test_resume_each_channel_before_its_last_cached_post(tmp_path, monkeypatch):
    index = chart_index("upbit-spot-listing-one", "upbit-spot-delisting-two")
    calls = mock_feeds(monkeypatch, {
        41: page(message(41, "$ONE listed on Upbit spot"), message(40, "$ONE listed on Upbit spot")),
    }, index, delistings={
        11: page(message(10, "$TWO delisted from Upbit spot", "2026-11-13T05:00:00Z", "DelistingsFeed")),
    })
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        assert client.get("/api/signals?before_listing=0").status_code == 422
        response = client.get("/api/signals?count=2&exchange=Upbit&before_listing=41&before_delisting=11")
        assert [row["id"] for row in response.json()["rows"]] == [10, 40]
    assert calls.cursors == [41] and calls.delisting_cursors == [11]


def test_all_merges_channels_by_time_before_limiting_and_keeps_overlapping_ids(monkeypatch):
    index = chart_index("upbit-spot-listing-one", "upbit-spot-listing-two", "bithumb-spot-delisting-pyr")
    calls = mock_feeds(monkeypatch, {
        None: page(message(41, "$TWO listed on Upbit spot"), message(42, "$ONE listed on Upbit spot",
                   "2026-11-13T05:30:00Z")),
    }, index, delistings={
        None: page(message(42, "$PYR delisted from Bithumb spot", "2026-11-13T05:00:00Z", "DelistingsFeed")),
    })
    rows = signals.collect_signals(2)["rows"]
    assert [(row["id"], row["action"], row["ticker"]) for row in rows] == [
        (42, "Listing", "ONE"), (42, "Delisting", "PYR")]
    assert calls.cursors == calls.delisting_cursors == [None]


def test_action_selection_scopes_history_and_combines_with_exchange(tmp_path, monkeypatch):
    index = chart_index("binance-spot-listing-one", "binance-futures-delisting-ptb", "bithumb-spot-delisting-pyr")
    calls = mock_feeds(monkeypatch, {None: page(message(9, "$ONE listed on Binance spot"))}, index, delistings={
        None: page(message(8, "$PYR delisted from Bithumb spot", channel="DelistingsFeed"),
                   message(7, "$ONE delisted from Binance spot", channel="DelistingsFeed"), before=7),
        7: page(message(6, "$PTB, $MITO delisted from Binance perps", channel="DelistingsFeed")),
    })
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        assert client.get("/api/signals?action=unknown").status_code == 422
        response = client.get("/api/signals?count=1&exchange=Binance&action=Delisting&include_missing_charts=false")
        row, = response.json()["rows"]
        assert (row["ticker"], row["action"], row["market"]) == ("PTB", "Delisting", "Futures")
        assert row["trade_times"] is None and "_announcement_urls" not in row
        assert calls.cursors == [] and calls.delisting_cursors == [None, 7]
        listing, = client.get("/api/signals?count=1&action=Listing").json()["rows"]
        assert listing["ticker"] == "ONE" and listing["action"] == "Listing"
        assert calls.cursors == [None] and calls.delisting_cursors == [None, 7]


def test_ticker_count_filters_headline_coins_before_limiting_results(tmp_path, monkeypatch):
    index = chart_index("upbit-spot-listing-one", "upbit-spot-listing-two")
    calls = mock_feeds(monkeypatch, {
        None: page(message(3, "$ONE, $ONE listed on Upbit spot (KRW, BTC)<br>$OTHER mentioned"), before=3),
        3: page(message(2, "$TWO, $三, $FOUR listed on Upbit spot (KRW)")),
    }, index)
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        params = {"count": 1, "exchange": "Upbit", "action": "Listing", "include_missing_charts": False}
        assert client.get("/api/signals", params={**params, "ticker_count": "unknown"}).status_code == 422
        single, = client.get("/api/signals", params={**params, "ticker_count": "single"}).json()["rows"]
        assert (single["ticker"], single["ticker_count"]) == ("ONE", 1)
        multi, = client.get("/api/signals", params={**params, "ticker_count": "multi"}).json()["rows"]
        assert (multi["ticker"], multi["ticker_count"]) == ("TWO", 3)
    assert calls.cursors == [None, 3, None, 3]


def test_ticker_position_selects_one_coin_or_the_first_pair_in_original_order(tmp_path, monkeypatch):
    source = "https://feed.bithumb.com/notice/1656271"
    text = "$AHT, $CVC delisted from Bithumb spot"
    multi = message(628, f'<a href="{source}">{text}</a>', "2026-12-18T07:00:00Z", "DelistingsFeed")
    index = chart_index("bithumb-spot-delisting-cvc", "bithumb-spot-delisting-aht", day="2026-12-18")
    mock_feeds(monkeypatch, {}, index, delistings={None: page(multi, multi)})
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        params = dict(count=1, exchange="Bithumb", action="Delisting", ticker_count="multi")
        for invalid in ("0", "-1", "1.5", "other", "1,2,3"):
            assert client.get("/api/signals", params={**params, "ticker_limit": invalid}).status_code == 422
        second, = client.get("/api/signals", params={**params, "ticker_limit": 2}).json()["rows"]
        assert (second["ticker"], second["ticker_position"], second["ticker_count"]) == ("CVC", 2, 2)
        assert signals._chart_slug(second) == "bithumb-spot-delisting-cvc-2026-12-18"
        for options in ({}, {"ticker_limit": "first_two"}, {"ticker_limit": "all"}):
            rows = client.get("/api/signals", params={**params, **options}).json()["rows"]
            assert [(r["ticker"], r["ticker_position"]) for r in rows] == [("AHT", 1), ("CVC", 2)]
            assert all(r["id"] == 628 and r["text"] == text and r["announcement_url"] == source for r in rows)
            assert [signals._chart_slug(r) for r in rows] == [
                "bithumb-spot-delisting-aht-2026-12-18", "bithumb-spot-delisting-cvc-2026-12-18"]


def test_ticker_limit_precedes_chart_filter_and_keeps_per_coin_details(monkeypatch):
    index = chart_index("binance-spot-listing-one", "binance-spot-listing-two", "binance-spot-listing-three")
    index.update(chart_index("binance-spot-listing-one", "binance-spot-listing-two", day="2026-11-12"))
    mock_feeds(monkeypatch, {
        None: page(message(4, "$MISS, $TWO, $TWO, $THREE listed on Binance spot<br>TWO/USDT and THREE/BTC"),
                   message(3, "$ONE listed on Binance spot")),
        2: page(message(1, "$TWO, $ONE listed on Binance spot<br>TWO/USDC and ONE/TRY", "2026-11-12T10:00:00Z")),
    }, index)
    rows = signals.collect_signals(3, "Binance", "Listing", after_listing=3, before_listing=2,
                                   cached_count=1, include_missing_charts=False)["rows"]
    assert [(r["id"], r["ticker"], r["ticker_position"], r["ticker_count"], r["currency"]) for r in rows] == [
        (4, "TWO", 2, 3, "USDT"), (1, "TWO", 1, 2, "USDC"), (1, "ONE", 2, 2, "TRY")]
    rows = signals.collect_signals(1, "Binance", "Listing", ticker_limit="all", include_missing_charts=False)["rows"]
    assert [(r["ticker"], r["ticker_position"], r["currency"]) for r in rows] == [
        ("TWO", 2, "USDT"), ("THREE", 3, "BTC")]
    rows = signals.collect_signals(2, "Binance", "Listing", ticker_limit=3)["rows"]
    assert [(r["ticker"], r["ticker_position"], r["currency"]) for r in rows] == [
        ("THREE", 3, "BTC"), ("ONE", 1, None)]
    assert not signals.collect_signals(1, "Binance", "Listing", "multi", ticker_limit=4)["rows"]


def test_missing_second_chart_skips_the_post_and_backfills_with_the_next_second_ticker(tmp_path, monkeypatch):
    mock_feeds(monkeypatch, {
        None: page(message(3, "$ONE, $MISS, $THREE listed on Upbit spot"), before=3),
        3: page(message(2, "$ONE, $TWO listed on Upbit spot (KRW)")),
    }, chart_index("upbit-spot-listing-one", "upbit-spot-listing-two", "upbit-spot-listing-three"))

    def generate(self, rows):
        assert [row["ticker"] for row in rows] == ["MISS"]
        yield None

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    row, = signals.collect_signals(1, "Upbit", "Listing", "multi", ticker_limit=2, chart_dir=tmp_path)["rows"]
    assert (row["id"], row["ticker"], row["ticker_position"], row["currency"]) == (2, "TWO", 2, "KRW")


def test_chart_matches_exchange_market_first_ticker_and_utc_day(monkeypatch):
    index = chart_index("binance-futures-listing-u-61cc81", day="2026-11-12")
    index.update(chart_index("binance-spot-listing-wrongmarket", "upbit-spot-listing-wrongexchange",
                             "binance-spot-listing-alpha", "robinhood-cex-listing-live"))
    index.update(chart_index("upbit-spot-listing-wrongday", day="2026-11-14"))
    index["upbit-spot-listing-empty-2026-11-13"] = None
    mock_feeds(monkeypatch, {None: page(
        message(9, "$EMPTY listed on Upbit spot"),
        message(8, "$WRONGMARKET listed on Binance futures"),
        message(7, "$WRONGEXCHANGE listed on Bithumb spot"),
        message(6, "$WRONGDAY listed on Upbit spot"),
        message(5, "$ALPHA live on Binance Alpha 2.0"),
        message(4, "$LIVE added to Robinhood assets"),
        message(3, "$MISSING, $WRONGMARKET listed on Binance spot"),
        message(2, "$A\u0301, $B listed on Binance futures", "2026-11-13T00:15:00+03:30"),
    )}, index)
    row, = signals.collect_signals(20, ticker_limit=1, include_missing_charts=False)["rows"]
    assert (row["id"], row["ticker"], row["timestamp"]) == (2, "A\u0301", "2026-11-12T20:45:00Z")


def test_exchange_without_compatible_charts_skips_telegram_history(monkeypatch):
    index = chart_index("upbit-spot-listing-sapien", "bithumb-spot-delisting-pyr")
    calls = mock_feeds(monkeypatch, {}, index)
    assert signals.collect_signals(100, "Bithumb", "Listing", include_missing_charts=False) == {"rows": []}
    assert calls.cursors == calls.delisting_cursors == []


def viewer_chart(row, **extra):
    anchor = datetime.fromisoformat(row.get("start_at") or row["detected_at"] or row["timestamp"])
    return {"tk": row["ticker"], "us": round(anchor.timestamp() * 1_000_000), "mk": {"q": 0.001}, **extra}


@pytest.mark.parametrize("clock,series,detected", [
    ({"us": 1794545202123456}, {"tr": {"t": [-10, 20], "p": [100, 2]}}, "2026-11-13T04:46:42.123456Z"),
    ({"t0": 1794545202123}, {"a": {"s": [-1.123, 1], "c": [100, 2]}}, "2026-11-13T04:46:42.123000Z"),
])
def test_published_history_preserves_original_data_across_changed_detection_times(
        tmp_path, monkeypatch, clock, series, detected):
    events = []
    calls = mock_feeds(monkeypatch, {None: page(message(3, "$One listed on Upbit spot"))}, chart_events=events)
    slug = "upbit-spot-listing-one-2026-11-13"
    key = "cl1-" + hashlib.sha256(slug.encode()).hexdigest()[:24]
    original = {"tk": "ONE", **clock, "mk": {"q": 0.01, **series}, "stats": {"p0": 1.0}, "encours": False}
    calls.charts[slug] = original
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        params = {"count": 1, "include_missing_charts": False}
        row, = client.get("/api/signals", params=params).json()["rows"]
        assert row["published_chart_key"] == key
        assert "chart_pending" not in row and "chart_key" not in row and "mk" not in row
        assert row["detected_at"] == detected
        events.append({"cex": "upbit", "type": "spot_listing", "ticker": "ONE", "detected_at_us": 1794545201000000})
        calls.charts[slug] = requests.Timeout()
        newer, = client.get("/api/signals?count=1").json()["rows"]
        assert newer["published_chart_key"] == key and newer["detected_at"] == "2026-11-13T04:46:41.000000Z"
        assert calls.chart_requests == [slug]
        assert client.get(f"/api/signal-charts/{key}.json").json() == original
        assert client.get(f"/api/signal-charts/{key}0.json").status_code == 404


@pytest.mark.parametrize("initial", [
    requests.Timeout(), None, {"encours": True}, {"incomplete": True}, {"tk": "OTHER"}, {"us": 0},
    {"mk": []}, {"mk": {"q": 0, "tr": {"t": [1], "p": [100]}}},
    {"mk": {"q": 1, "tr": {"t": [-10, 20], "p": [100]}}},
    {"mk": {"q": 1, "a": {"s": [0, 1], "c": [100, None]}}},
])
def test_published_cache_retries_unavailable_unfinished_and_invalid_histories(tmp_path, monkeypatch, initial):
    calls = mock_feeds(monkeypatch, {None: page(message(3, "$ONE listed on Upbit spot"))})
    slug = "upbit-spot-listing-one-2026-11-13"
    finished = {"tk": "ONE", "us": 1794545202123456, "mk": {"q": 1, "tr": {"t": [-10, 20], "p": [100, 5]}}}
    calls.charts[slug] = {**finished, **initial} if isinstance(initial, dict) else initial
    options = dict(count=1, chart_dir=tmp_path, include_missing_charts=False)
    row, = signals.collect_signals(**options)["rows"]
    assert row["chart_pending"] and "published_chart_key" not in row
    if initial == {"tk": "OTHER"}:
        assert row["detected_at"] is None
    assert not list(tmp_path.glob("cl1-*.json"))
    calls.charts[slug] = finished
    ready, = signals.collect_signals(**options)["rows"]
    path = tmp_path / (ready["published_chart_key"] + ".json")
    assert "chart_pending" not in ready and json.loads(path.read_bytes()) == finished
    assert calls.chart_requests == [slug, slug]


def test_unwritable_published_cache_keeps_direct_source_and_lbank_clock(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {None: page(message(3, "$ONE listed on Upbit spot"))})
    calls.charts["upbit-spot-listing-one-2026-11-13"] = {
        "tk": "ONE", "us": 1794545202123456, "mk": {"q": 1, "tr": {"t": [-10, 20], "p": [100, 5]}}}

    def full(*args, **kwargs):
        raise OSError("Disk full")

    monkeypatch.setattr("news_panel.signal_charts.NamedTemporaryFile", full)
    row, = signals.collect_signals(1, chart_dir=tmp_path, include_missing_charts=False)["rows"]
    assert "chart_key" not in row and "published_chart_key" not in row and row["chart_pending"]
    assert row["detected_at"] == "2026-11-13T04:46:42.123456Z"


def test_published_cache_replaces_damaged_and_mismatched_copies(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {None: page(message(3, "$ONE listed on Upbit spot"))})
    slug = "upbit-spot-listing-one-2026-11-13"
    chart = calls.charts[slug] = {"tk": "ONE", "us": 1794545202123456,
                                 "mk": {"q": 1, "b": {"s": [-10, 10], "c": [100, -1]}}}
    row, = signals.collect_signals(1, chart_dir=tmp_path)["rows"]
    path = tmp_path / (row["published_chart_key"] + ".json")
    for bad in ("{", json.dumps({**chart, "tk": "OTHER"}), json.dumps({**chart, "incomplete": True})):
        path.write_text(bad)
        assert signals.collect_signals(1, chart_dir=tmp_path)["rows"] == [row]
        assert json.loads(path.read_bytes()) == chart
    assert calls.chart_requests == [slug] * 4


def test_published_rows_have_independent_cached_lbank_histories_even_with_generated_rows_off(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {None: page(message(3, "$ONE, $TWO listed on Upbit spot"))},
                       chart_index("upbit-spot-listing-one", "upbit-spot-listing-two"), lbank=True)
    calls.charts["upbit-spot-listing-one-2026-11-13"] = {
        "tk": "ONE", "us": 1794545202123456,
        "mk": {"v": "binance_perp", "q": 1, "tr": {"t": [-10, 20], "p": [99, 2]}}}
    lookups = []

    def generate(self, rows, *, lbank_only):
        assert lbank_only and self.lbank_through_ms == 1_200_500
        for row in rows:
            lookups.append(row["ticker"])
            if row["ticker"] == "ONE":
                assert row["detected_at"] == "2026-11-13T04:46:42.123456Z"
                yield row, viewer_chart(row, mk={"v": "lbank_spot", "q": 1, "tr": {"t": [-10, 20], "p": [100, 5]}})
            else:
                yield row, None

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        assert client.get("/api/signals?lbank_through_ms=-1").status_code == 422
        for _ in range(2):
            query = {"count": 1, "include_missing_charts": False, "lbank_through_ms": 1_200_500}
            first, second = client.get("/api/signals", params=query).json()["rows"]
            assert "chart_key" not in first and "chart_key" not in second
            assert first["published_chart_key"].startswith("cl1-")
            assert second["ticker"] == "TWO" and "lbank_chart_key" not in second
            assert first["lbank_chart_key"].startswith("lb1-listing-3-")
            chart = client.get(f"/api/signal-charts/{first['lbank_chart_key']}.json").json()
            assert chart["tk"] == "ONE" and chart["mk"]["v"] == "lbank_spot"
    assert lookups == ["ONE", "TWO", "TWO"]
    assert calls.chart_requests.count("upbit-spot-listing-one-2026-11-13") == 1


def test_only_adds_lbank_when_the_primary_did_not_already_resolve_it(tmp_path, monkeypatch):
    rows = [{"id": i, "timestamp": "2026-11-13T04:46:42Z", "ticker": ticker, "action": "Listing",
             "market": "Spot", "exchange": "Coinbase", "detected_at": None}
            for i, ticker in enumerate(["FINE", "OTHER", "MISS", "COARSE"], 1)]
    checked = []

    def generate(self, batch, *, lbank_only=False):
        for row in batch:
            name = row["ticker"]
            if lbank_only:
                checked.append(name)
                if name == "COARSE":
                    yield row, viewer_chart(row, mk={"v": "lbank_spot", "b": {"s": [0]}})
                elif checked.count(name) == 2:
                    yield row, None  # The snapshot rolled past the event. Keep the saved partial data.
                else:
                    yield row, viewer_chart(row, mk={"v": "lbank_perp", "a": {"s": [-1, 1]}},
                                            encours=checked.count(name) == 1)
            else:
                market = "lbank_spot" if name == "FINE" else "binance_perp"
                yield viewer_chart(row, mk={"v": market, "tr": {"t": [-1, 2]}}, lbank_unavailable=name == "MISS")

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    for i in range(4):
        with SignalCharts(tmp_path) as viewer:
            viewer.attach(rows)
            viewer.attach_lbank(rows)
        assert all(row["chart_key"].startswith("cb1-") for row in rows)
        assert [row["ticker"] for row in rows if "lbank_chart_key" in row] == ["OTHER"]
        assert bool(rows[1].get("lbank_chart_pending")) == (i < 2)
    assert checked == ["OTHER", "COARSE", "OTHER", "COARSE", "OTHER", "COARSE", "COARSE"]


def test_minute_only_charts_skip_coins_and_refill_posts_on_generation_and_cache_hit(tmp_path, monkeypatch):
    mock_feeds(monkeypatch, {None: page(
        message(8, "$MIN listed on Coinbase spot"),
        message(7, "$OLD, $TEN listed on Coinbase spot"),
        message(6, "$SEC listed on Coinbase spot"),
        message(5, "$TRADE listed on Coinbase spot"),
    )})
    generated = []

    def generate(self, rows):
        for row in rows:
            ticker = row["ticker"]
            generated.append(ticker)
            if ticker == "MIN":
                yield viewer_chart(row, min_entry_ms=60000)
                continue
            market = {"d": {"s": [-60, 60]}, "tr": {"t": []}}
            market.update({"OLD": {}, "TEN": {"b": {"s": [0]}}, "SEC": {"a": {"s": [0]}},
                           "TRADE": {"tr": {"t": [1]}}}[ticker])
            yield viewer_chart(row, mk=market)

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    for _ in range(2):
        rows = signals.collect_signals(3, "Coinbase", "Listing", chart_dir=tmp_path)["rows"]
        assert [(r["ticker"], r["ticker_position"]) for r in rows] == [("TEN", 2), ("SEC", 1), ("TRADE", 1)]
    assert generated == ["MIN", "OLD", "TEN", "SEC", "TRADE"]


@pytest.mark.parametrize("include_missing", [True, False])
def test_minute_only_published_chart_does_not_count_toward_limit(monkeypatch, include_missing):
    calls = mock_feeds(monkeypatch, {None: page(message(3, "$MIN listed on Binance spot"),
                                               message(2, "$FINE listed on Binance spot"))},
                       chart_index("binance-spot-listing-min", "binance-spot-listing-fine"))
    minute = {"d": {"s": [-60, 60]}}
    calls.charts["binance-spot-listing-min-2026-11-13"] = {"mk": minute}
    calls.charts["binance-spot-listing-fine-2026-11-13"] = {"mk": {**minute, "c": {"s": [0]}}}
    rows = signals.collect_signals(1, "Binance", "Listing", include_missing_charts=include_missing)["rows"]
    assert [r["ticker"] for r in rows] == ["FINE"]


def test_upbit_before_first_published_chart_generates_and_serves_both_coins_by_default(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {
        2271: page(message(2270, "$IN, $B3 listed on Upbit spot", "2025-09-24T08:10:02Z")),
    }, chart_index("upbit-spot-listing-b3", day="2026-05-07"))
    generated = []

    def generate(self, rows):
        for row in rows:
            generated.append(row["ticker"])
            yield viewer_chart(row, cex=row["exchange"])

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        params = dict(count=1, exchange="Upbit", action="Listing", before_listing=2271)
        assert client.get("/api/signals", params={**params, "include_missing_charts": "bad"}).status_code == 422
        rows = client.get("/api/signals", params=params).json()["rows"]
        assert [(r["id"], r["ticker"], r["ticker_position"]) for r in rows] == [(2270, "IN", 1), (2270, "B3", 2)]
        for row in rows:
            chart = client.get(f"/api/signal-charts/{row['chart_key']}.json").json()
            assert chart["tk"] == row["ticker"] and chart["cex"] == "Upbit"
        assert client.get("/api/signals", params={**params, "include_missing_charts": False}).json()["rows"] == []
        assert client.get("/api/signals", params={**params, "ticker_limit": 2}).json()["rows"] == rows[1:]
    assert calls.cursors == [2271, 2271, 2271]
    assert generated == ["IN", "B3"]


def test_mixed_post_uses_published_chart_first_and_resolves_detection_before_generation(tmp_path, monkeypatch):
    event = {"cex": "upbit", "type": "spot_listing", "ticker": "TWO", "detected_at_us": 1794545202123456}
    calls = mock_feeds(monkeypatch, {
        None: page(message(5, "$ONE, $TWO listed on Upbit spot"), before=5),
        5: page(message(4, "$MISS listed on Upbit spot")),
    }, chart_events=[event])
    generated = []

    def generate(self, rows):
        for row in rows:
            generated.append((row["ticker"], row["detected_at"]))
            yield None if row["ticker"] == "MISS" else viewer_chart(row)

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    options = dict(exchange="Upbit", action="Listing", after_listing=4, before_listing=5, cached_count=1,
                   chart_dir=tmp_path)
    first, second = signals.collect_signals(3, **options)["rows"]
    assert "chart_key" not in first and first["ticker"] == "ONE"
    assert second["chart_key"] and second["detected_source"] == "CryptoListing.ws"
    assert calls.chart_catalog == calls.upbit_catalog == 1
    assert signals.collect_signals(3, **options, include_missing_charts=False)["rows"] == [first]
    assert generated == [("TWO", "2026-11-13T04:46:42.123456Z"), ("MISS", None)]


def test_empty_index_still_scans_both_feeds_and_generates_charts_for_unmapped_markets(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {
        None: page(message(4, "$A live on Binance Alpha 2.0"), message(3, "$B added to Coinbase roadmap")),
    }, index={}, delistings={
        None: page(message(4, "$C delisted from Bithumb spot", "2026-11-13T04:46:43Z", "DelistingsFeed")),
    })
    monkeypatch.setattr(SignalCharts, "_generate", lambda self, rows: map(viewer_chart, rows))
    rows = signals.collect_signals(3, chart_dir=tmp_path)["rows"]
    assert [(r["ticker"], r["action"]) for r in rows] == [("C", "Delisting"), ("A", "Listing"), ("B", "Listing")]
    assert all(r["chart_key"] for r in rows)
    assert signals.collect_signals(3, include_missing_charts=False) == {"rows": []}
    assert signals.collect_signals(3, "Coinbase", include_missing_charts=False) == {"rows": []}
    assert calls.listing_searches == [None] and calls.delisting_cursors == [None]


def test_non_upbit_skips_upbit_before_counting_and_keeps_coinbase_history(tmp_path, monkeypatch):
    index = chart_index("upbit-spot-listing-one", "upbit-spot-delisting-two", "binance-spot-listing-one")
    calls = mock_feeds(monkeypatch, {
        None: page(message(10, "$ONE listed on Upbit spot"), message(9, "$ONE listed on Binance spot"), before=9),
        9: page(message(8, "$CARDS added to Coinbase roadmap", "2026-11-11T10:00:00Z")),
    }, index, delistings={
        None: page(message(7, "$TWO delisted from Upbit spot", channel="DelistingsFeed"),
                   message(6, "$TIME delisted from Coinbase spot", "2026-11-12T05:00:00Z", "DelistingsFeed")),
    })
    monkeypatch.setattr(SignalCharts, "_generate", lambda self, rows: map(viewer_chart, rows))
    rows = signals.collect_signals(3, exchange="non-upbit", chart_dir=tmp_path)["rows"]
    assert [(row["exchange"], row["id"]) for row in rows] == [("Binance", 9), ("Coinbase", 6), ("Coinbase", 8)]
    assert calls.cursors == [None, 9] and calls.delisting_cursors == [None]


def test_coinbase_coins_have_separate_charts_and_backfill_by_post(tmp_path, monkeypatch):
    mock_feeds(monkeypatch, {None: page(message(4, "$MISS, $A, $B added to Coinbase roadmap"),
                                       message(3, "$MISS added to Coinbase roadmap"),
                                       message(2, "$C added to Coinbase roadmap"))})

    def generate(self, rows):
        for row in rows:
            yield None if row["ticker"] == "MISS" else viewer_chart(row)

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    second, = signals.collect_signals(1, "Coinbase", "Listing", ticker_limit=2, chart_dir=tmp_path)["rows"]
    assert (second["ticker"], second["ticker_position"]) == ("A", 2)
    rows = signals.collect_signals(2, "Coinbase", "Listing", ticker_limit="all", chart_dir=tmp_path)["rows"]
    assert [(r["id"], r["ticker"], r["ticker_position"]) for r in rows] == [(4, "A", 2), (4, "B", 3), (2, "C", 1)]
    assert len({r["chart_key"] for r in rows}) == 3


def test_coinbase_market_and_ticker_filters_backfill_and_serve_cached_chart(tmp_path, monkeypatch):
    detail = "https://newlistings.pro/listings/coinbase/axis-123"
    detected = "2026-11-13T04:46:41.876543Z"
    calls = mock_feeds(monkeypatch, {
        None: page(message(10, "$A, $B listed on Coinbase spot"), message(9, "$PEARL added to Coinbase roadmap"),
                   message(8, "$MISS, $ON added to Coinbase roadmap"), before=8),
        8: page(message(7, f'<a href="{detail}">$AXIS, $PEARL added to Coinbase roadmap・</a>')),
    }, index=requests.Timeout())
    generated = []

    def generate(self, rows):
        for row in rows:
            generated.append((row["ticker"], row["detected_at"]))
            yield None if row["ticker"] == "MISS" else viewer_chart(row)

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    monkeypatch.setattr(signals, "listing_details", lambda *args: ListingDetails(detected))
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        query = {"count": 1, "exchange": "Coinbase", "ticker_count": "multi", "ticker_limit": 1, "market": "Roadmap"}
        assert client.get("/api/signals", params={**query, "market": "Spot"}).status_code == 422
        assert client.get("/api/signals", params={**query, "exchange": "Upbit"}).status_code == 422
        assert client.get("/api/signals", params={**query, "action": "Delisting"}).json() == {"rows": []}
        row, = client.get("/api/signals", params=query).json()["rows"]
        assert (row["ticker"], row["action"], row["market"]) == ("AXIS", "Listing", "Roadmap")
        key = row["chart_key"]
        assert "mk" not in row and "chart_pending" not in row
        assert client.get(f"/api/signal-charts/{key}.json").json()["tk"] == "AXIS"
        assert client.get("/api/signal-charts/unknown.json").status_code == 404
        assert calls.chart_index == 0 and calls.cursors == [None, 8] and not calls.delisting_cursors
        assert calls.listing_searches == ["Coinbase roadmap", None]
        assert generated == [("MISS", None), ("AXIS", detected)]
        repeat = client.get("/api/signals", params={**query, "before_listing": 8})
        assert repeat.json()["rows"] == [row] and len(generated) == 2


def test_coinbase_rows_merge_with_published_charts_beyond_chart_history(tmp_path, monkeypatch):
    calls = mock_feeds(monkeypatch, {
        None: page(message(12, "$ONE listed on Upbit spot"), message(11, "$CARDS listed on Coinbase spot",
                   "2026-11-12T10:00:00Z"), before=11),
        11: page(message(9, "$A listed on Coinbase International futures", "2026-11-11T10:00:00Z")),
    }, delistings={
        None: page(message(11, "$TIME delisted from Coinbase spot", "2026-11-12T05:00:00Z", "DelistingsFeed"),
                   message(8, "$TRIA delisted from Coinbase futures", "2026-11-10T05:00:00Z", "DelistingsFeed"))
    })

    def generate(self, rows):
        for row in rows:
            yield viewer_chart(row)

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    rows = signals.collect_signals(6, chart_dir=tmp_path)["rows"]
    assert [row["ticker"] for row in rows] == ["ONE", "CARDS", "TIME", "A", "TRIA"]
    assert "chart_key" not in rows[0]
    assert len({row["chart_key"] for row in rows[1:]}) == 4
    assert calls.cursors == [None, 11] and calls.delisting_cursors == [None]


@pytest.mark.parametrize("flag", ["encours", "incomplete"])
def test_coinbase_cached_refresh_backfills_only_the_gap_and_rebuilds_pending_charts(tmp_path, monkeypatch, flag):
    calls = mock_feeds(monkeypatch, {
        None: page(message(6, "$CARDS listed on Coinbase spot"), message(5, "$ONE listed on Coinbase spot")),
        5: page(message(4, "$MISS listed on Coinbase spot"), message(3, "$TWO listed on Coinbase spot")),
    })
    generated = []

    def generate(self, rows):
        for row in rows:
            generated.append(row["ticker"])
            yield None if row["ticker"] == "MISS" else viewer_chart(row, **{flag: len(generated) == 1})

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    params = dict(exchange="Coinbase", action="Listing", chart_dir=tmp_path)
    fresh, older = signals.collect_signals(3, **params, after_listing=5, before_listing=5, cached_count=1)["rows"]
    assert fresh["chart_pending"] and older["ticker"] == "TWO"
    assert calls.cursors == [None, 5]
    updated, = signals.collect_signals(1, **params)["rows"]
    assert updated["chart_key"] == fresh["chart_key"] and "chart_pending" not in updated
    assert generated == ["CARDS", "MISS", "TWO", "CARDS"]


def test_coinbase_chart_cache_separates_anchors_and_recovers_invalid_files(tmp_path, monkeypatch):
    generated = []

    def generate(self, rows):
        for row in rows:
            generated.append(row["detected_at"])
            yield viewer_chart(row)

    monkeypatch.setattr(SignalCharts, "_generate", generate)
    monkeypatch.setenv("WIRELOG_SIGNAL_CHART_DIR", str(tmp_path))
    sample = {"id": 3599, "timestamp": "2026-11-03T22:08:52Z", "ticker": "CARDS", "action": "Listing",
              "market": "Roadmap", "exchange": "Coinbase", "detected_at": None}
    confirmed = {**sample, "detected_at": "2026-11-03T22:08:51.567891Z"}
    with SignalCharts(None) as viewer:
        viewer.attach([sample, confirmed])
        assert sample["chart_key"] != confirmed["chart_key"]
        path = tmp_path / f"{sample['chart_key']}.json"
        for invalid in ("{", json.dumps(viewer_chart({**sample, "ticker": "OTHER"})), json.dumps(viewer_chart(confirmed))):
            path.write_text(invalid)
            viewer.attach([sample, confirmed])
            assert json.loads(path.read_bytes())["tk"] == "CARDS"
    assert generated == [None, confirmed["detected_at"], None, None, None]


def test_keeps_the_whole_oldest_indexed_utc_day_without_requesting_earlier_pages(monkeypatch):
    index = chart_index("upbit-spot-listing-one", "upbit-spot-listing-two")
    index.update(chart_index("binance-spot-listing-other", day="2026-11-09"))
    calls = mock_feeds(monkeypatch, {
        None: page(message(10, "$ONE listed on Upbit spot", "2026-11-13T23:59:59Z"), before=10),
        10: page(message(9, "$TWO listed on Upbit spot", "2026-11-13T00:00:00Z"),
                 message(8, "$OLD listed on Upbit spot", "2026-11-12T23:59:59Z"), before=8),
    }, index)
    rows = signals.collect_signals(20, "Upbit", include_missing_charts=False)["rows"]
    assert [row["ticker"] for row in rows] == ["ONE", "TWO"]
    assert calls.cursors == [None, 10]


@pytest.mark.parametrize("index", [requests.Timeout(), requests.HTTPError(), b"not-json", [],
                                   {"error": "temporarily unavailable"}])
def test_chart_index_failure_is_reported(monkeypatch, index):
    calls = mock_feeds(monkeypatch, {}, index)
    with pytest.raises(signals.SignalFeedError, match="CryptoListing"):
        signals.collect_signals(3)
    assert calls.chart_index == 1
    assert calls.cursors == []


def test_empty_history(monkeypatch):
    mock_feeds(monkeypatch, {None: page('<div class="tme_no_messages_found">No posts found</div>')})
    assert signals.collect_signals(1) == {"rows": []}


def test_telegram_rate_limit(monkeypatch):
    response = requests.Response()
    response.status_code = 429
    mock_feeds(monkeypatch, {None: requests.HTTPError(response=response)})
    with pytest.raises(signals.SignalFeedError, match="rate limiting"):
        signals.collect_signals(3)


@pytest.mark.parametrize("pages,error", [
    ({None: "<p>Channel unavailable</p>"}, "history"),
    ({None: page()}, "unrecognized"),
    ({None: page(message(5, "$ONE listed on Binance spot", "yesterday"))}, "timestamp"),
    ({None: page(message(5, "Non-signal"), before="oops")}, "cursor"),
    ({None: page(message(8, "skip"), before=8), 8: page(message(7, "skip"), before=8)}, "advancing"),
    ({None: requests.Timeout()}, "timed out"),
])
def test_bad_upstream_is_reported(monkeypatch, pages, error):
    mock_feeds(monkeypatch, pages)
    with pytest.raises(signals.SignalFeedError, match=error):
        signals.collect_signals(3)


def test_local_lbank_retry_only_checks_incomplete_rows(tmp_path, monkeypatch):
    row = {"ticker": "Z", "exchange": "Coinbase", "id": 13, "market": "Spot", "action": "Listing",
           "timestamp": "2026-01-01T10:00:00Z", "detected_at": "2026-01-01T09:59:59.124567Z",
           "text": "signal", "lbank_chart_pending": True, "chart_key": "cb1-existing"}
    ready = {**row, "id": 14, "lbank_chart_pending": False, "lbank_chart_key": "lb1-existing"}
    missing = {**row, "id": 15, "lbank_chart_pending": False, "lbank_miss_key": "lbm1-confirmed"}
    calls = []

    def retry(self, rows):
        assert self.lbank_through_ms == 86_400_500
        assert self.directory == tmp_path / "signal-charts"
        assert rows == [row]
        calls.append(rows[0]["id"])
        rows[0].pop("lbank_chart_pending")
        rows[0]["lbank_chart_key"] = "lb1-result"

    monkeypatch.setattr(SignalCharts, "attach_lbank", retry)
    monkeypatch.setattr("news_panel.app.collect_signals", lambda *args: pytest.fail("unexpected feed lookup"))
    body = {"lbank_through_ms": 86_400_500, "rows": [ready, row, missing]}
    path = "/api/signals/lbank"
    with TestClient(create_app(tmp_path), base_url="http://127.0.0.1") as client:
        assert client.post(path, json=body).status_code == 403
        client.headers.update({"X-Wirelog": "1"})
        response = client.post(path, json=body)
        assert response.status_code == 200
        expected = {**row, "lbank_chart_key": "lb1-result"}
        expected.pop("lbank_chart_pending")
        assert response.json() == {"rows": [expected], "retry_count": 1}
        for invalid in ({"action": "../invalid"}, {"id": True}, {"detected_at": "2026-01-01"}):
            assert client.post(path, json={**body, "rows": [{**row, **invalid}]}).status_code == 422
        for value in (0, 172_800_001, 12.5):
            assert client.post(path, json={**body, "lbank_through_ms": value}).status_code == 422
    assert calls == [13]


def test_api_default_count_validation_and_upstream_error(tmp_path, monkeypatch):
    counts = []

    def collect(count, exchange=None, action=None, ticker_count=None, *cursors):
        counts.append(count)
        assert exchange is None
        assert action is None
        assert ticker_count is None
        if count == 7:
            raise signals.SignalFeedError("Telegram is rate limiting requests. Try again later.")
        return {"rows": []}

    monkeypatch.setattr("news_panel.app.collect_signals", collect)
    client = TestClient(create_app(tmp_path), base_url="http://127.0.0.1")
    try:
        assert client.get("/api/signals").json() == {"rows": []}
        assert client.get("/api/signals?count=1234").status_code == 200
        for invalid in ("0", "-1", "1.5", "word"):
            assert client.get("/api/signals", params={"count": invalid}).status_code == 422
        failure = client.get("/api/signals?count=7")
        assert failure.status_code == 502 and "rate limiting" in failure.json()["detail"]
        assert counts == [20, 1234, 7]
    finally:
        client.close()
