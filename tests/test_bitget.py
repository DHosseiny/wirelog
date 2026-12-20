import time

import pytest

from news_panel.sources import bitget
from news_panel.sources.base import FeedError, HTTP


TIMESTAMP = 1_790_000_000_000


def record(number, timestamp=TIMESTAMP):
    return {
        "contentId": str(number), "showTime": str(timestamp), "createTime": str(timestamp),
        "languageId": "0", "title": f"Headline {number}", "contentText": "Full message.",
        "sourceName": "Original wire", "originUrl": "https://example.org/source",
        "relatedCoinList": [{"name": "BTC"}],
    }


class Reply:
    def __init__(self, data):
        self.data = data

    def json(self):
        return {"code": "200", "data": self.data}


class Stub:
    def __init__(self, *responses):
        self.responses = iter(responses)
        self.calls = []

    def post(self, url, json):
        self.calls.append((url, json))
        return Reply(next(self.responses))


@pytest.mark.parametrize("value", [str(TIMESTAMP - 25_000), TIMESTAMP - 25_000])
def test_source_timestamp_uses_publisher_milliseconds_without_an_extra_request(value):
    item = dict(record(1), originPublishTime=value)
    post = bitget._post(None, item)
    assert post.source_timestamp == TIMESTAMP - 25_000
    assert post.raw == item and len(post.cells()) == 9


