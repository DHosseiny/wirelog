import json
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import cached_property, lru_cache
from html import escape
from threading import Lock
from time import monotonic
from urllib.parse import parse_qs, urlencode, urlsplit

import requests
from bs4 import BeautifulSoup, ParserRejectedMarkup

from .announcement_time import bithumb_feed_published_at, bithumb_published_at, upbit_published_at, x_published_at
from .announcement_time_binance import binance_announcement_time, binance_article_code
from .listing_currency import listing_currency
from .trade_times_binance import binance_index_article, binance_trade_time_updates, parse_binance_trade_times
from .trade_times_korea import KST, bithumb_channel_trade_times, bithumb_preview_trade_times, parse_korean_trade_times
from .trade_times_us import parse_us_trade_times


EXCHANGE_HOSTS = {
    "Upbit": {"upbit.com", "www.upbit.com"},
    "Bithumb": {"feed.bithumb.com", "bithumb.com", "www.bithumb.com"},
    "Binance": {"binance.com", "www.binance.com"},
    "Coinbase": {"coinbase.com", "www.coinbase.com"},
    "Robinhood": {"robinhood.com", "www.robinhood.com"},
}
SOCIAL_ACCOUNTS = {
    "Coinbase": {"coinbaseassets", "coinbasemarkets", "coinbase"},
    "Binance": {"binance", "binancefutures", "binancewallet"},
    "Robinhood": {"robinhoodapp"},
}
DETAIL_HOST = "newlistings.pro"
PAPER_NOTICES = "https://www.web3paper.net/api/proxy/exchange-announcements"
_BITHUMB_LOCK = Lock()
NOTICE_ERRORS = (requests.RequestException, ValueError, TypeError, RecursionError, ParserRejectedMarkup)


def _supported(url, exchange):
    try:
        parts = urlsplit(url)
        if parts.scheme != "https":
            return False
        # Match the entire authority, including any user info or port.
        host = parts.netloc.lower()
        if host in EXCHANGE_HOSTS.get(exchange, ()):
            return True
        if host == DETAIL_HOST:
            return bool(re.fullmatch(rf"/listings/{exchange.lower()}/[^/]+/?", parts.path))
        if host in {"x.com", "twitter.com"}:
            post = re.fullmatch(r"/(\w+)/status/\d+/?", parts.path)
            return bool(post and post[1].lower() in SOCIAL_ACCOUNTS.get(exchange, ()))
    except ValueError:
        pass
    return False


def announcement_urls(links, exchange):
    """Prefer the exchange notice over the feed's copy of its announcement."""
    urls = dict.fromkeys(url for url in links if _supported(url, exchange))
    return sorted(urls, key=lambda url: urlsplit(url).hostname == DETAIL_HOST)


def _download(url):
    # Only requested notice URLs and fixed official endpoints reach this function.
    # Redirect targets are not trusted. Keep large or unavailable pages bounded.
    korean = url.startswith((PAPER_NOTICES, "https://api-manager.upbit.com/"))
    headers = {"Accept-Language": "ko"} if korean else None
    with requests.get(url, headers=headers, timeout=(3, 5), allow_redirects=False, stream=True) as response:
        if response.status_code != 200:
            return b""
        body = bytearray()
        for chunk in response.iter_content(64 * 1024):
            body.extend(chunk)
            if len(body) > 2 * 1024 * 1024:
                return b""
        return bytes(body)


def _market_table_currency(soup, ticker):
    asset_pattern = re.compile(rf"(?<![A-Z0-9]){re.escape(ticker)}(?![A-Z0-9])", re.I)
    for table in soup.select("table"):
        rows = table.select("tr")
        if not rows:
            continue
        headers = [cell.get_text(" ", strip=True).casefold() for cell in rows[0].find_all(["th", "td"], recursive=False)]
        asset = next((i for i, h in enumerate(headers) if h in {"디지털 자산", "asset", "digital asset", "ticker"}), None)
        market = next((i for i, h in enumerate(headers) if h in {"마켓", "market", "markets", "trading pairs"}), None)
        if asset is None or market is None:
            continue
        quotes = []
        for row in rows[1:]:
            cells = row.find_all(["th", "td"], recursive=False)
            if len(cells) > max(market, asset) and asset_pattern.search(cells[asset].get_text(" ", strip=True)):
                markets = cells[market].get_text(" ", strip=True)
                currency = listing_currency(f"Markets: {markets}", ticker)
                if currency:
                    quotes.extend(currency.split(", "))
        if quotes:
            return ", ".join(dict.fromkeys(quotes))
    return None


