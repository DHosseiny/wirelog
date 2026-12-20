import re
from datetime import datetime
from urllib.parse import quote

from bs4 import BeautifulSoup

from .base import FeedError, Post


HISTORY = "https://news.treeofalpha.com/api/history"
RECENT = "https://news.treeofalpha.com/api/news"
PAGE_SIZE = 500
FILTERS = [("crypto", "Crypto")]


def _important(row):
    if isinstance(row.get("isImportant"), bool):
        return row["isImportant"]
    score, desk_score = row.get("importance"), row.get("deskScore")
    if row.get("big") or isinstance(desk_score, (int, float)) and desk_score >= 6:
        return True
    if isinstance(score, (int, float)):
        return score >= 6.1  # Tree's own Important alert cutoff.
    return None


def _publisher(row):
    if row.get("sourceName"):
        return str(row["sourceName"])
    info = row.get("info")
    if isinstance(info, dict) and isinstance(info.get("discordServer"), str):
        if re.match(r"^https?://(?:www\.)?discord(?:app)?\.com/channels/\d+/\d+/\d+(?:[/?#]|$)", row.get("url") or "", re.I):
            server = info["discordServer"].strip()
            if server:
                return server
    source = row.get("source") or ""
    if source == "Twitter":
        match = re.match(r"^([^\n]*?\(@[\w]+\)):", row.get("title") or "")
        return match.group(1) if match else ""
    return source if source not in {"Blogs", "Telegram", "Exchanges", "Onchain", "usGov", "Proposals"} else ""


def _comparable(text):
    # Older archive titles already contain quote bodies formatted as Markdown.
    return " ".join(re.sub(r"(?m)^[ \t]*>+[ \t]?", "", text).split())


def _text(row):
    parts = []
    for text in (row.get("en") or row.get("title"), row.get("body")):
        if isinstance(text, str) and text.strip() and _comparable(text) not in _comparable("\n".join(parts)):
            parts.append(text)
    info = row.get("info")
    if isinstance(info, dict):
        for key, label in (("retweetedUser", "Reposted"), ("quotedUser", "Quoted"), ("replyUser", "In reply to")):
            context = info.get(key)
            if not isinstance(context, dict) or not isinstance(context.get("text"), str):
                continue
            text = context["text"]
            if not text.strip() or _comparable(text) in _comparable("\n".join(parts)):
                continue
            name, handle = context.get("name"), context.get("screen_name")
            author = str(name or "").strip()
            if handle:
                author = f"{author} (@{str(handle).lstrip('@')})" if author else f"@{str(handle).lstrip('@')}"
            heading = f"{label} · {author}" if author else label
            parts.append(f"{heading}\n{text}")
    return "\n\n".join(parts)


def _tickers(row):
    coins = [entry["coin"] for entry in row.get("suggestions") or []
             if isinstance(entry, dict) and isinstance(entry.get("coin"), str)]
    # Older Tree records can carry venue pairs such as IRIS_BTC without suggestions.
    for pair in row.get("symbols") or []:
        if isinstance(pair, str) and "_" in pair:
            coins.append(pair.split("_", 1)[0])
    for entry in row.get("stockSuggestions") or []:
        if isinstance(entry, dict) and isinstance(entry.get("ticker"), str):
            coins.append(entry["ticker"])
    if isinstance(row.get("mainStock"), str):
        coins.append(row["mainStock"])
    return tuple(dict.fromkeys(symbol for symbol in coins if symbol))


def _post(row):
    if not isinstance(row, dict):
        raise FeedError("Tree News returned a non-object post.")
    native_id = row.get("_id")
    timestamp = row.get("time")
    text = _text(row)
    if not isinstance(native_id, (str, int)) or not str(native_id).strip():
        raise FeedError("Tree News returned a post without an ID.")
    if type(timestamp) is not int or timestamp <= 0 or not text.strip():
        raise FeedError(f"Tree News post {native_id} has invalid time or text.")
    return Post(
        channel="tree", native_id=str(native_id), timestamp=timestamp, text=text,
        link="https://tree.news/news/story-" + quote(str(native_id), safe=""),
        source_link=row.get("url") or "", important=_important(row),
        publisher=_publisher(row), tickers=_tickers(row), raw=row,
    )


def fetch_post(native_id, http):
    """Use Tree's story timestamp to retrieve the exact native history record."""
    if not isinstance(native_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,512}", native_id):
        raise FeedError("Invalid Tree News story ID.")
    options = {"allow_redirects": False, "timeout": (4, 9)}
    response = http.get(f"https://tree.news/news/story-{native_id}", **options)
    if response.status_code in {301, 302, 307, 308}:
        # Tree redirects story IDs to descriptive slugs on the same host.
        path = response.headers.get("Location", "")
        if not re.fullmatch(r"/news/[a-zA-Z0-9_-]+", path):
            raise FeedError("Unexpected Tree News story redirect.")
        response = http.get("https://tree.news" + path, **options)
    if response.status_code != 200:
        raise FeedError("Tree News story unavailable.")
    soup = BeautifulSoup(response.content, "html.parser")
    meta = soup.select_one('meta[property="article:published_time"][content]')
    try:
        published = datetime.fromisoformat(meta["content"] if meta else "")
        if published.tzinfo is None:
            raise ValueError("Missing timezone")
        timestamp = round(published.timestamp() * 1000)
    except (ValueError, OverflowError, OSError) as exc:
        raise FeedError("Invalid Tree News story time.") from exc

    # The static story is only a preview. History carries the source URL,
    # complete text and original publisher along with the exact native ID.
    params = {"before": timestamp + 1, "limit": 20, "sort": "-time"}
    response = http.get(HISTORY, params=params, **options)
    if response.status_code == 200:
        rows = response.json()
        if isinstance(rows, list):
            for row in rows:
                if isinstance(row, dict) and str(row.get("_id")) == native_id and row.get("time") == timestamp:
                    return _post(row)
    raise FeedError("Tree News history did not confirm the linked story.")


def _read(url, params, http):
    rows = http.get(url, params=params).json()
    if not isinstance(rows, list):
        raise FeedError("Tree News returned an invalid feed.")
    posts = [_post(row) for row in rows]
    return sorted(posts, key=lambda post: (-post.timestamp, post.native_id))


def _history(cutoff, http):
    before = cutoff + 1
    limit = PAGE_SIZE
    while True:
        page = _read(HISTORY, {"before": before, "limit": limit, "sort": "-time"}, http)
        if not page:
            return
        if page[0].timestamp >= before:
            raise FeedError("Tree News ignored the history timestamp cursor.")
        if len(page) == limit and page[-1].timestamp == before - 1:
            # Re-read a saturated timestamp so tied IDs cannot fall between pages.
            if limit >= 5000:
                raise FeedError("Tree News has too many posts with the same timestamp to verify the boundary.")
            limit = min(5000, limit * 2)
            continue
        yield page
        if len(page) < limit:
            return
        before = page[-1].timestamp + 1
        limit = PAGE_SIZE


def _recent(cutoff, http):
    page = _read(RECENT, {"limit": 3000}, http)
    if not page:
        raise FeedError("Tree News returned an empty recent feed.")
    visible = [post for post in page if post.timestamp <= cutoff]
    if visible:
        yield visible


def streams(filters, cutoff, http):
    if filters != ["crypto"]:
        raise FeedError("Tree News requires its Crypto desk filter.")
    # Its Crypto desk combines these public feeds; some posts appear in only one.
    yield "Recent", _recent(cutoff, http)
    yield "History", _history(cutoff, http)
