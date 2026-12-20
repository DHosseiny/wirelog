import json
from types import SimpleNamespace

import pytest
import requests

from news_panel.originals import NOT_FOUND, OUTSIDE_RANGE, UNAVAILABLE
from news_panel.sources.base import Post
from news_panel.sources.post_links import post_key
from news_panel.store import Store
from news_panel.worker import Worker


@pytest.mark.parametrize("link, expected", [
    ("https://tree.news/news/story-Ab%2Fc", ("tree", "Ab/c")),
    ("https://en.theblockbeats.news/flash/381746", ("blockbeats", "381746")),
    ("https://www.theblockbeats.info/flash/381746/", ("blockbeats", "381746")),
    ("http://ODAILY.news/zh-CN/newsflash/544376/?ref=share#top", ("odaily", "544376")),
    ("https://www.odaily.news/en/newsflash/544376", ("odaily", "544376")),
    ("https://www.bitget.com/news/detail/123", ("bitget", "123")),
    ("https://bitget.com/zh-CN/news/vip/123", ("bitget", "123")),
])
def test_publisher_post_links(link, expected):
    assert post_key(link) == expected


@pytest.mark.parametrize("link", [
    "", None, "https://[bad", "https://tree.news/preview_article?id=123",
    "https://www.bitget.com/zh-CN/finance/wealth-management",
    "https://www.odaily.news.evil.org/en/newsflash/1", "https://tree.news@evil.org/news/story-1",
    "https://example.org/?url=https://www.odaily.news/en/newsflash/1",
])
def test_other_links_are_not_publisher_posts(link):
    assert post_key(link) is None


def feed(*streams):
    def open_streams(filters, cutoff, http):
        for i, pages in enumerate(streams):
            yield str(i), iter(pages)
    return SimpleNamespace(streams=open_streams)


def run(tmp_path, adapters, target=None):
    store = Store(tmp_path)
    filters = {name: ["crypto"] for name in adapters}
    dates = {} if target else {"start_date": "2025-01-01", "end_date": "2025-01-01"}
    jid = store.create(target, filters, **dates)
    sheets = SimpleNamespace(status=lambda: {"connected": False})
    Worker(store, sheets, adapters).process(store.claim())
    return store, store.get(jid)


def test_count_replaces_reposts_before_saving_rows_and_raw_files(tmp_path):
    original = Post("odaily", "42", 80, "Original", "https://www.odaily.news/en/newsflash/42",
                    "https://odaily.news/zh-CN/newsflash/42")
    repost = Post("bitget", "1", 100, "Repost", "https://www.bitget.com/news/detail/1",
                  "https://www.odaily.news/zh-CN/newsflash/42?ref=share")
    another = Post("bitget", "2", 90, "Repost", "https://www.bitget.com/news/detail/2",
                   "https://www.odaily.news/en/newsflash/43", raw={"id": 2})
    older = Post("bitget", "3", 70, "Older", "https://www.bitget.com/news/detail/3", raw={"id": 3})
    adapters = {"bitget": feed([[repost, another], [older]], [[repost]]), "odaily": feed([[original]])}
    store, job = run(tmp_path, adapters, target=3)
    assert job["result_count"] == 3
    assert store.rows(job["id"], 0, 10) == [another.cells(), original.cells(), older.cells()]
    raw = store.raw_path(job["id"], "bitget").read_text().splitlines()
    assert list(map(json.loads, raw)) == [another.raw, older.raw]
    assert job["progress"]["sources"]["bitget"] == {"seen": 3, "selected": 2}


def test_range_keeps_missing_originals_and_shared_external_sources(tmp_path):
    def story(number, source):
        return Post("tree", str(number), 1_735_689_600_000 + number, "Story",
                    f"https://tree.news/news/story-{number}", source)

    stories = [story(6, "https://tree.news/news/story-1"), story(5, "https://tree.news/news/story-99"),
               story(4, "https://tree.news/preview_article?id=5"),
               story(3, "https://www.bitget.com/news/detail/123"), story(2, "https://example.org/news"),
               story(1, "https://example.org/news")]
    outside = Post("tree", "99", 1_700_000_000_000, "Old", stories[1].source_link)
    store, job = run(tmp_path, {"tree": feed([stories[:3], [*stories[3:], outside]])})
    assert job["progress"]["sources"]["tree"] == {"seen": 7, "selected": 5}
    assert store.rows(job["id"], 0, 10) == [post.cells() for post in stories[1:]]


