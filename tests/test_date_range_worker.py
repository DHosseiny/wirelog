from copy import deepcopy
from datetime import datetime
from types import SimpleNamespace

import pytest

from news_panel.sources.base import FeedError, Post
from news_panel.worker import collect


def millis(when):
    return int(datetime.fromisoformat(when).timestamp() * 1000)


def post(channel, native_id, when, important=None):
    return Post(channel, native_id, when, native_id, "https://example.org/" + native_id, important=important)


def test_range_collects_all_sources_through_midnight_ties_with_fixed_offset():
    # Even during a historical Tehran DST period the panel uses fixed UTC+03:30.
    start = millis("2021-06-30T20:30:00+00:00")
    end = millis("2021-07-02T20:30:00+00:00") - 1
    requested_cutoffs = []
    reports = []

    def tree(filters, cutoff, http):
        requested_cutoffs.append(cutoff)

        def history():
            yield [post("tree", "future", end + 1), post("tree", "end", end)]
            yield [post("tree", "midnight", start)]
            yield [post("tree", "tied", start), post("tree", "old", start - 1)]
            pytest.fail("Requested another page after crossing the start boundary")

        yield "history", history()
        yield "important", iter([[post("tree", "midnight", start, True)]])

    def bitget(filters, cutoff, http):
        requested_cutoffs.append(cutoff)
        yield "flash", iter([[post("bitget", "midnight", start)]])

    adapters = {"tree": SimpleNamespace(streams=tree), "bitget": SimpleNamespace(streams=bitget)}
    job = {"filters": {"tree": ["crypto"], "bitget": ["crypto"]}, "target": None,
           "created": end + 86_400_000, "start_date": "2021-07-01", "end_date": "2021-07-02"}
    result = collect(job, adapters, None, lambda progress: reports.append(deepcopy(progress)),
                     pytest.fail, lambda: None)
    assert requested_cutoffs == [end, end]
    assert [(p.channel, p.native_id) for p in result] == [
        ("tree", "end"), ("bitget", "midnight"), ("tree", "midnight"), ("tree", "tied")
    ]
    assert result[2].important is True
    assert reports[-1]["sources"] == {"tree": {"seen": 4, "selected": 3},
                                      "bitget": {"seen": 1, "selected": 1}}
    assert any(p["sources"]["tree"]["selected"] == 2 for p in reports)


@pytest.mark.parametrize("channel, publisher", [
    ("bitget", "  BLOCKbeats "), ("bitget", "odaily"), ("bitget", "Tree News"),
    ("bitget", "Tree News (@TreeNewsFeed)"), ("tree", "Bitget"),
])
def test_range_excludes_reposts_even_if_only_one_stream_has_the_credit(channel, publisher):
    created = millis("2026-12-01T12:00:00+00:00")
    reports = []

    def streams(filters, cutoff, http):
        yield "flash", iter([[post(channel, "copy", cutoff)]])
        credited = post(channel, "copy", cutoff, True)
        credited.publisher = publisher
        yield "important", iter([[credited]])

    job = {"filters": {channel: ["crypto"]}, "target": None, "created": created,
           "start_date": "2026-12-01", "end_date": "2026-12-01"}
    result = collect(job, {channel: SimpleNamespace(streams=streams)}, None, reports.append,
                     pytest.fail, lambda: None)
    assert result == []
    assert reports[-1]["sources"][channel] == {"seen": 1, "selected": 0}


def test_today_range_uses_creation_time_and_can_be_empty():
    created = millis("2026-12-01T22:15:00+00:00")  # December 2 in UTC+03:30
    start = millis("2026-12-01T20:30:00+00:00")

    def tree(filters, cutoff, http):
        assert cutoff == created
        yield "history", iter([[post("tree", "later", created + 1), post("tree", "old", start - 1)]])

    job = {"filters": {"tree": ["crypto"]}, "target": None, "created": created,
           "start_date": "2026-12-02", "end_date": "2026-12-02"}
    result = collect(job, {"tree": SimpleNamespace(streams=tree)}, None, lambda _: None,
                     pytest.fail, lambda: None)
    assert result == []


def test_date_range_retries_and_fails_if_a_required_page_cannot_be_read():
    delays = []
    created = millis("2026-12-01T12:00:00+00:00")

    def tree(filters, cutoff, http):
        def history():
            yield [post("tree", "first", cutoff)]
            raise RuntimeError("Unavailable history page")
        yield "history", history()

    job = {"filters": {"tree": ["crypto"]}, "target": None, "created": created,
           "start_date": "2026-12-01", "end_date": "2026-12-01"}
    with pytest.raises(FeedError, match="Unavailable history page.*three retries exhausted"):
        collect(job, {"tree": SimpleNamespace(streams=tree)}, None, lambda _: None, delays.append, lambda: None)
    assert delays == [2, 4, 8]
