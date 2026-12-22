"""Original Binance announcement publication time from its CMS or article HTML."""

import json
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit


def binance_article_code(url):
    if not isinstance(url, str):
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    if parts.scheme != "https" or parts.netloc.lower() not in {"binance.com", "www.binance.com"}:
        return None
    match = re.fullmatch(r"/(?:[a-z-]+/)?support/announcement/(?:detail/)?(?:[^/]+-)?([a-f0-9]{32})/?",
                         parts.path, re.I)
    return match[1].lower() if match else None


def _utc(value):
    if not isinstance(value, (str, int)):
        return None
    try:
        if re.fullmatch(r"[1-9][0-9]{12}", str(value)):
            stamp = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=int(value))
        elif isinstance(value, str):
            stamp = datetime.fromisoformat(value)
            if stamp.tzinfo is None:
                return None
            stamp = stamp.astimezone(timezone.utc)
        else:
            return None
    except (ValueError, OverflowError):
        return None
    precision = "microseconds" if stamp.microsecond % 1000 else "milliseconds" if stamp.microsecond else "seconds"
    return stamp.isoformat(timespec=precision).replace("+00:00", "Z")


def _publication(notice, code, *, require_code=False):
    identity = notice.get("articleCode", notice.get("code"))
    if (require_code or identity is not None) and str(identity).lower() != code:
        return None
    for key in ("publishDate", "releaseDate", "publishTime", "datePublished", "publishedAt"):
        stamp = _utc(notice.get(key))
        if stamp:
            return stamp
    return None


def _embedded_article(data, code):
    # Page state also contains other articles. Match the exact code, never just the first timestamp.
    pending = [data]
    while pending:
        item = pending.pop()
        if isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, dict):
            if item.get("@type") in ("Article", "NewsArticle") and binance_article_code(item.get("url")) == code:
                stamp = _utc(item.get("datePublished"))
                if stamp:
                    return stamp
            stamp = _publication(item, code, require_code=True)
            if stamp:
                return stamp
            pending.extend(item.values())
    return None


def binance_announcement_time(url, *, notice=None, soup=None):
    """Read the linked article's original time, ignoring revisions and scheduled trading times."""
    code = binance_article_code(url)
    if not code:
        return None
    if isinstance(notice, dict):
        stamp = _publication(notice, code)
        if stamp:
            return stamp
    if soup is None:
        return None
    canonical = soup.select_one('link[rel="canonical"][href]')
    if canonical and binance_article_code(canonical["href"]) != code:
        return None
    for script in soup.select('script#__APP_DATA, script#__NEXT_DATA__, script[type="application/ld+json"]'):
        try:
            data = json.loads(script.string or "")
        except (ValueError, RecursionError):
            continue
        stamp = _embedded_article(data, code)
        if stamp:
            return stamp
    for meta in soup.select('meta[property="article:published_time"], meta[itemprop="datePublished"], '
                            'time[itemprop="datePublished"]'):
        stamp = _utc(meta.get("content") or meta.get("datetime"))
        if stamp:
            return stamp
    return None
