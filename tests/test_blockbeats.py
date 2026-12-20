import json
from datetime import datetime, timezone
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from bs4 import BeautifulSoup

from news_panel.sources import blockbeats
from news_panel.sources.base import FeedError, HTTP


NAMES = ["All", "AI", "Crypto", "Pro Flash", "Prediction Market", "Stocks",
         "On-chain Detective", "Financing"]


def record(article_id, **fields):
    return {
        "article_id": article_id, "id": article_id + 400, "add_time": article_id + 1700000000,
        "lang": "en", "title": f"Headline {article_id}", "content": "<p>Public text.</p>",
        "ios": 0, "is_hot": 1, "url": "", "crypto_token": "", **fields,
    }


def archive(page, records, which=2, names=NAMES, rendered=None):
    days = [{"children": records}] if records else []
    archive = {
        "page": page, "loadedPage": page, "menuList": [{"name": name} for name in names],
        "current": which, "days": days, "isShow": 1 if records else -1,
    }
    data = json.dumps(archive, ensure_ascii=False).replace('"lang": "en"', '"lang":a')
    # The upstream response escapes slashes and uses a self-invoking function to
    # serialize repeated literals; the application must never execute that function.
    state = f'window.__NUXT__=(function(a){{return {{data:[{data}],error:null}}}}("en"));'
    if rendered is None:
        rendered = [r["article_id"] for r in records]
    cards = "".join(
        f'<h2 class="news-flash-title-row"><a class="news-flash-title" href="/flash/{i}">Post</a>'
        '<a href="/pro#pricing">Unlock</a></h2>' for i in rendered
    )
    return SimpleNamespace(content=f'<meta charset="utf-8">{cards}<script>{state}</script>'.encode())


class ArchiveHTTP:
    def __init__(self, responses):
        self.responses = responses
        self.calls = []

    def get(self, url):
        query = parse_qs(urlsplit(url).query)
        key = int(query["type"][0]), int(query["page"][0])
        self.calls.append(key)
        return self.responses[key]


def detail_http(raw):
    state = ('window.__NUXT__=(function(a,b){b[0]=a;return {data:[{id:"9",info:' + json.dumps(raw)
             + ',languages:b}],error:null}}("en",Array(1)));')

    def get(url, **kwargs):
        assert url == "https://en.theblockbeats.news/flash/9"
        assert kwargs == {"allow_redirects": False, "timeout": (4, 9)}
        return SimpleNamespace(status_code=200, content=f"<script>{state}</script>".encode())

    return SimpleNamespace(get=get)


def test_fetch_post_reads_exact_english_flash_and_preserves_native_fields():
    raw = record(9, ios=1, url="/inclusionid/?target=https%3A%2F%2Fexample.org%2Fnews")
    post = blockbeats.fetch_post("9", detail_http(raw))
    assert post.native_id == "9" and post.link == "https://en.theblockbeats.news/flash/9"
    assert post.text == "Headline 9\n\nPublic text."
    assert post.timestamp == raw["add_time"] * 1000 and post.important is True
    assert post.source_link == "https://example.org/news" and post.raw == raw


@pytest.mark.parametrize("raw", [
    record(8), record(9, add_time="invalid"), record(9, add_time=0),
    record(9, add_time=1700000000000), record(9, lang="cn"),
])
def test_fetch_post_rejects_mismatched_or_invalid_detail(raw):
    with pytest.raises(FeedError):
        blockbeats.fetch_post("9", detail_http(raw))


def test_fetch_post_rejects_non_numeric_id_before_request():
    with pytest.raises(FeedError):
        blockbeats.fetch_post("9?other=10", None)


def test_native_fields_cutoff_overlap_and_exhaustion():
    source_url = "https://x.com/publisher/status/123"
    original = record(9, ios=1, title="Token update", content='<p>One <b>two</b>.</p><p>Three.</p>'
                      '<a href="/en/inclusionid/?target=example">[Source]</a>',
                      url=source_url, crypto_token="eth,BTC,eth", is_original=1)
    http = ArchiveHTTP({
        (2, 1): archive(1, [record(10), original]),
        (2, 2): archive(2, [record(11), record(10), original, record(8)]),
        (2, 3): archive(3, []),
    })
    [(name, pages)] = blockbeats.streams(["crypto", "crypto"], original["add_time"] * 1000, http)
    first, second = list(pages)
    assert name == "crypto" and [p.native_id for p in first + second] == ["9", "8"]
    post = first[0]
    assert post.timestamp == original["add_time"] * 1000 and post.channel == "blockbeats"
    assert post.text == "Token update\n\nOne two.\nThree."
    assert post.link == "https://en.theblockbeats.news/flash/9" and post.source_link == source_url
    assert post.important is True and second[0].important is False
    assert post.tickers == ("ETH", "BTC") and post.publisher == "BlockBeats" and post.raw == original


