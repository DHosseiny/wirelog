from unittest.mock import Mock, call

import pytest

from news_panel.sources import bitget, tree
from news_panel.sources.base import FeedError


OPTIONS = {"allow_redirects": False, "timeout": (4, 9)}
TIME = 1_797_758_450_815
TREE = {"_id": "123Ab", "time": TIME, "title": "Original", "body": "Details", "url": "https://example.org/"}
BITGET = {"contentId": "123", "languageId": 0, "title": "Original", "contentText": "Details",
          "showTime": str(TIME), "originUrl": "https://example.org/", "originPublishTime": str(TIME - 3000)}


def article(stamp="2026-12-20T09:20:50.815Z"):
    html = f'<meta property="article:published_time" content="{stamp}">'
    return Mock(status_code=200, content=html.encode())


def test_tree_verifies_native_record_even_with_timestamp_ties():
    http = Mock()
    history = Mock(status_code=200)
    history.json.return_value = [dict(TREE, _id="unrelated"), TREE]
    http.get.side_effect = [Mock(status_code=301, headers={"Location": "/news/slug-123"}), article(), history]
    post = tree.fetch_post("123Ab", http)
    assert post == tree._post(TREE)
    assert http.get.call_args_list == [
        call("https://tree.news/news/story-123Ab", **OPTIONS),
        call("https://tree.news/news/slug-123", **OPTIONS),
        call(tree.HISTORY, params={"before": TIME + 1, "limit": 20, "sort": "-time"}, **OPTIONS),
    ]


@pytest.mark.parametrize("record", [dict(TREE, _id="123ab"), dict(TREE, time=TIME - 1)])
def test_tree_requires_matching_story_and_time(record):
    http = Mock()
    history = Mock(status_code=200)
    history.json.return_value = [record]
    http.get.side_effect = [article(), history]
    with pytest.raises(FeedError):
        tree.fetch_post("123Ab", http)


@pytest.mark.parametrize("response", [
    Mock(status_code=301, headers={"Location": "//example.org/news/slug"}),
    Mock(status_code=301, headers={"Location": "/news/../other"}),
    Mock(status_code=404), article("invalid"), article("2026-12-20T09:20:50"),
])
def test_tree_rejects_bad_redirects_and_missing_publication_times(response):
    http = Mock()
    http.get.return_value = response
    with pytest.raises(FeedError):
        tree.fetch_post("123Ab", http)
    assert http.get.call_count == 1


def test_bitget_uses_linked_posts_own_time_and_metadata():
    http = Mock()
    http.post.return_value.json.return_value = {"code": 200, "data": BITGET}
    post = bitget.fetch_post("123", http)
    assert post.timestamp == TIME and post.source_timestamp == TIME - 3000
    assert post.link == "https://www.bitget.com/news/detail/123"
    assert post.text == "Original\n\nDetails" and post.source_link == BITGET["originUrl"]
    http.post.assert_called_once_with(f"{bitget.API}/news/detail", json={"languageId": 0, "contentId": "123"},
                                      **OPTIONS)


@pytest.mark.parametrize("changes", [
    {"contentId": "1234"}, {"showTime": "0000000000000"}, {"showTime": TIME // 1000}, {"languageId": 3},
])
def test_bitget_rejects_wrong_or_invalid_original(changes):
    http = Mock()
    http.post.return_value.json.return_value = {"code": 200, "data": dict(BITGET, **changes)}
    with pytest.raises(FeedError):
        bitget.fetch_post("123", http)
    assert http.post.call_count == 1


@pytest.mark.parametrize("module", [tree, bitget])
def test_invalid_original_id_never_reaches_a_publisher(module):
    http = Mock()
    with pytest.raises(FeedError):
        module.fetch_post("../other", http)
    assert not http.mock_calls