def _binance_html(node):
    if not isinstance(node, dict):
        return ""
    if node.get("node") == "text":
        return escape(node.get("text", ""))
    tag = node.get("tag")
    if tag == "br":
        return "<br>"
    content = "".join(_binance_html(child) for child in node.get("child", []))
    attrs = node.get("attr")
    style = attrs.get("style", "") if isinstance(attrs, dict) else ""
    if "line-through" in str(style):
        content = f"<del>{content}</del>"
    if tag in {"p", "li", "th", "td", "tr", "table", "del", "s", "strike", "h2", "h3"}:
        return f"<{tag}>{content}</{tag}>"
    return content


def _json(url):
    try:
        return json.loads(_download(url))
    except (requests.RequestException, ValueError, RecursionError):
        return None


def _upbit_notice_id(parts):
    if parts.scheme == "https" and parts.netloc.lower() in EXCHANGE_HOSTS["Upbit"] and parts.path.rstrip("/") == "/service_center/notice":
        notice_id = parse_qs(parts.query).get("id", [""])[0]
        if re.fullmatch(r"[a-fA-F0-9-]{1,36}", notice_id):
            return notice_id
    return None


def _upbit_channel_posts(notice_id):
    content = _download(f"https://t.me/s/upbit_news?q={notice_id}")
    soup = BeautifulSoup(content, "lxml", from_encoding="utf-8")
    posts = []
    for post in soup.select(".tgme_widget_message"):
        body = post.select_one(".tgme_widget_message_text")
        published = post.select_one(".tgme_widget_message_date time[datetime]")
        if not body or not published:
            continue
        if not any(_upbit_notice_id(urlsplit(a["href"])) == notice_id for a in body.select("a[href]")):
            continue
        for br in body.select("br"):
            br.replace_with("\n")
        headline = body.get_text().partition("\n")[0].strip()
        if headline.startswith("[거래]"):
            posts.append((datetime.fromisoformat(published["datetime"]), headline.removeprefix("[거래]").strip()))
    return sorted(posts)


@lru_cache(maxsize=16)
def _paper_upbit_page(page, minute):
    # Share the paginated index across rows while allowing new notices to appear.
    return _json(f"{PAPER_NOTICES}?exchange=UPBIT&page={page}&size=100")