def test_publisher_menu_reorder_and_public_preview():
    order = NAMES.copy()
    order[2], order[3] = order[3], order[2]
    preview = record(4, is_premium=1, is_vip=0, content="<p>Visible excerpt!</p>")
    http = ArchiveHTTP({
        (3, 1): archive(1, [record(5)], which=3, names=order),
        (2, 1): archive(1, [preview], which=2, names=order),
    })
    [(_, pages)] = blockbeats.streams(["pro"], 2_000_000_000_000, http)
    [post] = next(pages)
    assert post.text.endswith("Visible excerpt!") and post.raw["is_premium"] == 1
    assert http.calls == [(3, 1), (2, 1)]


@pytest.mark.parametrize("response", [
    archive(1, [record(1)], rendered=[2]),
    archive(2, [record(1)]),
    archive(1, [record(1), record(2)]),
    archive(1, [record(1, add_time="invalid")]),
    SimpleNamespace(content=b"<html>Temporary source problem</html>"),
])
def test_corrupt_page_reports_failure(response):
    [(_, pages)] = blockbeats.streams(["crypto"], 2_000_000_000_000, ArchiveHTTP({(2, 1): response}))
    with pytest.raises(FeedError):
        next(pages)


def test_moved_pagination_fails_instead_of_skipping_a_record():
    http = ArchiveHTTP({(2, 1): archive(1, [record(9), record(8)]), (2, 2): archive(2, [record(6)])})
    [(_, pages)] = blockbeats.streams(["crypto"], 2_000_000_000_000, http)
    assert len(next(pages)) == 2
    http.responses[2, 1] = archive(1, [record(8), record(7)])
    with pytest.raises(FeedError, match="boundary moved"):
        next(pages)


def test_new_eligible_post_before_repeated_boundary_restarts_stream():
    http = ArchiveHTTP({
        (2, 1): archive(1, [record(11), record(10), record(8)]),
        (2, 2): archive(2, [record(9), record(8), record(7)]),
    })
    [(_, pages)] = blockbeats.streams(["crypto"], 2_000_000_000_000, http)
    assert [post.native_id for post in next(pages)] == ["11", "10", "8"]
    with pytest.raises(FeedError, match="unseen post 9"):
        next(pages)


@pytest.mark.live
def test_live_english_crypto_archive_and_article_timestamp():
    cutoff = int(datetime.now(timezone.utc).timestamp() * 1000)
    with HTTP() as http:
        [(_, pages)] = blockbeats.streams(["crypto"], cutoff, http)
        first, second = next(pages), next(pages)
        assert first[-1].timestamp >= second[0].timestamp
        assert {p.native_id for p in first}.isdisjoint(p.native_id for p in second)
        story = first[0]
        assert story.raw["lang"] == "en" and story.text and story.timestamp <= cutoff
        article = BeautifulSoup(http.get(story.link).content, "lxml")
        metadata = next(json.loads(node.string) for node in article.select('script[type="application/ld+json"]')
                        if node.string and '"NewsArticle"' in node.string)
        published = datetime.fromisoformat(metadata["datePublished"].replace("Z", "+00:00"))
        assert int(published.timestamp() * 1000) == story.timestamp


@pytest.mark.live
@pytest.mark.parametrize("tab", ["main", "ai", "pro", "prediction", "stocks", "onchain", "financing"])
def test_live_publisher_tabs(tab):
    with HTTP() as http:
        [(_, pages)] = blockbeats.streams([tab], int(datetime.now(timezone.utc).timestamp() * 1000), http)
        posts = next(pages)
        assert posts and all(post.link and post.raw["lang"] == "en" for post in posts)
