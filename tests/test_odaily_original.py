import json
from types import SimpleNamespace

import pytest

from news_panel.sources import odaily
from news_panel.sources.base import FeedError


def detail(**fields):
    return {"id": 548470, "title": "Headline", "description": "<p>Body</p>",
            "publishTimestamp": 1797570150123, "isImportant": True,
            "newsUrl": "https://example.org/source", **fields}


def page(row, body="", status=200):
    data = {"initData": {"detail": row, "newsflashList": [detail(title="Other news")]}}
    chunk = json.dumps([1, "7:" + json.dumps(data, separators=(",", ":"))])
    html = f'<script>self.__next_f.push({chunk})</script>{body}'

    def get(url, *, allow_redirects, timeout):
        assert url == "https://www.odaily.news/en/newsflash/548470"
        assert allow_redirects is False and timeout == (4, 9)
        return SimpleNamespace(status_code=status, content=html.encode())
    return SimpleNamespace(get=get)


def test_original_uses_exact_article_and_millisecond_time():
    row = detail(description='<p>A "quote" and €5</p>')
    post = odaily.fetch_post("548470", page(row))
    assert (post.channel, post.native_id, post.timestamp) == ("odaily", "548470", 1797570150123)
    assert post.text == 'Headline\n\nA "quote" and €5'
    assert post.link == "https://www.odaily.news/en/newsflash/548470"
    assert post.source_link == row["newsUrl"] and post.important and post.raw == row


def test_original_gets_chunked_description_from_rendered_article():
    body = '<div id="newsflash-content"><p>Full <b>story</b></p></div><p>Unrelated</p>'
    post = odaily.fetch_post("548470", page(detail(description="$22"), body))
    assert post.text == "Headline\n\nFull story"
    assert post.raw["description"] == "<p>Full <b>story</b></p>"


@pytest.mark.parametrize("row", [
    detail(id=548471), detail(publishTimestamp=None), detail(publishTimestamp=1797570150),
    detail(publishTimestamp=True), detail(description="$a2"), detail(description=None),
])
def test_original_rejects_mismatches_and_incomplete_data_even_when_sidebar_matches(row):
    with pytest.raises(FeedError):
        odaily.fetch_post("548470", page(row))


def test_original_rejects_redirect_and_untrusted_id():
    with pytest.raises(FeedError):
        odaily.fetch_post("548470", page(detail(), status=302))
    with pytest.raises(FeedError):
        odaily.fetch_post("../548470", None)
