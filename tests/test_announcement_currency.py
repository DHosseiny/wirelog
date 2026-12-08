import json

import pytest
import requests

from news_panel import announcement_currency as notices


def test_notice_links_favor_exchange_and_reject_unrelated_hosts():
    detail = "https://newlistings.pro/listings/upbit/coin"
    notice = "https://upbit.com/service_center/notice?id=1234"
    links = [detail, "https://upbit.com.attacker.test/1234", notice, notice,
             "https://upbit.com@other.test/1234", "https://[broken",
             "https://newlistings.pro/listings/binance/other"]
    assert notices.announcement_urls(links, "Upbit") == [notice, detail]


def test_upbit_quote_market_for_specific_asset(monkeypatch):
    def download(url):
        assert url == "https://api-manager.upbit.com/api/v1/announcements/1234"
        return json.dumps({"data": {"title": "Multiple asset listing",
                                    "body": """<table><thead><tr><th>디지털 자산</th><th>마켓</th><th>네트워크</th></tr></thead>
                                    <tbody><tr><td>로켓풀(RPL)</td><td>BTC, USDT</td><td>Ethereum</td></tr>
                                    <tr><td>오로치(ON)</td><td>KRW, BTC, USDT</td><td>Ethereum</td></tr></tbody></table>"""}})

    monkeypatch.setattr(notices, "_download", download)
    url = "https://upbit.com/service_center/notice?id=1234"
    assert notices.announcement_currency(url, "RPL", "Upbit") == "BTC, USDT"
    assert notices.announcement_currency(url, "ON", "Upbit") == "KRW, BTC, USDT"


def test_shared_upbit_notice_reads_each_assets_market_from_html(monkeypatch):
    notice_id = "f44da668-4caa-45e2-ac09-1807191862b5"
    url = f"https://www.upbit.com/service_center/notice?id={notice_id}&view=share"
    html = """<article><h1>STABLE, OUSD, FDUSD 신규 거래지원 안내</h1>
        <table><tr><th>디지털 자산</th><th>전일 종가</th></tr>
        <tr><td>OUSD</td><td>1200 KRW</td></tr></table>
        <table><tr><th>디지털 자산</th><th>마켓</th><th>네트워크</th></tr>
        <tr><td>스테이블(STABLE)</td><td>KRW, BTC, USDT</td><td>Stable</td></tr>
        <tr><td>오픈유에스디(OUSD)</td><td>BTC, USDT</td><td>Base</td></tr>
        <tr><td>에프디유에스디(FDUSD)</td><td>BTC, USDT</td><td>Ethereum</td></tr></table></article>"""
    def download(source):
        if source == url:
            return html.encode()
        if source == f"https://t.me/s/upbit_news?q={notice_id}":
            return b""
        assert source == f"https://api-manager.upbit.com/api/v1/announcements/{notice_id}"
        raise requests.Timeout()

    monkeypatch.setattr(notices, "_download", download)
    for ticker, expected in [("STABLE", "KRW, BTC, USDT"), ("OUSD", "BTC, USDT"), ("FDUSD", "BTC, USDT"), ("USD", None)]:
        assert notices.announcement_currency(url, ticker, "Upbit") == expected


def test_binance_article_reads_trading_pairs(monkeypatch):
    code = "05eeda9d94484204b67d2fb8dd7ebd38"
    body = {"node": "element", "tag": "p", "child": [
        {"node": "text", "text": "New Spot Trading Pairs: "},
        {"node": "text", "text": "MON/USDT, MON/USDC, and MON/TRY"},
    ]}
    monkeypatch.setattr(notices, "_download", lambda url: json.dumps({
        "data": {"title": "Binance Will List Monad (MON)", "body": json.dumps(body),
                 "relatedArticles": [{"title": "MON/BTC"}]}}))
    assert notices.announcement_currency(f"https://www.binance.com/en/support/announcement/detail/{code}",
                                         "MON", "Binance") == "USDT, USDC, TRY"


@pytest.mark.parametrize("detected,expected", [
    ("2026-12-03T03:00:03.123456Z", "2026-12-03T03:00:03.123456Z"),
    ("2026-12-03T03:00:03", None), ("invalid", None), (None, None),
])
def test_new_listings_reads_only_linked_announcement(monkeypatch, detected, expected):
    url = "https://newlistings.pro/listings/bithumb/fight-1080cg2n8qe"
    stamp = "" if detected is None else f'<time datetime="{detected}">3 Dec · 03:00:03 UTC</time>'
    html = f"""<main><p>FIGHT/USDT on other exchanges</p>
        <p>Detected on <time datetime="2020-01-02T03:04:05Z"></time></p>
        <section aria-labelledby="h-announcement"><a href="https://feed.bithumb.com/notice/1234">
        파이트(FIGHT) 원화 마켓 추가</a>
        <p>Trading starts <time datetime="2026-12-03T05:00:00Z">later</time></p>
        <p><span>Detected</span><span> on</span> {stamp}</p></section></main>"""
    monkeypatch.setattr(notices, "_download", lambda url: html.encode())
    assert notices.newlistings_details(url, "FIGHT", "Bithumb") == (expected, "KRW")