@pytest.mark.parametrize("original_time", [80, 90])
def test_post_read_beyond_the_count_cannot_suppress_a_repost(tmp_path, original_time):
    original = Post("tree", "c", original_time, "Original", "https://tree.news/news/story-c")
    copy = Post("tree", "a", 100, "Copy", "https://tree.news/news/story-a", original.link)
    other = Post("tree", "b", 90, "Other", "https://tree.news/news/story-b")
    store, job = run(tmp_path, {"tree": feed([[copy, original, other]])}, target=2)
    assert store.rows(job["id"], 0, 10) == [copy.cells(), other.cells()]


def test_replacement_page_also_checks_links_to_already_selected_posts(tmp_path):
    original = Post("tree", "o", 100, "Original", "https://tree.news/news/story-o")
    copy = Post("tree", "a", 90, "Copy", "https://tree.news/news/story-a", original.link)
    another = Post("tree", "b", 80, "Copy", "https://tree.news/news/story-b", original.link)
    other = Post("tree", "c", 70, "Other", "https://tree.news/news/story-c")
    store, job = run(tmp_path, {"tree": feed([[original, copy], [another], [other]])}, target=2)
    assert store.rows(job["id"], 0, 10) == [original.cells(), other.cells()]


def test_repost_is_restored_if_its_direct_source_is_itself_removed(tmp_path):
    original = Post("tree", "c", 80, "Original", "https://tree.news/news/story-c")
    relay = Post("tree", "b", 90, "Relay", "https://tree.news/news/story-b", original.link)
    copy = Post("tree", "a", 100, "Copy", "https://tree.news/news/story-a", relay.link)
    store, job = run(tmp_path, {"tree": feed([[copy, relay], [original]])}, target=2)
    assert store.rows(job["id"], 0, 10) == [copy.cells(), original.cells()]


def test_late_source_link_invalidates_an_earlier_copy_and_its_count_boundary(tmp_path):
    first = Post("tree", "a", 100, "First", "https://tree.news/news/story-a")
    linked = Post("tree", "a", 100, "First", first.link, "https://tree.news/news/story-b", important=True)
    second = Post("tree", "b", 90, "Second", "https://tree.news/news/story-b")
    repost = Post("tree", "r", 85, "Repost", "https://tree.news/news/story-r", second.link)
    third = Post("tree", "c", 80, "Third", "https://tree.news/news/story-c")
    store, job = run(tmp_path, {"tree": feed([[first, second, repost], [third]], [[linked]])}, target=2)
    assert store.rows(job["id"], 0, 10) == [second.cells(), third.cells()]
    assert job["progress"]["sources"]["tree"] == {"seen": 4, "selected": 2}


def test_linked_original_replaces_full_post_reorders_and_moves_raw_record(tmp_path):
    copy = Post("bitget", "1", 100, "Copy", "https://www.bitget.com/news/detail/1",
                "https://www.odaily.news/zh-CN/newsflash/42?ref=share", raw={"id": 1})
    other = Post("bitget", "2", 90, "Other", "https://www.bitget.com/news/detail/2", raw={"id": 2})
    original = Post("odaily", "42", 80, "Original", "https://www.odaily.news/en/newsflash/42",
                    "https://example.org/report", True, "Source", ("BTC",), {"id": 42})
    odaily = feed([])
    calls = []

    def fetch(native_id, http):
        calls.append(native_id)
        return original

    odaily.fetch_post = fetch
    store, job = run(tmp_path, {"bitget": feed([[copy, other]]), "odaily": odaily}, target=2)
    assert calls == ["42"]
    assert store.rows(job["id"], 0, 10) == [other.cells(), original.cells()]
    assert json.loads(store.raw_path(job["id"], "odaily").read_text()) == original.raw
    assert json.loads(store.raw_path(job["id"], "bitget").read_text()) == other.raw
    assert job["progress"]["originals"] == {"recovered": 1, "kept": 0}
    assert job["progress"]["sources"]["odaily"] == {"seen": 1, "selected": 1}


