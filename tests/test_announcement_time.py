import pytest
from bs4 import BeautifulSoup

from news_panel.announcement_time import bithumb_feed_published_at, bithumb_published_at, upbit_published_at


UPBIT = {
    "id": 6870,
    "uuid": "f47692a0-e124-4271-b328-c5a89ea213a8",
    "first_listed_at": "2026-12-07T16:30:02+09:00",
    "listed_at": "2026-12-07T18:25:01+09:00",
    "need_update_badge": False,
}
PATH = "/notice/1656260"
URL = "https://feed.bithumb.com" + PATH
NOTICE = {"pc_url": URL, "published_at": "2026-12-17 12:15:52", "modified_at": "2026-12-17 16:57:25"}


@pytest.mark.parametrize("identifier", ["6870", UPBIT["uuid"]])
def test_upbit_uses_original_time_even_after_notice_is_republished(identifier):
    assert upbit_published_at(UPBIT, identifier) == "2026-12-07T07:30:02Z"


def test_upbit_does_not_use_an_unrelated_notice_or_an_update():
    assert upbit_published_at(UPBIT, "6871") is None
    assert upbit_published_at(UPBIT, UPBIT["uuid"][:-1] + "9") is None
    assert upbit_published_at({"listed_at": UPBIT["listed_at"]}, "6870") is None


@pytest.mark.parametrize("stamp", [None, 0, "2026-12-07", "2026-12-07T16:30:02", "2026-11-31T12:00:00Z"])
def test_upbit_rejects_malformed_or_ambiguous_time(stamp):
    assert upbit_published_at({**UPBIT, "first_listed_at": stamp}, "6870") is None


def test_bithumb_feed_matches_only_the_original_publication_for_the_exact_url():
    others = [None, {"pc_url": URL + "1", "published_at": "2026-12-17 10:00:01"},
              {"pc_url": "https://example.com" + PATH, "published_at": "2026-12-17 10:00:00"}]
    assert bithumb_feed_published_at(others, PATH) is None
    assert bithumb_feed_published_at([*others, NOTICE], PATH) == "2026-12-17T03:15:52Z"
    assert bithumb_feed_published_at([NOTICE, {**NOTICE, "published_at": "2026-12-17 10:00:00"}], PATH) is None
    assert bithumb_feed_published_at([{**NOTICE, "published_at": None}], PATH) is None


def test_bithumb_html_reads_the_kst_line_after_the_title_not_the_revision_or_opening():
    soup = BeautifulSoup(f"""
        <link rel="canonical" href="{URL}">
        <main><h1>공지사항</h1><h2><span>젠레이어(GEN) 원화 마켓 추가</span></h2>
        <div><span>2026-12-17 12:15:52</span>
        <span>업데이트 : 2026-12-17 16:57:25</span></div>
        <p>거래 개시 시점 : 2026-12-17 17:00:00</p></main>
    """, "lxml")
    assert bithumb_published_at(soup, PATH) == "2026-12-17T03:15:52Z"
    assert bithumb_published_at(soup, "/notice/1656261") is None
    assert bithumb_published_at(soup, "/notice") is None


def test_bithumb_preserves_explicit_zone_and_fractional_seconds_in_metadata():
    soup = BeautifulSoup('<meta property="article:published_time" content="2026-12-17T01:00:00.123456+03:00">', "lxml")
    assert bithumb_published_at(soup, PATH) == "2026-12-16T22:00:00.123456Z"


@pytest.mark.parametrize("content", [
    '<meta property="article:modified_time" content="2026-12-17T01:00:00Z">',
    '<h2>GEN</h2><span>업데이트 : 2026-12-17 16:57:25</span>',
    '<h2>GEN</h2><time itemprop="dateModified">2026-12-17 16:57:25</time>',
    '<h2>GEN</h2><p>거래 개시 시점</p><p>2026-12-17 17:00:00</p>',
    '<h2>GEN</h2><p>2026-12-17</p>',
])
def test_bithumb_does_not_use_revision_schedule_or_date_only(content):
    assert bithumb_published_at(BeautifulSoup(content, "lxml"), PATH) is None