def test_coinbase_post_and_unavailable_source(monkeypatch):
    url = "https://x.com/CoinbaseAssets/status/1234"

    def download(source):
        assert source.startswith("https://publish.x.com/oembed?")
        return json.dumps({"html": "<blockquote><p>Our PEARL-USD trading pair opens today.</p></blockquote>"})

    monkeypatch.setattr(notices, "_download", download)
    assert notices.announcement_currency(url, "PEARL", "Coinbase") == "USD"

    def timed_out(source):
        raise requests.Timeout()

    monkeypatch.setattr(notices, "_download", timed_out)
    assert notices.announcement_currency(url, "PEARL", "Coinbase") is None


def test_bithumb_matches_url_and_reuses_recent_titles(monkeypatch):
    urls = [f"https://feed.bithumb.com/notice/{n}" for n in (10, 11, 12)]
    calls = []

    def download(url):
        calls.append(url)
        if url.startswith("https://feed-api.bithumb.com/"):
            return json.dumps([{"pc_url": urls[0], "title": "파이트(FIGHT) 원화 마켓 추가"},
                               {"pc_url": urls[1], "title": "코인(COIN) BTC 마켓 추가"}])
        return b""

    monkeypatch.setattr(notices, "_download", download)
    monkeypatch.setattr(notices, "monotonic", lambda: 60)
    assert notices.announcement_currency(urls[0], "FIGHT", "Bithumb") == "KRW"
    assert notices.announcement_currency(urls[1], "COIN", "Bithumb") == "BTC"
    assert notices.announcement_currency(urls[2], "COIN", "Bithumb") is None
    assert calls == ["https://feed-api.bithumb.com/v1/notices?count=20", "https://t.me/s/BithumbExchange?q=12", urls[2]]
    monkeypatch.setattr(notices, "monotonic", lambda: 120)
    assert notices.announcement_currency(urls[1], "COIN", "Bithumb") == "BTC"
    assert calls[-1] == "https://feed-api.bithumb.com/v1/notices?count=20"


def test_historical_bithumb_notice_uses_latest_exact_link(monkeypatch):
    notice = "https://feed.bithumb.com/notice/1655992"
    title = "블레스(BLESS) 원화 마켓 추가 (거래 오픈 오후 6시 예정)"
    html = f"""
        <div class="tgme_widget_message_text">BLESS announcement<br><a href="{notice}">{notice}</a></div>
        <div class="tgme_widget_message_text">[마켓 추가] {title}<br><a href="{notice}">{notice}</a></div>
        <div class="tgme_widget_message_text">BLESS BTC 마켓 추가<br><a href="{notice}0">{notice}0</a></div>
    """
    monkeypatch.setattr(notices, "_bithumb_titles", lambda minute: {})
    def download(url):
        assert url == "https://t.me/s/BithumbExchange?q=1655992"
        return html.encode()

    monkeypatch.setattr(notices, "_download", download)
    assert notices.announcement_currency(notice, "BLESS", "Bithumb") == "KRW"


def test_bithumb_notice_reads_article_heading_when_channel_unavailable(monkeypatch):
    notice = "https://feed.bithumb.com/notice/1655992"
    monkeypatch.setattr(notices, "_bithumb_titles", lambda minute: {})

    def download(url):
        if url == notice:
            return "<h1>공지사항</h1><h2>블레스(BLESS) 원화 마켓 추가 (거래 오픈 오후 6시 예정)</h2>".encode()
        raise requests.Timeout()

    monkeypatch.setattr(notices, "_download", download)
    assert notices.announcement_currency(notice, "BLESS", "Bithumb") == "KRW"


def test_unusable_api_body_falls_back_to_notice_html(monkeypatch):
    code = "05eeda9d94484204b67d2fb8dd7ebd38"
    url = f"https://www.binance.com/en/support/announcement/detail/{code}"

    def download(source):
        if source == url:
            return b"<article>Listing the MON/USDT pair.</article>"
        return json.dumps({"data": {"title": "MON listing", "body": []}})

    monkeypatch.setattr(notices, "_download", download)
    assert notices.announcement_currency(url, "MON", "Binance") == "USDT"
