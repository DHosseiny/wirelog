"""English BlockBeats newsflash archive, including its publisher-defined tabs."""

import json
import re
from urllib.parse import parse_qs, urljoin, urlsplit

from bs4 import BeautifulSoup

from .base import FeedError, Post


HOME = "https://en.theblockbeats.news"
FILTERS = [
    ("main", "All (main feed)"),
    ("ai", "AI"),
    ("crypto", "Crypto"),
    ("pro", "Pro Flash"),
    ("prediction", "Prediction Market"),
    ("stocks", "Stocks"),
    ("onchain", "On-chain Detective"),
    ("financing", "Financing"),
]
_TAB_NAMES = dict(FILTERS, main="All")
_IDENTIFIER = r"[a-zA-Z_$][a-zA-Z0-9_$]*"
_NUXT = re.compile(
    r"window\.__NUXT__\s*=\s*\(function\(([^()]*)\)\s*\{\s*"
    rf"((?:{_IDENTIFIER}\[\d+\]={_IDENTIFIER};)*)"
    r"return\s*(\{.*\})\s*\}"
    r"\(((?:\"(?:\\.|[^\"\\])*\"|Array\(\d+\)|[^\"()])*)\)\s*\)\s*;?\s*$",
    re.DOTALL,
)
_TOKENS = re.compile(
    r'(?P<string>"(?:\\.|[^"\\])*")|(?P<null>\bvoid\s+0\b)|'
    r'(?P<array>Array\(\d+\))|'
    r'(?P<number>-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)|'
    rf'(?P<key>{_IDENTIFIER})(?=\s*:)|(?P<value>{_IDENTIFIER})'
)


def _literal(source, aliases):
    """Decode the archive's literal-only Nuxt state without running publisher code."""
    def replace(token):
        value = token.group()
        if token.lastgroup == "null":
            return "null"
        if token.lastgroup == "array":
            return "[]"
        if token.lastgroup == "key":
            return json.dumps(value)
        if token.lastgroup == "value" and value not in ("true", "false", "null"):
            return aliases[value]
        return value

    return json.loads(_TOKENS.sub(replace, source))


def _page_data(soup):
    script = next(script.string for script in soup.find_all("script")
                  if script.string and script.string.lstrip().startswith("window.__NUXT__"))
    match = _NUXT.fullmatch(script.strip())
    if not match:
        raise ValueError("unrecognized page state")
    names, assignments, state, args = match.groups()
    values = dict(zip(names.split(","), _literal("[" + args + "]", {}), strict=True))
    # Detail pages initialize the locale list using indexed references to other literals.
    for array, index, item in re.findall(rf"({_IDENTIFIER})\[(\d+)\]=({_IDENTIFIER});", assignments):
        if (not isinstance(values[array], list) or not isinstance(values[item], str)
                or int(index) != len(values[array])):
            raise ValueError("invalid page array")
        values[array].append(values[item])
    data = _literal(state, {key: json.dumps(value) for key, value in values.items()})
    if data.get("error"):
        raise ValueError("publisher reported an error")
    return data["data"][0]


def _read_archive(response, page):
    soup = BeautifulSoup(response.content, "lxml")
    try:
        archive = _page_data(soup)
        if int(archive["page"]) != page or int(archive["loadedPage"]) != page:
            raise ValueError("publisher returned a different archive page")
        menu = [item["name"] for item in archive["menuList"]]
        records = [record for day in archive["days"] for record in day["children"]]
        if not records and archive.get("isShow") != -1:
            raise ValueError("missing records without an end-of-archive marker")
        links = [a["href"] for a in soup.select("h2.news-flash-title-row > a.news-flash-title[href]")]
        if links != [f"/flash/{record['article_id']}" for record in records]:
            raise ValueError("archive headlines and record IDs disagree")
        return menu, archive.get("current"), records
    except (ValueError, KeyError, TypeError, IndexError, StopIteration) as exc:
        raise FeedError(f"BlockBeats page {page}: invalid archive ({exc})") from exc


def _plain_text(markup):
    soup = BeautifulSoup(markup, "html.parser")
    for link in soup.find_all("a"):
        if link.get_text(strip=True) == "[Source]":
            link.decompose()
    for node in soup.find_all(["br", "p", "div", "li"]):
        node.insert_after("\n")
    lines = (" ".join(line.split()) for line in soup.get_text().splitlines())
    return "\n".join(line for line in lines if line)