@pytest.mark.parametrize("value", [None, "0", "0000000000000", "bad", TIMESTAMP // 1000])
def test_invalid_source_timestamp_does_not_prevent_collection(value):
    assert bitget._post(None, dict(record(1), originPublishTime=value)).source_timestamp is None


def test_source_timestamp_requires_a_matching_source_link():
    item = dict(record(1), originPublishTime=str(TIMESTAMP - 10_000))
    assert bitget._post(None, dict(item, originUrl="")).source_timestamp is None
    del item["contentText"]
    detail = record(1)
    assert bitget._post(Stub(detail), item).source_timestamp == TIMESTAMP - 10_000
    detail["originUrl"] = "https://example.org/different"
    assert bitget._post(Stub(detail), item).source_timestamp is None
    detail["originPublishTime"] = str(TIMESTAMP - 30_000)
    assert bitget._post(Stub(detail), item).source_timestamp == TIMESTAMP - 30_000


def test_missing_detail_publisher_keeps_list_credit():
    item = dict(record(12560606261939), sourceName="Odaily星球日报")
    detail = dict(item, sourceName="")
    del item["contentText"]
    assert bitget._post(Stub(detail), item).publisher == "Odaily星球日报"


def test_native_labels_and_tied_flash_pages():
    first, second = record(8), record(7, TIMESTAMP - 1)
    first["relatedCoins"] = "BTC, LLY"
    second["relatedCoinList"] = [{"symbol": "XRP"}]
    tied, last = record(6, TIMESTAMP - 1), record(5, TIMESTAMP - 2)
    http = Stub({"items": [first, second], "hasNextPage": True},
                {"items": [second, tied, last], "hasNextPage": False})
    feeds = dict(bitget.streams(["crypto", "stocks"], TIMESTAMP, http))
    assert set(feeds) == {"crypto newsflashes", "crypto important", "stocks newsflashes", "stocks important"}
    posts = [p for page in feeds["crypto newsflashes"] for p in page]
    assert [p.native_id for p in posts] == ["8", "7", "6", "5"]
    assert posts[0].raw == first and posts[0].tickers == ("BTC", "LLY")
    assert posts[1].tickers == ("XRP",)
    assert posts[0].important is None
    assert posts[0].publisher == "Original wire"
    assert posts[0].source_link == "https://example.org/source"
    assert http.calls[1][1]["minimumShowTime"] == TIMESTAMP
    assert http.calls[1][1]["labelType"] == 1


def test_publisher_flash_importance_and_distinct_article_abstract():
    marked, ordinary, unknown = record(3), record(2), record(1)
    marked.update(sectionId=12508313407365, abstractContent="Publisher summary.")
    ordinary.update(sectionId="12508313405882", abstractContent="Full message.")
    http = Stub({"items": [marked, ordinary, unknown], "hasNextPage": False})
    posts = next(dict(bitget.streams(["crypto"], TIMESTAMP, http))["crypto newsflashes"])
    assert [p.important for p in posts] == [True, False, None]
    assert posts[0].text == "Headline 3\n\nPublisher summary.\n\nFull message."
    assert posts[1].text == "Headline 2\n\nFull message."
    assert bitget._post(None, {**ordinary, "pageType": 5}).important is False
    assert bitget._post(None, {**ordinary, "pageType": 6}).important is None
    assert bitget._post(None, {**ordinary, "pageType": 5}, important=True).important is True


def test_global_pins_do_not_establish_filtered_membership_and_detail_is_preserved():
    native = record(27)
    item = {k: v for k, v in native.items() if k != "contentText"}
    http = Stub({"newsList": [item], "topNews": [record(99)], "page": 1, "hasNextPage": False}, native)
    pages = dict(bitget.streams(["crypto"], TIMESTAMP, http))["crypto important"]
    posts = [post for page in pages for post in page]
    assert [p.native_id for p in posts] == ["27"]
    assert posts[0].raw == {"list": item, "detail": native}
    assert posts[0].important is True and "Full message." in posts[0].text


def test_all_uses_unfiltered_branches_and_keeps_native_pins():
    data = {"newsList": [record(1)], "topNews": [record(2, TIMESTAMP + 1)],
            "page": 1, "hasNextPage": False}
    http = Stub(data)
    feeds = dict(bitget.streams(["all"], TIMESTAMP + 1, http))
    assert set(feeds) == {"all newsflashes", "all important", "all articles", "article index"}
    assert [p.native_id for page in feeds["all important"] for p in page] == ["2", "1"]
    assert "labelType" not in http.calls[0][1]["params"]


def test_overlapping_index_publication_ranges(monkeypatch):
    older = record(1, TIMESTAMP - 3)
    older["createTime"] = str(TIMESTAMP)
    pages = [
        {"items": [record(4, TIMESTAMP + 1), older], "page": 1, "hasNextPage": True},
        {"items": [record(3, TIMESTAMP - 1), record(2, TIMESTAMP - 2)], "page": 2, "hasNextPage": False},
    ]
    monkeypatch.setattr(bitget, "_index_page", lambda http, number: pages[number - 1])
    index = dict(bitget.streams(["all"], TIMESTAMP + 1, Stub()))["article index"]
    assert [p.native_id for page in index for p in page] == ["4", "3", "2", "1"]


def test_source_failure_is_visible():
    http = Stub({"items": [], "hasNextPage": True})
    pages = dict(bitget.streams(["macro"], TIMESTAMP, http))["macro newsflashes"]
    with pytest.raises(FeedError, match="empty nonterminal"):
        next(pages)


@pytest.mark.live
def test_live_bitget_crypto_flash_pagination_and_editorial_detail():
    with HTTP() as http:
        feeds = dict(bitget.streams(["crypto"], time.time_ns() // 1_000_000, http))
        first = next(feeds["crypto newsflashes"])
        second = next(feeds["crypto newsflashes"])
        assert first[-1].timestamp >= second[0].timestamp
        assert {p.native_id for p in first}.isdisjoint(p.native_id for p in second)
        page = next(feeds["crypto important"])
        assert page[0].important and page[0].text and page[0].link.startswith(bitget.SITE)


@pytest.mark.live
def test_live_bitget_all_articles_and_index():
    with HTTP() as http:
        feeds = dict(bitget.streams(["all"], time.time_ns() // 1_000_000, http))
        for name in ("all newsflashes", "all articles", "article index"):
            post = next(feeds[name])[0]
            assert post.text and post.native_id and post.timestamp and post.link.startswith(bitget.SITE)
