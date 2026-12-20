import json
import re
from pathlib import Path
from urllib.parse import quote

from bs4 import BeautifulSoup

from .base import FeedError, Post


ARCHIVE = "https://api.odaily.news/api/v1/newsflash"
GROUP_FEED = "https://web-api.odaily.news/newsflash/page"
NEWSFLASH = "https://www.odaily.news/en/newsflash/"
# Odaily's English menu mixes up groups 1, 3 and 7. Use their actual feed topics.
_config = json.loads((Path(__file__).resolve().parents[1] / "static" / "odaily-filters.json").read_text(encoding="utf-8"))
FILTERS = [(item["id"], item["label"]) for item in _config["filters"]]
DEFAULTS = _config["defaults"]


def _plain(html):
    soup = BeautifulSoup(html, "html.parser")
    for br in soup.find_all("br"):
        br.replace_with("\n")
    for block in soup.find_all(["p", "div", "li"]):
        block.append("\n")
    return "\n".join(line.strip() for line in soup.get_text().splitlines() if line.strip())


def _post(row, group):
    if not isinstance(row, dict):
        raise FeedError("Odaily returned a non-object post.")
    native_id = row.get("id")
    timestamp = row.get("publishTimestamp")
    title = row.get("title")
    content = row.get("content" if group == "all" else "description")
    if not isinstance(native_id, (str, int)) or not str(native_id).strip():
        raise FeedError("Odaily returned a post without an ID.")
    if type(timestamp) is not int or timestamp <= 0 or not isinstance(title, str) or not isinstance(content, str):
        raise FeedError(f"Odaily post {native_id} has invalid time, title or content.")
    text = "\n\n".join(dict.fromkeys(part for part in (title.strip(), _plain(content)) if part))
    if not text:
        raise FeedError(f"Odaily post {native_id} is empty.")
    important = row.get("isImportant")
    if important is not None and not isinstance(important, bool):
        raise FeedError(f"Odaily post {native_id} has an invalid importance value.")
    return Post(
        channel="odaily", native_id=str(native_id), timestamp=timestamp, text=text,
        link=NEWSFLASH + quote(str(native_id), safe=""),
        source_link=row.get("sourceUrl" if group == "all" else "newsUrl") or "",
        important=important, raw=row,
    )


def fetch_post(native_id, http):
    """Fetch one English newsflash by ID, independently of the selected categories."""
    if not isinstance(native_id, str) or not re.fullmatch(r"[1-9][0-9]*", native_id):
        raise FeedError("Invalid Odaily newsflash ID.")
    response = http.get(NEWSFLASH + native_id, allow_redirects=False, timeout=(4, 9))
    if response.status_code != 200:
        raise FeedError(f"Odaily newsflash {native_id} is unavailable.")
    soup = BeautifulSoup(response.content, "lxml", from_encoding="utf-8")
    # Read only the page's own detail object. The sidebar contains unrelated posts.
    prefix = "self.__next_f.push("
    for script in soup.find_all("script"):
        text = (script.string or "").strip()
        if not text.startswith(prefix) or "initData" not in text:
            continue
        try:
            chunk = json.loads(text[len(prefix):].removesuffix(";").removesuffix(")"))
            data, _ = json.JSONDecoder().raw_decode(chunk[1].split('"initData":', 1)[1].lstrip())
            row = data["detail"]
        except (ValueError, KeyError, TypeError, IndexError, AttributeError):
            continue
        if not isinstance(row, dict) or str(row.get("id")) != native_id:
            continue
        timestamp = row.get("publishTimestamp")
        if type(timestamp) is not int or not 1_000_000_000_000 <= timestamp < 10_000_000_000_000:
            raise FeedError(f"Odaily newsflash {native_id} has an invalid publication time.")
        # Next.js splits long descriptions into separate chunks referenced by $<hex>.
        if re.fullmatch(r"\$[0-9a-f]+", str(row.get("description"))):
            body = soup.select_one("#newsflash-content")
            if not body or not body.get_text(strip=True):
                raise FeedError(f"Odaily newsflash {native_id} has no article body.")
            row["description"] = body.decode_contents()
        return _post(row, "detail")
    raise FeedError(f"Odaily did not return newsflash {native_id}.")


def _pages(group, cutoff, http):
    seen = set()
    last_timestamp = None
    previous_ids = None
    page_number = 1
    while True:
        if group == "all":
            response = http.get(ARCHIVE, params={"lang": "en", "page": page_number})
        else:
            response = http.get(
                GROUP_FEED, params={"groupId": group, "page": page_number, "size": 20},
                headers={"x-locale": "en"},
            )
        body = response.json()
        if not isinstance(body, dict) or body.get("code") != 200 or body.get("success") is not True:
            raise FeedError(f"Odaily could not provide page {page_number}.")
        data = body.get("data")
        if not isinstance(data, dict) or data.get("pageNum") != page_number or not isinstance(data.get("list"), list):
            raise FeedError(f"Odaily returned an invalid page {page_number}.")
        has_more = data.get("hasMore")
        if not isinstance(has_more, bool) or has_more and not data["list"]:
            raise FeedError(f"Odaily returned invalid pagination on page {page_number}.")
        posts = sorted((_post(row, group) for row in data["list"]), key=lambda p: (-p.timestamp, p.native_id))
        page_ids = tuple(post.native_id for post in posts)
        if page_ids and page_ids == previous_ids:
            raise FeedError(f"Odaily repeated page {page_number - 1} at page {page_number}.")
        previous_ids = page_ids
        page = []
        for post in posts:
            if post.native_id in seen or post.timestamp > cutoff:
                continue
            if last_timestamp is not None and post.timestamp > last_timestamp:
                raise FeedError(f"Odaily page {page_number} has a new post above the previous time boundary.")
            seen.add(post.native_id)
            page.append(post)
        if page:
            last_timestamp = page[-1].timestamp
            yield page
        if not has_more:
            return
        page_number += 1


def streams(filters, cutoff, http):
    labels = dict(FILTERS)
    if not filters or any(group not in labels for group in filters) or ("all" in filters and len(filters) != 1):
        raise FeedError("Choose All or a selection of Odaily categories.")
    for group in dict.fromkeys(filters):
        yield labels[group], _pages(group, cutoff, http)