def test_shared_missing_source_is_fetched_once_and_duplicate_slots_refilled(tmp_path):
    original = Post("tree", "x", 80, "Original", "https://tree.news/news/story-x")
    copies = [Post("tree", str(i), 100 - i, "Copy", f"https://tree.news/news/story-{i}", original.link)
              for i in range(3)]
    older = Post("tree", "y", 70, "Older", "https://tree.news/news/story-y")
    adapter = feed([copies, [original], [older]])
    calls = []

    def fetch(native_id, http):
        calls.append(native_id)
        return original

    adapter.fetch_post = fetch
    store, job = run(tmp_path, {"tree": adapter}, target=2)
    assert calls == ["x"]
    assert store.rows(job["id"], 0, 10) == [original.cells(), older.cells()]
    assert job["progress"]["originals"] == {"recovered": 1, "kept": 0}


@pytest.mark.parametrize("problem", ["timeout", "not_found", "unverified", "wrong_id", "wrong_link", "future"])
def test_unavailable_original_keeps_repost_with_explanation_and_does_not_retry_job(tmp_path, problem):
    copies = [Post("tree", str(i), 100 - i, "Copy", f"https://tree.news/news/story-{i}",
                   "https://tree.news/news/story-x", raw={"id": i}, source_timestamp=75)
              for i in range(2)]
    adapter = feed([copies])
    calls = []

    def fetch(native_id, http):
        calls.append(native_id)
        if problem == "timeout":
            raise requests.Timeout("publisher unavailable")
        if problem == "not_found":
            response = requests.Response()
            response.status_code = 404
            raise requests.HTTPError(response=response)
        if problem == "unverified":
            return None
        return Post("tree", "z" if problem == "wrong_id" else "x",
                    9_000_000_000_000 if problem == "future" else 60, "Title",
                    copies[0].link if problem == "wrong_link" else copies[0].source_link)

    adapter.fetch_post = fetch
    store, job = run(tmp_path, {"tree": adapter}, target=2)
    assert calls == ["x"]
    assert job["progress"]["originals"] == {"recovered": 0, "kept": 2}
    assert job["progress"]["retries"] == 0
    reason = NOT_FOUND if problem == "not_found" else UNAVAILABLE
    assert store.rows(job["id"], 0, 10) == [[*p.cells(), 75, None, reason] for p in copies]
    saved = store.raw_path(job["id"], "tree").read_text().splitlines()
    assert list(map(json.loads, saved)) == [p.raw for p in copies]


def test_date_range_only_fetches_missing_selected_sources_and_respects_dates(tmp_path):
    when = 1_735_689_600_000
    original = Post("tree", "x", when, "Original", "https://tree.news/news/story-x")
    copy = Post("tree", "a", when + 4, "Copy", "https://tree.news/news/story-a", original.link)
    external = Post("tree", "b", when + 3, "External", "https://tree.news/news/story-b", "https://example.org")
    outside = Post("tree", "c", when + 2, "Old", "https://tree.news/news/story-c", "https://tree.news/news/story-y")
    self_link = Post("tree", "d", when + 1, "Self", "https://tree.news/news/story-d", "https://tree.news/news/story-d")
    adapter = feed([[copy, external, outside, self_link], [original]])
    calls = []

    def fetch(native_id, http):
        calls.append(native_id)
        return Post("tree", "y", when - 86_400_000, "Prior day", outside.source_link)

    adapter.fetch_post = fetch
    store, job = run(tmp_path, {"tree": adapter})
    assert calls == ["y"]
    assert store.rows(job["id"], 0, 10) == [
        external.cells(), [*outside.cells(), None, None, OUTSIDE_RANGE], self_link.cells(), original.cells()]


def test_link_and_importance_from_different_feeds_survive_failed_lookup(tmp_path):
    plain = Post("tree", "a", 100, "Copy", "https://tree.news/news/story-a", important=True)
    linked = Post("tree", "a", 100, "Copy", plain.link, "https://tree.news/news/story-x")
    adapter = feed([[plain]], [[linked]])
    adapter.fetch_post = lambda native_id, http: None
    store, job = run(tmp_path, {"tree": adapter}, target=1)
    row, = store.rows(job["id"], 0, 10)
    assert row[4:6] == [linked.source_link, True]
    assert row[11] == UNAVAILABLE