def _archived_upbit_article(notice_id, title, posted_at):
    # PAPER publishes the original market table under Upbit's numeric notice ID.
    # Match the title and publication time to the official post linked by UUID.
    margin = timedelta(minutes=2)
    minute = int(monotonic() // 60)
    page = 0
    while True:
        index = _paper_upbit_page(page, minute)
        if not isinstance(index, dict) or not index.get("announcements"):
            return None
        for item in index["announcements"]:
            published = datetime.fromisoformat(item["publishedAt"])
            if published < posted_at - margin:
                return None  # The index is newest first.
            if item.get("exchange") != "UPBIT" or item.get("title") != title or abs(published - posted_at) > margin:
                continue
            link = item.get("link")
            if not isinstance(link, str) or type(item.get("id")) is not int:
                continue
            source_id = _upbit_notice_id(urlsplit(link))
            if source_id != notice_id and (not source_id or not source_id.isdecimal() or notice_id.isdecimal()):
                continue
            article = _json(f"{PAPER_NOTICES}/{item['id']}")
            if (isinstance(article, dict) and article.get("link") == link and article.get("title") == title
                    and isinstance(article.get("content"), str)):
                stamp = published.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
                return BeautifulSoup(article["content"], "lxml"), stamp
        if index.get("last") or page + 1 >= index.get("totalPages", 0):
            return None
        page += 1


@lru_cache(maxsize=12)
def _upbit_calendar(month, minute):
    content = _download(f"https://www.kimpchart.com/delistings?month={month}&detail=Upbit")
    return BeautifulSoup(content, "lxml", from_encoding="utf-8")


def _upbit_calendar_times(notice_id, ticker, title, months):
    pairs = {ticker, f"{ticker}-KRW", f"{ticker}-BTC", f"{ticker}-USDT"}
    current = []
    for month in months:
        page = _upbit_calendar(month, int(monotonic() // 60))
        for event in page.select("article"):
            if not event.select_one('[aria-label="신규 상장"]'):
                continue
            heading = event.select_one("h3")
            if not heading or heading.get_text(" ", strip=True) != title:
                continue
            if not any(_upbit_notice_id(urlsplit(a["href"])) == notice_id for a in event.select("a[href]")):
                continue
            if not any(s.get_text(strip=True) in pairs for s in event.select('[class*="listingSymbol"]')):
                continue
            for stamp in event.select("time[datetime]"):
                label = stamp.find_previous_sibling("span")
                if label is None or label.get_text(strip=True) != "상장":
                    continue
                value = datetime.fromisoformat(stamp["datetime"])
                if value.tzinfo is not None:
                    current.append(value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"))
    return {"current": list(dict.fromkeys(current)), "previous": []} if current else None


def _upbit_fallback(page, ticker, need_times):
    posts = page.upbit_posts
    if not posts:
        return None, None
    posted_at, title = posts[0]
    currency = listing_currency(title, ticker)
    if currency and not need_times:
        return currency, None
    # PAPER keeps the original notice. An updated title on Upbit's own channel
    # means that original alone cannot establish the latest opening.
    original = None
    try:
        if page.upbit_archive is not None:
            article, published = page.upbit_archive
            if not page.published_at:
                page.published_at = published
            currency = _market_table_currency(article, ticker) or currency
            if need_times:
                original = parse_korean_trade_times(article, ticker, "Upbit", posted_at.isoformat())
    except (*NOTICE_ERRORS, KeyError):
        pass
    latest = None
    if need_times:
        updated_at, latest_title = posts[-1]
        # A late-month notice can schedule trading for the following day.
        local = updated_at.astimezone(KST)
        months = {local.strftime("%Y-%m"), (local + timedelta(days=1)).strftime("%Y-%m")}
        try:
            latest = _upbit_calendar_times(page.upbit_id, ticker, latest_title, sorted(months))
        except NOTICE_ERRORS:
            pass
    if latest:
        return currency, revised_trade_times(original, latest)
    return currency, original if len(posts) == 1 and "변경" not in title else None


@lru_cache(maxsize=1)
def _bithumb_notices(minute):
    # Bithumb serves the latest 20 titles together. Share one snapshot across
    # simultaneous row lookups, and expire it for subsequent listings.
    notices = _json("https://feed-api.bithumb.com/v1/notices?count=20")
    return notices if isinstance(notices, list) else []


def _bithumb_titles(minute):
    notices = _bithumb_notices(minute)
    return {notice["pc_url"]: notice["title"] for notice in notices if isinstance(notice, dict)
            and isinstance(notice.get("pc_url"), str) and isinstance(notice.get("title"), str)}


def _bithumb_fallback(path, ticker, published_at):
    notice_url = f"https://feed.bithumb.com{path}"
    with _BITHUMB_LOCK:
        title = _bithumb_titles(int(monotonic() // 60)).get(notice_url)
    currency = listing_currency(title, ticker)
    if currency and not published_at:
        return currency, None

    # Bithumb also publishes historical notice titles and revisions on its official channel.
    notice_id = path.rsplit("/", 1)[1]
    try:
        content = _download(f"https://t.me/s/BithumbExchange?q={notice_id}")
        soup = BeautifulSoup(content, "lxml", from_encoding="utf-8")
    except NOTICE_ERRORS:
        return currency, None
    message = next((msg for msg in reversed(soup.select(".tgme_widget_message_text"))
                    if msg.find("a", href=notice_url)), None)
    if message is None:
        return currency, None
    currency = currency or listing_currency(message.get_text(" ", strip=True), ticker)
    if not published_at:
        return currency, None
    # The exchange's channel carries updated titles. The exact link's preview
    # can retain the original date omitted from those titles.
    times = bithumb_channel_trade_times(soup, notice_url, ticker)
    try:
        content = _download(f"https://t.me/s/BWEnews?q={notice_id}")
        preview = BeautifulSoup(content, "lxml", from_encoding="utf-8")
        original = bithumb_preview_trade_times(preview, notice_url, ticker, published_at)
        times = revised_trade_times(original, times)
    except NOTICE_ERRORS:
        pass
    return currency, times


def _text_currency(soup, selectors, ticker):
    for selector in selectors:
        element = soup.select_one(selector)
        if element is not None:
            text = element.get("content") if element.name == "meta" else element.get_text(" ", strip=True)
            currency = listing_currency(text or "", ticker)
            if currency:
                return currency
    return None


def _trade_times(soup, ticker, exchange, market, published_at):
    if not published_at:
        return None
    if exchange in {"Upbit", "Bithumb"}:
        return parse_korean_trade_times(soup, ticker, exchange, published_at)
    if exchange == "Binance":
        return parse_binance_trade_times(soup, ticker, exchange, market, published_at)
    return parse_us_trade_times(soup, ticker, exchange, market, published_at)


def revised_trade_times(earlier, latest):
    if earlier is None or latest is None:
        return earlier if latest is None else latest
    history = [*earlier["previous"], *earlier["current"], *latest["previous"]]
    result = {"current": latest["current"],
              "previous": list(dict.fromkeys(t for t in history if t not in latest["current"]))}
    qualifiers = {t: q for t, q in earlier.get("qualifiers", {}).items() if t not in latest["current"]}
    qualifiers.update(latest.get("qualifiers", {}))
    if qualifiers:
        result["qualifiers"] = qualifiers
    return result


@dataclass
class ListingDetails:
    detected_at: str | None = None
    currency: str | None = None
    notice_url: str | None = None
    trade_times: dict | None = None
    postponed: bool = False


def listing_details(url, ticker, exchange, market, published_at):
    """Read the detection time and quoted announcement from the linked coin page."""
    details = ListingDetails()
    if not _supported(url, exchange) or urlsplit(url).hostname != DETAIL_HOST:
        return details
    try:
        soup = BeautifulSoup(_download(url), "lxml", from_encoding="utf-8")
    except (requests.RequestException, ValueError, ParserRejectedMarkup):
        return details
    section = soup.select_one('section[aria-labelledby="h-announcement"]')
    if section is None:
        return details
    # Only the linked quote is announcement text. "Started on" on a separate
    # availability card can be the observed opening, after the scheduled one.
    notice = section.select_one("a[href]")
    if notice and _supported(notice["href"], exchange) and urlsplit(notice["href"]).hostname != DETAIL_HOST:
        details.notice_url = notice["href"]
        details.currency = listing_currency(notice.get_text(" ", strip=True), ticker)
        details.trade_times = _trade_times(notice, ticker, exchange, market, published_at)
    if market == "Spot" and exchange == "Binance":
        details.postponed = any(
            re.fullmatch(rf"Trading starts for {re.escape(ticker)} on Binance Postponed",
                         " ".join(tag.stripped_strings), re.I)
            for tag in section.select("div, a") if tag.find(string="Postponed")
        )
    for stamp in section.select("p > time[datetime]"):
        if stamp.parent.get_text(" ", strip=True).startswith("Detected "):
            value = stamp["datetime"]
            try:
                if datetime.fromisoformat(value).tzinfo is not None:
                    details.detected_at = value
                    break
            except ValueError:
                pass
    return details


def newlistings_details(url, ticker, exchange):
    details = listing_details(url, ticker, exchange, None, None)
    return details.detected_at, details.currency


def _html_currency(soup, ticker, host):
    if host == "feed.bithumb.com":
        for heading in soup.select("h2"):
            title = heading.get_text(" ", strip=True)
            if f"({ticker})".casefold() in title.casefold():
                currency = listing_currency(title, ticker)
                if currency:
                    return currency
    return (_text_currency(soup, ('meta[property="og:title"]', "h1", "title"), ticker)
            or _market_table_currency(soup.select_one("article") or soup.select_one("main") or soup, ticker)
            or _text_currency(soup, ('meta[property="og:description"]', "article", "main"), ticker))


def _publisher_notice(upbit_notice_id, binance_code):
    data = None
    if upbit_notice_id:
        data = _json(f"https://api-manager.upbit.com/api/v1/announcements/{upbit_notice_id}")
    elif binance_code:
        data = _json("https://www.binance.com/bapi/composite/v1/public/cms/article/detail/query"
                     f"?articleCode={binance_code}")
    return data["data"] if isinstance(data, dict) and isinstance(data.get("data"), dict) else None


def _publisher_article(parts, upbit_notice_id, notice):
    if parts.hostname in {"x.com", "twitter.com"}:
        query = urlencode({"url": f"https://x.com{parts.path}", "omit_script": "true"})
        data = _json(f"https://publish.x.com/oembed?{query}")
        if isinstance(data, dict) and isinstance(data.get("html"), str):
            return BeautifulSoup(data["html"], "lxml").select_one("blockquote p")
        return None
    if notice is not None:
        body = notice.get("body")
        if not upbit_notice_id and isinstance(body, str) and body.lstrip().startswith("{"):
            body = json.loads(body)
        if isinstance(body, dict):
            body = _binance_html(body)
        title = escape(notice["title"]) if isinstance(notice.get("title"), str) else ""
        return BeautifulSoup(f"<article><h1>{title}</h1>\n{body if isinstance(body, str) else ''}</article>", "lxml").article
    return None


class AnnouncementPage:
    """Share the linked notice across publication, currency and trading-time lookups for one post."""

    def __init__(self, url, exchange):
        if not _supported(url, exchange) or urlsplit(url).hostname == DETAIL_HOST:
            raise ValueError("Unsupported exchange announcement.")
        self.url = url
        self.parts = urlsplit(url)
        self.upbit_id = _upbit_notice_id(self.parts)
        self.binance_code = binance_article_code(url)
        self.bithumb = (self.parts.hostname == "feed.bithumb.com"
                        and bool(re.fullmatch(r"/notice/[0-9]+", self.parts.path)))

    @cached_property
    def notice(self):
        return _publisher_notice(self.upbit_id, self.binance_code)

    @cached_property
    def article(self):
        return _publisher_article(self.parts, self.upbit_id, self.notice)

    @cached_property
    def upbit_posts(self):
        return _upbit_channel_posts(self.upbit_id)

    @cached_property
    def upbit_archive(self):
        posted_at, title = self.upbit_posts[0]
        return _archived_upbit_article(self.upbit_id, title, posted_at)

    @cached_property
    def html(self):
        try:
            return BeautifulSoup(_download(self.url), "lxml", from_encoding="utf-8")
        except NOTICE_ERRORS:
            return BeautifulSoup("", "lxml")

    @cached_property
    def published_at(self):
        try:
            if self.parts.hostname in {"x.com", "twitter.com"}:
                return x_published_at(self.parts.path)
            if self.upbit_id:
                return upbit_published_at(self.notice, self.upbit_id)
            if self.bithumb:
                stamp = bithumb_published_at(self.html, self.parts.path)
                if stamp:
                    return stamp
                with _BITHUMB_LOCK:
                    notices = _bithumb_notices(int(monotonic() // 60))
                return bithumb_feed_published_at(notices, self.parts.path)
            if self.binance_code:
                return (binance_announcement_time(self.url, notice=self.notice)
                        or binance_announcement_time(self.url, soup=self.html))
        except NOTICE_ERRORS:
            pass
        return None


def _html_notice_body(soup, parts, exchange, upbit_notice_id, bithumb_notice):
    # Generic indexes, account timelines and market widgets can name other launches.
    if parts.hostname in {"x.com", "twitter.com"}:
        return None
    if (exchange == "Upbit" and not upbit_notice_id) or (exchange == "Bithumb" and not bithumb_notice):
        return None
    is_binance_notice = exchange == "Binance" and "/support/announcement" in parts.path
    if is_binance_notice and not re.search(r"[a-f\d]{32}/?$", parts.path, re.I):
        return None
    body = soup.select_one("article") or soup.select_one("main")
    return body or (soup if upbit_notice_id or bithumb_notice or is_binance_notice else None)


def resolve_announcement(url, ticker, exchange, market, published_at):
    if exchange == "Binance":
        match = binance_index_article(url, ticker, market, published_at, _json)
        if match:
            url, entry = match
            page = AnnouncementPage(url, exchange)
            # The catalog already supplied the release time for this exact article.
            stamp = binance_announcement_time(url, notice=entry)
            if stamp:
                page.published_at = stamp
            return page
    return AnnouncementPage(url, exchange)


def announcement_details(url, ticker, exchange, market, published_at, *, need_currency=True, page=None):
    """Read both fields from the same copy of the publisher's announcement."""
    if not _supported(url, exchange) or urlsplit(url).hostname == DETAIL_HOST:
        return None, None
    page = page or AnnouncementPage(url, exchange)
    parts, upbit_notice_id, bithumb = page.parts, page.upbit_id, page.bithumb
    need_times = bool(published_at) and not (exchange == "Coinbase" and market != "Spot")
    currency = times = None
    try:
        article = page.article
        if article is not None:
            if need_currency:
                title = article.select_one("h1")
                title_currency = listing_currency(title.get_text(" ", strip=True), ticker) if title else None
                if upbit_notice_id:
                    currency = _market_table_currency(article, ticker) or title_currency
                else:
                    currency = (title_currency or _market_table_currency(article, ticker)
                                or listing_currency(article.get_text(" ", strip=True), ticker))
            times = _trade_times(article, ticker, exchange, market, published_at)
        elif bithumb and not published_at:
            currency, _ = _bithumb_fallback(parts.path, ticker, None)
    except NOTICE_ERRORS:
        pass
    if (need_currency and not currency) or (need_times and times is None):
        try:
            soup = page.html
            if need_currency and not currency:
                currency = _html_currency(soup, ticker, parts.hostname)
            if need_times and times is None:
                body = _html_notice_body(soup, parts, exchange, upbit_notice_id, bithumb)
                if body is not None:
                    times = _trade_times(body, ticker, exchange, market, published_at)
        except NOTICE_ERRORS:
            pass
    if published_at and bithumb and (times is None or (need_currency and not currency)):
        try:
            title_currency, channel_times = _bithumb_fallback(parts.path, ticker, published_at if times is None else None)
            currency = currency or title_currency
            times = times or channel_times
        except NOTICE_ERRORS:
            pass
    if upbit_notice_id and ((need_times and times is None) or (need_currency and not currency)):
        try:
            fallback_currency, fallback_times = _upbit_fallback(page, ticker, need_times and times is None)
            currency = currency or fallback_currency
            times = times or fallback_times
        except (*NOTICE_ERRORS, KeyError):
            pass
    if exchange == "Binance" and published_at:
        times = binance_trade_time_updates(times, ticker, market, published_at, _download)
    return currency, times


def announcement_currency(url, ticker, exchange):
    """Read just the quote currency when called without a signal schedule lookup."""
    if _supported(url, exchange) and urlsplit(url).hostname == DETAIL_HOST:
        return newlistings_details(url, ticker, exchange)[1]
    return announcement_details(url, ticker, exchange, None, None)[0]
