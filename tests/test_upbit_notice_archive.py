import json

import pytest
from bs4 import BeautifulSoup

from news_panel import announcement_currency as notices


NOTICE_ID = "f44da668-4caa-45e2-ac09-1807191862b5"
NOTICE_URL = f"https://upbit.com/service_center/notice?id={NOTICE_ID}"
TITLE = "스테이블(STABLE), 오픈유에스디(OUSD), 에프디유에스디(FDUSD) 신규 거래지원 안내"
ARCHIVE_ENTRY = {
    "id": 57328, "title": TITLE, "exchange": "UPBIT",
    "link": "https://upbit.com/service_center/notice?id=6863", "publishedAt": "2026-12-04T04:22:54Z",
}
TABLE = """<table><thead><tr><th>디지털 자산</th><th>마켓</th></tr></thead><tbody>
    <tr><td>스테이블(STABLE)</td><td>KRW, BTC, USDT</td></tr>
    <tr><td>오픈유에스디(OUSD)</td><td>BTC, USDT</td></tr>
    <tr><td>에프디유에스디(FDUSD)</td><td>BTC, USDT</td></tr></tbody></table>"""


def mock_unavailable_notice(monkeypatch, *, telegram_id=NOTICE_ID, archive_entry=None, detail_link=None):
    entry = ARCHIVE_ENTRY | (archive_entry or {})
    telegram = f"""<div class="tgme_widget_message" data-post="upbit_news/2279">
        <div class="tgme_widget_message_text">[거래] {TITLE}<br/>
        <a href="https://www.upbit.com/service_center/notice?id={telegram_id}&amp;view=share">공지사항 확인하기</a></div>
        <a class="tgme_widget_message_date"><time datetime="2026-12-04T04:22:55+00:00"></time></a></div>
        <div class="tgme_widget_message" data-post="upbit_news/2280">
        <div class="tgme_widget_message_text">[거래] {TITLE} (STABLE 거래지원 개시 시점 추가 변경 안내)<br/>
        <a href="https://www.upbit.com/service_center/notice?id={telegram_id}&amp;view=share">업데이트 내용 확인하기</a></div>
        <a class="tgme_widget_message_date"><time datetime="2026-12-04T04:50:15+00:00"></time></a></div>"""

    def page(number, minute):
        assert number == 0
        return {"last": True, "announcements": [entry]}

    def download(url):
        if url in {NOTICE_URL, f"https://api-manager.upbit.com/api/v1/announcements/{NOTICE_ID}"}:
            return b""
        if url == f"https://t.me/s/upbit_news?q={NOTICE_ID}":
            return telegram.encode()
        assert url == "https://www.web3paper.net/api/proxy/exchange-announcements/57328"
        return json.dumps(entry | {"link": detail_link or entry["link"], "content": TABLE}).encode()

    monkeypatch.setattr(notices, "_paper_upbit_page", page)
    monkeypatch.setattr(notices, "_download", download)


@pytest.mark.parametrize("ticker,expected", [
    ("STABLE", "KRW, BTC, USDT"), ("OUSD", "BTC, USDT"), ("FDUSD", "BTC, USDT"), ("USD", None),
])
def test_archived_upbit_notice_reads_only_the_requested_asset(monkeypatch, ticker, expected):
    mock_unavailable_notice(monkeypatch)
    assert notices.announcement_currency(NOTICE_URL, ticker, "Upbit") == expected


def test_verified_archived_publication_is_reused_when_the_live_notice_is_unavailable(monkeypatch):
    mock_unavailable_notice(monkeypatch)
    page = notices.AnnouncementPage(NOTICE_URL, "Upbit")
    notices.announcement_details(NOTICE_URL, "OUSD", "Upbit", "Spot", None, page=page)
    assert page.published_at == ARCHIVE_ENTRY["publishedAt"]


@pytest.mark.parametrize("changes", [
    {"telegram_id": "f44da668-4caa-45e2-ac09-1807191862b6"},
    {"archive_entry": {"publishedAt": "2026-12-05T04:22:54Z"}},
    {"archive_entry": {"title": "스테이블(STABLE) 신규 거래지원 안내"}},
    {"detail_link": "https://upbit.com/service_center/notice?id=6864"},
])
def test_unrelated_upbit_archives_do_not_supply_a_currency(monkeypatch, changes):
    mock_unavailable_notice(monkeypatch, **changes)
    assert notices.announcement_currency(NOTICE_URL, "STABLE", "Upbit") is None


