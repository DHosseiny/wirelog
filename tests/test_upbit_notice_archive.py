import json

import pytest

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


@pytest.mark.parametrize("changes", [
    {"telegram_id": "f44da668-4caa-45e2-ac09-1807191862b6"},
    {"archive_entry": {"publishedAt": "2026-12-05T04:22:54Z"}},
    {"archive_entry": {"title": "스테이블(STABLE) 신규 거래지원 안내"}},
    {"detail_link": "https://upbit.com/service_center/notice?id=6864"},
])
def test_unrelated_upbit_archives_do_not_supply_a_currency(monkeypatch, changes):
    mock_unavailable_notice(monkeypatch, **changes)
    assert notices.announcement_currency(NOTICE_URL, "STABLE", "Upbit") is None
