import time

import pytest

from news_panel.sources import odaily, tree
from news_panel.sources.base import FeedError, HTTP


class StubHTTP:
    def __init__(self, *responses):
        self.responses = iter(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        payload = next(self.responses)

        class Response:
            def json(self):
                return payload

        return Response()


def tree_row(post_id, when, **extra):
    return {"_id": post_id, "time": when, "title": f"Post {post_id}", "url": "", **extra}


def odaily_row(post_id, when):
    return {
        "id": post_id, "publishTimestamp": when, "title": "Title", "content": "<p>Body</p>",
        "sourceUrl": "", "isImportant": False,
    }


def odaily_page(number, rows, more):
    return {"code": 200, "success": True, "data": {"pageNum": number, "list": rows, "hasMore": more}}


def test_tree_recent_preserves_raw_metadata_and_run_cutoff():
    row = tree_row("2", 100, source="Blogs", sourceName="Publisher", en="English text", importance=6.1,
                   suggestions=[{"coin": "ETH"}], symbols=["ETH_USDT"], url="https://example.org/news")
    http = StubHTTP([tree_row("3", 110), tree_row("1", 90), row])
    streams = dict(tree.streams(["crypto"], 100, http))
    posts = next(streams["Recent"])
    assert [post.native_id for post in posts] == ["2", "1"]
    assert posts[0].raw == row
    assert (posts[0].text, posts[0].publisher, posts[0].important, posts[0].tickers) == (
        "English text", "Publisher", True, ("ETH",),
    )
    assert posts[0].link == "https://tree.news/news/story-2"
    assert posts[0].source_link == row["url"]
    assert posts[1].important is None


def test_tree_history_preserves_same_millisecond_posts(monkeypatch):
    monkeypatch.setattr(tree, "PAGE_SIZE", 2)
    http = StubHTTP(
        [tree_row("a", 100), tree_row("b", 90)],
        [tree_row("b", 90), tree_row("c", 90)],
        [tree_row("b", 90), tree_row("c", 90), tree_row("d", 80)],
    )
    pages = list(dict(tree.streams(["crypto"], 110, http))["History"])
    assert {post.native_id for page in pages for post in page} == set("abcd")
    assert [kwargs["params"]["before"] for _, kwargs in http.calls] == [111, 91, 91]
    assert [kwargs["params"]["limit"] for _, kwargs in http.calls] == [2, 2, 4]


def test_tree_preserves_message_and_attributed_quote_reply_and_repost():
    post = tree._post(tree_row(
        "quote", 100, source="Twitter", title="Account (@account): Latest update", body="Read the report.",
        info={
            "quotedUser": {"name": "Another account", "screen_name": "other", "text": "The original report."},
            "replyUser": {"screen_name": "prior", "text": "Earlier discussion."},
            "retweetedUser": {"name": "Editor", "text": "A repost."},
        },
    ))
    assert post.publisher == "Account (@account)"
    assert post.text.startswith("Account (@account): Latest update\n\nRead the report.")
    assert "Quoted · Another account (@other)\nThe original report." in post.text
    assert "In reply to · @prior\nEarlier discussion." in post.text
    assert "Reposted · Editor\nA repost." in post.text


def test_tree_keeps_legacy_embedded_quote_once_and_uses_discord_server():
    title = "Account (@account): Comment\nQuote [@other](https://example.org/post)\n> First line\n> \n> Last line"
    row = tree_row("legacy", 100, source="Twitter", title=title, url="https://discord.com/channels/1/2/3", info={
        "discordServer": "Official developers", "quotedUser": {"text": "First line\n\nLast line"},
    })
    post = tree._post(row)
    assert post.text == title
    assert post.publisher == "Official developers"
    assert post.raw is row
    assert tree._post(dict(row, sourceName="Publisher")).publisher == "Publisher"
    assert tree._post(dict(row, url="https://x.com/account/status/12")).publisher == "Account (@account)"


def test_odaily_archive_normalization_and_pagination():
    row = odaily_row(2, 100)
    row.update(content="<p>First <b>sentence</b>.</p><p>Second paragraph.</p>", isImportant=True,
               sourceUrl="https://example.org/post", link="https://www.odaily.news/zh-CN/newsflash/2")
    http = StubHTTP(odaily_page(1, [odaily_row(3, 110), row], True),
                    odaily_page(2, [row, odaily_row(1, 90)], False))
    pages = list(dict(odaily.streams(["all"], 100, http))["All"])
    assert [[post.native_id for post in page] for page in pages] == [["2"], ["1"]]
    post = pages[0][0]
    assert post.raw == row
    assert post.important is True and pages[1][0].important is False
    assert post.text == "Title\n\nFirst sentence.\nSecond paragraph."
    assert post.link == "https://www.odaily.news/en/newsflash/2"
    assert post.source_link == row["sourceUrl"]
    assert [kwargs["params"]["page"] for _, kwargs in http.calls] == [1, 2]


def test_odaily_refuses_a_repeated_page_or_missing_message_fields():
    row = odaily_row(1, 90)
    http = StubHTTP(odaily_page(1, [row], True), odaily_page(2, [row], True))
    with pytest.raises(FeedError, match="repeated"):
        list(dict(odaily.streams(["all"], 100, http))["All"])
    row.pop("content")
    http = StubHTTP(odaily_page(1, [row], False))
    with pytest.raises(FeedError, match="content"):
        list(dict(odaily.streams(["all"], 100, http))["All"])


@pytest.mark.live
def test_live_tree_recent_and_older_history_pages():
    cutoff = int(time.time() * 1000)
    with HTTP() as http:
        streams = dict(tree.streams(["crypto"], cutoff, http))
        recent = next(streams["Recent"])
        first, second = next(streams["History"]), next(streams["History"])
    assert recent and first and second
    assert max(post.timestamp for post in second) <= min(post.timestamp for post in first)
    assert min(post.timestamp for post in second) < min(post.timestamp for post in first)
    post = recent[0]
    assert post.timestamp <= cutoff and post.native_id == str(post.raw["_id"])
    assert post.source_link == (post.raw["url"] or "")
    assert post.text and post.link.startswith("https://tree.news/news/story-")


@pytest.mark.live
@pytest.mark.parametrize("group,label", [("all", "All"), ("2", "On-chain Data"), ("3", "Funding News")])
def test_live_odaily_english_archive_and_publisher_category(group, label):
    cutoff = int(time.time() * 1000)
    with HTTP() as http:
        pages = dict(odaily.streams([group], cutoff, http))[label]
        first, second = next(pages), next(pages)
    assert first and second
    assert second[0].timestamp <= first[-1].timestamp
    assert not {p.native_id for p in first}.intersection(p.native_id for p in second)
    for post in [first[0], second[-1]]:
        assert post.native_id == str(post.raw["id"])
        assert post.important == post.raw["isImportant"]
        assert post.timestamp == post.raw["publishTimestamp"] <= cutoff
        assert post.text and post.link == "https://www.odaily.news/en/newsflash/" + post.native_id