SAPIEN_ID = "f47692a0-e124-4271-b328-c5a89ea213a8"
SAPIEN_URL = f"https://www.upbit.com/service_center/notice?id={SAPIEN_ID}&view=share"
SAPIEN_TITLE = "사피엔(SAPIEN) 신규 거래지원 안내 (BTC, USDT 마켓)"
SAPIEN_REVISION = SAPIEN_TITLE + " (거래지원 개시 시점 변경 안내)"
SAPIEN_PUBLISHED = "2026-12-07T07:30:02Z"


def sapien_schedule(monkeypatch, *, title=SAPIEN_REVISION, link=SAPIEN_URL, symbol="SAPIEN", event="신규 상장"):
    entry = {"id": 57342, "exchange": "UPBIT", "publishedAt": SAPIEN_PUBLISHED,
             "link": "https://upbit.com/service_center/notice?id=6870", "title": SAPIEN_TITLE}
    original = """<table><tr><th>디지털 자산</th><th>마켓</th><th>입출금 개시 시점</th><th>거래지원 개시 시점</th></tr>
        <tr><td>사피엔(SAPIEN)</td><td>BTC, USDT</td><td>공지 게시 시점으로부터 1시간 30분 이내</td>
        <td>12월 7일 18시 30분 예정</td></tr></table>"""
    posts = "".join(f"""<div class="tgme_widget_message" data-post="upbit_news/{post_id}">
        <div class="tgme_widget_message_text">[거래] {headline}<br>
        <a href="{SAPIEN_URL}">공지사항 확인하기</a></div>
        <a class="tgme_widget_message_date"><time datetime="{stamp}"></time></a></div>"""
        for post_id, headline, stamp in [(2290, SAPIEN_TITLE, "2026-12-07T07:30:03Z"),
                                         (2291, SAPIEN_REVISION, "2026-12-07T09:25:02Z")])
    calendar = f"""<article class="page_row__IW_MN"><div class="page_rowHead__TYDVF">
        <span aria-label="{event}" role="img" title="{event}"></span><img alt="업비트" src="/exchanges/upbit.png">
        <span class="page_product__A8Feg">현물</span><h3 title="{title}">{title}</h3></div>
        <div class="page_schedule__azeRj"><span>{"상장" if event == "신규 상장" else "종료"}</span>
        <time datetime="2026-12-07T12:30:00.000Z">2026. 12. 7. 21:30</time></div>
        <div class="page_symbolList__zQZcd"><span class="page_symbol__1_da5 page_listingSymbol__r46Uu num">
        {symbol}-BTC</span><span class="page_symbol__1_da5 page_listingSymbol__r46Uu num">{symbol}-USDT</span></div>
        <a href="{link}">공식 공지 ↗</a></article>"""
    def calendar_page(month, minute):
        assert month == "2026-12"
        return BeautifulSoup(calendar, "lxml")

    responses = {SAPIEN_URL: b"", f"https://api-manager.upbit.com/api/v1/announcements/{SAPIEN_ID}": b"",
                 "https://api-manager.upbit.com/api/v1/announcements/6870": b"",
                 f"https://t.me/s/upbit_news?q={SAPIEN_ID}": posts.encode(),
                 f"{notices.PAPER_NOTICES}/57342": json.dumps(entry | {"content": original}).encode()}
    monkeypatch.setattr(notices, "_download", responses.__getitem__)
    monkeypatch.setattr(notices, "_paper_upbit_page", lambda page, minute: {"last": True, "announcements": [entry]})
    monkeypatch.setattr(notices, "_upbit_calendar", calendar_page)
    return notices.announcement_details(SAPIEN_URL, "SAPIEN", "Upbit", "Spot", SAPIEN_PUBLISHED,
                                       need_currency=False)[1]


def test_hosted_sapien_schedule_includes_postponement_and_original_time(monkeypatch):
    assert sapien_schedule(monkeypatch) == {
        "current": ["2026-12-07T12:30:00Z"], "previous": ["2026-12-07T09:30:00Z"]}


@pytest.mark.parametrize("changes", [
    {"symbol": "OTHER"}, {"link": "https://www.upbit.com/service_center/notice"},
    {"link": NOTICE_URL}, {"event": "상장폐지"}, {"title": SAPIEN_TITLE},
])
def test_hosted_sapien_rejects_mismatched_or_stale_calendar_entries(monkeypatch, changes):
    schedule = sapien_schedule(monkeypatch, **changes)
    assert not schedule or not schedule["current"]
