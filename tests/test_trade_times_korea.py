import pytest
from bs4 import BeautifulSoup

from news_panel.trade_times_korea import (
    bithumb_channel_trade_times, bithumb_preview_trade_times, parse_korean_trade_times,
)


def soup(html):
    return BeautifulSoup(html, "lxml")


@pytest.mark.parametrize("ticker,last,earlier", [
    ("SXT", "13:00", ["06:30", "09:30"]),
    ("SUSHI", "09:30", ["06:30"]),
    ("OTHER", "08:40", []),
])
def test_upbit_revisions_apply_to_named_assets_newest_first(ticker, last, earlier):
    # Upbit 6850 retains the original market table below successive revision blocks.
    notice = soup("""
        > 업데이트 일자 : 2026-12-02 18:25
        ## SXT 거래지원 개시 시점 변경 안내
        - 기존 거래지원 개시 시점 : 2026-12-02 18:30 KST
        - 변경된 거래지원 개시 시점 : 2026-12-02 22:00 KST
        *스시스왑(SUSHI)의 거래지원 개시 시점은 변경되지 않습니다.
        ---
        ## SXT, SUSHI 거래지원 개시 시점 변경 안내
        - 기존 거래지원 개시 시점 : 2026-12-02 15:30 KST
        - 변경된 거래지원 개시 시점 : 2026-12-02 18:30 KST
        <table><tr><th>디지털 자산</th><th>입출금 개시 시점</th><th>거래지원 개시 시점</th></tr>
        <tr><td>스페이스앤드타임(SXT)</td><td>12월 2일 10시</td><td>12월 2일 15시 30분 예정</td></tr>
        <tr><td>스시스왑(SUSHI)</td><td>12월 2일 11시</td><td>12월 2일 15시 30분 예정</td></tr>
        <tr><td>OTHER</td><td>12월 2일 12시</td><td>12월 2일 17시 40분 예정</td></tr></table>""")
    assert parse_korean_trade_times(notice, ticker, "Upbit", "2026-12-02T03:00:00Z") == {
        "current": [f"2026-12-02T{last}:00Z"],
        "previous": [f"2026-12-02T{t}:00Z" for t in earlier],
    }


def test_bithumb_struck_through_inline_updates_and_preceding_update_paragraphs():
    # Bithumb 1652776 has a new opening above the postponement and the original terms.
    original = """
        <p>[ 펄(PRL) 거래지원 ]</p>
        <p>입금/출금 개시 시점 : 2026.04.27 오전 8:00</p>
        <ul><li>거래 개시 시점 : 2026.04.27(월) <s>오후 5:00</s> 오후 8:30 예정</li></ul>
        <p>거래지원 기준에 따른 유동성 확보 상황에 따라 거래 개시 시점이 연기될 수 있습니다.</p>
    """
    delay = "<p>펄(PRL)의 거래 오픈 시점이 연기되었습니다.</p>"
    scheduled = "<p>거래 오픈 시간 : 2026.04.27(월) 오후 11:00 예정</p>"
    def parse(html):
        return parse_korean_trade_times(soup(html), "PRL", "Bithumb", "2026-04-27T06:11:38Z")

    assert parse(original) == {"current": ["2026-04-27T11:30:00Z"], "previous": ["2026-04-27T08:00:00Z"]}
    assert parse(delay + original) == {
        "current": [], "previous": ["2026-04-27T08:00:00Z", "2026-04-27T11:30:00Z"]}
    assert parse(scheduled + delay + original) == {
        "current": ["2026-04-27T14:00:00Z"], "previous": ["2026-04-27T08:00:00Z", "2026-04-27T11:30:00Z"]}


