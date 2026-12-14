"""Identify links to individual posts from Wirelog's news feeds."""
import re
from urllib.parse import unquote, urlsplit


def post_key(url):
    """Return (channel, native ID) for a post, excluding previews and other site pages."""
    if not isinstance(url, str) or not url:
        return None
    try:
        parts = urlsplit(url.strip())
    except ValueError:
        return None
    if parts.scheme not in {"http", "https"}:
        return None
    host = parts.netloc.lower().removeprefix("www.")
    path = parts.path.rstrip("/")
    if host == "tree.news":
        match = re.fullmatch(r"/news/story-([^/\s]+)", path)
        if match:
            return "tree", unquote(match[1])
    elif host in {"en.theblockbeats.news", "theblockbeats.news", "theblockbeats.info"}:
        match = re.fullmatch(r"/flash/([0-9]+)", path)
        if match:
            return "blockbeats", match[1]
    elif host == "odaily.news":
        match = re.fullmatch(r"(?:/[a-z]{2}(?:-[A-Za-z]{2})?)?/newsflash/([0-9]+)", path)
        if match:
            return "odaily", match[1]
    elif host == "bitget.com":
        match = re.fullmatch(r"(?:/[a-z]{2}(?:-[A-Za-z]{2})?)?/news/(?:detail|vip)/([0-9]+)", path)
        if match:
            return "bitget", match[1]
    return None
