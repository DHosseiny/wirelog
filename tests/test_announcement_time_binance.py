import json

import pytest
from bs4 import BeautifulSoup

from news_panel.announcement_time_binance import binance_announcement_time


CODE = "a9b5f94d2f3b4c8c9acf1ce01aae75de"
URL = f"https://www.binance.com/en/support/announcement/detail/{CODE}"
PUBLISHED_MS = 1796698811092
PUBLISHED = "2026-12-08T03:00:11.092Z"


def parse(html):
    return binance_announcement_time(URL, soup=BeautifulSoup(html, "lxml"))


@pytest.mark.parametrize("key", ["publishDate", "releaseDate"])
def test_original_cms_time_preserves_milliseconds(key):
    notice = {"code": CODE, key: PUBLISHED_MS, "updateDate": 1796704680000,
              "title": "Binance Will Delist GLMR, GNS, HEI, MOVR on 2026-12-22",
              "body": "Trading will cease on 2026-12-22 03:00 (UTC)."}
    for url in (URL, URL.replace("/detail/", "/") + "?source=tg"):
        assert binance_announcement_time(url, notice=notice) == PUBLISHED


@pytest.mark.parametrize("url", [
    "https://www.binance.com/en/support/announcement/list/48",
    URL.replace("binance.com", "binance.com.invalid"),
    URL.replace("https:", "http:"),
    URL.replace("announcement", "faq"),
    URL.replace(CODE, "9" * 32),
])
def test_requires_matching_binance_article(url):
    assert binance_announcement_time(url, notice={"articleCode": CODE, "publishDate": PUBLISHED_MS}) is None


@pytest.mark.parametrize("value", [None, False, [], -1, 123, "invalid", "2026-12-08T03:00:11"])
def test_invalid_cms_time_never_uses_updated_time(value):
    notice = {"publishDate": value, "updateTime": PUBLISHED_MS, "body": "Opens 2026-12-22 03:00 (UTC)"}
    assert binance_announcement_time(URL, notice=notice) is None


def test_no_guess_from_updated_time_or_schedule():
    assert parse('<meta property="article:modified_time" content="2026-12-08T04:38:00Z">'
                 '<h1>Delisting</h1><p>Updated on 2026-12-08 04:38</p>'
                 '<p>Trading stops at <time datetime="2026-12-22T03:00:00Z">03:00</time></p>') is None


def test_page_state_requires_the_same_article_code():
    state = {"data": {"article": {"code": CODE, "publishDate": str(PUBLISHED_MS)},
                      "other": [{"code": "b" * 32, "publishDate": PUBLISHED_MS + 60000}]}}
    html = f'<script id="__APP_DATA" type="application/json">{json.dumps(state)}</script>'
    assert parse(html) == PUBLISHED
    assert parse(html.replace(CODE, "c" * 32)) is None


def test_structured_data_requires_exact_article_and_uses_publication_only():
    article = {"@type": "NewsArticle", "url": URL, "datePublished": PUBLISHED,
               "dateModified": "2026-12-08T04:38:00Z"}
    html = f'<script type="application/ld+json">{json.dumps({"@graph": [article]})}</script>'
    assert parse(html) == PUBLISHED
    assert parse(html.replace(CODE, "b" * 32)) is None


def test_original_article_metadata_after_malformed_page_state():
    html = f"""<link rel="canonical" href="{URL}">
    <script id="__APP_DATA">invalid</script>
    <meta property="article:modified_time" content="2026-12-08T04:38:00Z">
    <meta property="article:published_time" content="2026-12-08T06:30:11.092+03:30">"""
    assert parse(html) == PUBLISHED
    assert parse(html.replace(CODE, "b" * 32)) is None