def test_bithumb_multi_asset_arrow_chain_uses_only_selected_section():
    notice = soup("""
        <p>[ 오로치네트워크(ON) 거래지원 ]</p><p>거래 개시 시점 : 2026.11.24(화) 오후 3:00 예정</p>
        <p>[ 생텀(SANC) 거래지원 ]</p><p>입금/출금 개시 시점 : 2026.11.24(화) 오후 1:00</p>
        <p>거래 개시 시점 : 2026.11.24(화) <del>오후 4:00</del> -&gt; <s>오후 5:00</s>
        -&gt; <s>오후 6:00</s> -&gt; 오후 10:00 예정</p>""")
    assert parse_korean_trade_times(notice, "SANC", "Bithumb", "2026-11-24T03:45:35Z") == {
        "current": ["2026-11-24T13:00:00Z"],
        "previous": ["2026-11-24T07:00:00Z", "2026-11-24T08:00:00Z", "2026-11-24T09:00:00Z"],
    }


def test_bithumb_channel_ignores_other_asset_and_unrelated_url_and_marks_pending():
    url = "https://feed.bithumb.com/notice/1655795"
    def post(title, link=url):
        return f"""<div class="tgme_widget_message"><div class="tgme_widget_message_text">
            생텀(SANC), 서브스퀴드(SQD) 원화 마켓 추가 ({title})<br><a href="{link}">{link}</a></div>
            <a class="tgme_widget_message_date"><time datetime="2026-11-24T03:00:00Z"></time></a></div>"""
    page = soup(post("SANC, SQD 거래 오픈 오후 5시 예정") + post("SANC 거래 오픈 오후 7시, SQD 거래 오픈 오후 8시 예정")
                + post("SQD 거래 오픈 시점 연기") + post("SQD 거래 오픈 오후 11시 예정", url + "1"))
    assert bithumb_channel_trade_times(page, url, "SQD") == {
        "current": [], "previous": ["2026-11-24T08:00:00Z", "2026-11-24T11:00:00Z"]}
    assert bithumb_channel_trade_times(page, url, "SANC") == {
        "current": ["2026-11-24T10:00:00Z"], "previous": ["2026-11-24T08:00:00Z"]}


def test_bithumb_notice_preview_checks_scope_url_and_end_of_field():
    url = "https://feed.bithumb.com/notice/1655795"
    def preview(desc, ticker, href=url):
        html = f"""<a class="tgme_widget_message_link_preview" href="{href}">
            <div class="link_preview_title">오로치네트워크(ON), 생텀(SANC) 원화 마켓 추가</div>
            <div class="link_preview_description">{desc}</div></a>"""
        return bithumb_preview_trade_times(soup(html), url, ticker, "2026-11-24T03:45:35Z")
    desc = "[ 오로치네트워크(ON) 거래지원 ] 입출금 개시 시점 : 오전 11시 거래 개시 시점 : 2026.11.24(화) 오후 3:00 예정 기준가 : 152원…"
    assert preview(desc, "ON") == {"current": ["2026-11-24T06:00:00Z"], "previous": []}
    assert preview(desc, "SANC") is None
    assert preview(desc, "ON", url + "1") is None
    assert preview(desc.split(" 예정")[0] + "…", "ON") is None


def test_bithumb_afternoon_update_with_omitted_meridiem():
    url = "https://feed.bithumb.com/notice/1655256"
    page = soup(f"""<div class="tgme_widget_message"><div class="tgme_widget_message_text">
        아큐라스트(ACU) 원화 마켓 추가 (거래 오픈 2시 30분 예정)<br><a href="{url}">{url}</a></div>
        <a class="tgme_widget_message_date"><time datetime="2026-10-15T04:58:52Z"></time></a></div>
        <a class="tgme_widget_message_link_preview" href="{url}">
        <div class="link_preview_title">아큐라스트(ACU) 원화 마켓 추가</div>
        <div class="link_preview_description">[ 아큐라스트(ACU) 거래지원 ] 거래 개시 시점 :
        2026.10.15(목) 오후 2:00 예정 → 2:30 예정 기준가 : 127 원</div></a>""")
    current = ["2026-10-15T05:30:00Z"]
    assert bithumb_channel_trade_times(page, url, "ACU") == {"current": current, "previous": []}
    assert bithumb_preview_trade_times(page, url, "ACU", "2026-10-15T02:49:17Z") == {
        "current": current, "previous": ["2026-10-15T05:00:00Z"]}