def _post(raw):
    try:
        article_id = int(raw["article_id"])
        published = int(raw["add_time"])
        title = _plain_text(raw["title"])
        body = _plain_text(raw["content"])
        if article_id <= 0 or published <= 0 or not title or raw.get("lang") != "en":
            raise ValueError("missing English title, ID or publication time")
        source = raw.get("url") or ""
        if source:
            source = urljoin(HOME, source)
            parts = urlsplit(source)
            if parts.hostname == "en.theblockbeats.news" and parts.path.rstrip("/").endswith("/inclusionid"):
                source = parse_qs(parts.query)["target"][0]
            if urlsplit(source).scheme not in {"https", "http"}:
                raise ValueError("invalid original-source URL")
        tickers = (ticker.strip().upper() for ticker in (raw.get("crypto_token") or "").split(","))
        return Post(
            channel="blockbeats", native_id=str(article_id), timestamp=published * 1000,
            text=title if not body or body == title else f"{title}\n\n{body}",
            link=f"{HOME}/flash/{article_id}", source_link=source,
            important=int(raw["ios"]) > 0 if raw.get("ios") is not None else None,
            publisher="BlockBeats" if raw.get("is_original") in (1, "1") else "",
            tickers=tuple(dict.fromkeys(ticker for ticker in tickers if ticker)), raw=raw,
        )
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
        raise FeedError(f"BlockBeats: invalid newsflash {raw.get('article_id')!r} ({exc})") from exc


def fetch_post(native_id, http):
    """Fetch one public English flash, including stories outside the selected tabs."""
    native_id = str(native_id)
    if not re.fullmatch(r"[1-9][0-9]*", native_id):
        raise FeedError("Invalid BlockBeats flash ID")
    response = http.get(f"{HOME}/flash/{native_id}", allow_redirects=False, timeout=(4, 9))
    if response.status_code != 200:
        raise FeedError(f"BlockBeats flash {native_id} is unavailable")
    try:
        detail = _page_data(BeautifulSoup(response.content, "lxml"))
        raw = detail["info"]
        if str(detail["id"]) != native_id or str(raw["article_id"]) != native_id:
            raise ValueError("wrong flash ID")
        if not re.fullmatch(r"[1-9][0-9]{9}", str(raw["add_time"])):
            raise ValueError("invalid publication time")
        return _post(raw)
    except (ValueError, KeyError, TypeError, IndexError, StopIteration) as exc:
        raise FeedError(f"BlockBeats flash {native_id}: invalid detail ({exc})") from exc


def _pages(tab, cutoff, http):
    tab_index = list(_TAB_NAMES).index(tab)
    tab_name = _TAB_NAMES[tab]

    def fetch(page):
        nonlocal tab_index
        # The URL uses the menu position. Match the name on every response so a
        # publisher menu reorder cannot silently switch the user's selected feed.
        for _ in range(2):
            menu, current, records = _read_archive(
                http.get(f"{HOME}/newsflash?type={tab_index}&page={page}"), page,
            )
            if menu.count(tab_name) != 1:
                raise FeedError(f"BlockBeats: missing or ambiguous {tab_name!r} tab")
            correct_index = menu.index(tab_name)
            if tab_index != correct_index:
                tab_index = correct_index
                continue
            if records and current != tab_index:
                raise FeedError(f"BlockBeats: publisher returned the wrong tab for {tab_name}")
            posts = [_post(record) for record in records]
            ids = [post.native_id for post in posts]
            if len(ids) != len(set(ids)) or any(a.timestamp < b.timestamp for a, b in zip(posts, posts[1:])):
                raise FeedError(f"BlockBeats {tab_name} page {page}: unordered or duplicate messages")
            return posts
        raise FeedError(f"BlockBeats: {tab_name} tab changed during retrieval")

    page = 1
    boundary = None
    seen = set()
    while True:
        posts = fetch(page)
        if boundary:
            ids = [post.native_id for post in posts]
            if boundary.native_id in ids:
                seam = ids.index(boundary.native_id)
                for post in posts[:seam]:
                    if post.timestamp <= cutoff and post.native_id not in seen:
                        raise FeedError(f"BlockBeats {tab_name} page {page}: unseen post {post.native_id} "
                                        "appeared before the previous archive boundary")
                posts = posts[seam + 1:]
                if not posts:
                    raise FeedError(f"BlockBeats {tab_name} page {page}: archive did not advance")
            else:
                # With offset pagination, removing a post can shift unseen items
                # onto the previous page. Verify the seam before accepting it.
                prior = fetch(page - 1)
                if not prior or prior[-1].native_id != boundary.native_id:
                    raise FeedError(f"BlockBeats {tab_name} page {page}: archive boundary moved")
            if posts and posts[0].timestamp > boundary.timestamp:
                raise FeedError(f"BlockBeats {tab_name} page {page}: inconsistent publication order")
        if not posts:
            return
        boundary = posts[-1]
        eligible = [post for post in posts if post.timestamp <= cutoff]
        if eligible:
            seen.update(post.native_id for post in eligible)
            yield eligible
        page += 1


def streams(filters: list[str], cutoff: int, http):
    for tab in dict.fromkeys(filters):
        if tab not in _TAB_NAMES:
            raise FeedError(f"BlockBeats: unknown publisher tab {tab!r}")
        yield tab, _pages(tab, cutoff, http)
