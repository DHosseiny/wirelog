import json
import re
from datetime import datetime, timedelta
from functools import lru_cache
from threading import Lock
from time import monotonic
from urllib.parse import parse_qs, urlencode, urlsplit

import requests
from bs4 import BeautifulSoup, ParserRejectedMarkup

from .listing_currency import listing_currency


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
    headers = {"Accept-Language": "ko"} if url.startswith(PAPER_NOTICES) else None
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


def _binance_text(node):
    if not isinstance(node, dict):
        return ""
    if node.get("node") == "text":
        return node.get("text", "")
    return "".join(_binance_text(child) for child in node.get("child", [])) + (
        "\n" if node.get("tag") in {"p", "li", "tr"} else "")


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


def _upbit_channel_post(notice_id):
    content = _download(f"https://t.me/s/upbit_news?q={notice_id}")
    soup = BeautifulSoup(content, "lxml", from_encoding="utf-8")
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
            return headline.removeprefix("[거래]").strip(), datetime.fromisoformat(published["datetime"])
    return None


@lru_cache(maxsize=16)
def _paper_upbit_page(page, minute):
    # Share the paginated index across rows while allowing new notices to appear.
    return _json(f"{PAPER_NOTICES}?exchange=UPBIT&page={page}&size=100")


def _archived_upbit_currency(notice_id, ticker):
    post = _upbit_channel_post(notice_id)
    if not post:
        return None
    title, posted_at = post
    currency = listing_currency(title, ticker)
    if currency:
        return currency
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
                return _market_table_currency(BeautifulSoup(article["content"], "lxml"), ticker)
        if index.get("last") or page + 1 >= index.get("totalPages", 0):
            return None
        page += 1


@lru_cache(maxsize=1)
def _bithumb_titles(minute):
    # Bithumb serves the latest 20 titles together. Share one snapshot across
    # simultaneous row lookups, and expire it for subsequent listings.
    notices = _json("https://feed-api.bithumb.com/v1/notices?count=20")
    if not isinstance(notices, list):
        return {}
    return {notice["pc_url"]: notice["title"] for notice in notices if isinstance(notice, dict)
            and isinstance(notice.get("pc_url"), str) and isinstance(notice.get("title"), str)}


def _bithumb_currency(path, ticker):
    notice_url = f"https://feed.bithumb.com{path}"
    with _BITHUMB_LOCK:
        title = _bithumb_titles(int(monotonic() // 60)).get(notice_url)
    currency = listing_currency(title, ticker)
    if currency:
        return currency

    # Bithumb also publishes historical notice titles and revisions on its official channel.
    notice_id = path.rsplit("/", 1)[1]
    content = _download(f"https://t.me/s/BithumbExchange?q={notice_id}")
    soup = BeautifulSoup(content, "lxml", from_encoding="utf-8")
    for message in reversed(soup.select(".tgme_widget_message_text")):
        if message.find("a", href=notice_url):
            return listing_currency(message.get_text(" ", strip=True), ticker)
    return None


def _text_currency(soup, selectors, ticker):
    for selector in selectors:
        element = soup.select_one(selector)
        if element is not None:
            text = element.get("content") if element.name == "meta" else element.get_text(" ", strip=True)
            currency = listing_currency(text or "", ticker)
            if currency:
                return currency
    return None


def newlistings_details(url, ticker, exchange):
    """Read the detection time and quoted announcement from the linked coin page."""
    if not _supported(url, exchange) or urlsplit(url).hostname != DETAIL_HOST:
        return None, None
    try:
        soup = BeautifulSoup(_download(url), "lxml", from_encoding="utf-8")
    except (requests.RequestException, ValueError, ParserRejectedMarkup):
        return None, None
    section = soup.select_one('section[aria-labelledby="h-announcement"]')
    if section is None:
        return None, None
    # Other links and times on this page refer to trading or unrelated markets.
    notice = section.select_one("a[href]")
    currency = None
    if notice and _supported(notice["href"], exchange):
        currency = listing_currency(notice.get_text(" ", strip=True), ticker)
    for stamp in section.select("p > time[datetime]"):
        if stamp.parent.get_text(" ", strip=True).startswith("Detected "):
            value = stamp["datetime"]
            try:
                if datetime.fromisoformat(value).tzinfo is not None:
                    return value, currency
            except ValueError:
                pass
    return None, currency


def _html_currency(content, ticker, host):
    soup = BeautifulSoup(content, "lxml", from_encoding="utf-8")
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


def _publisher_currency(parts, ticker, upbit_notice_id):
    if upbit_notice_id:
        data = _json(f"https://api-manager.upbit.com/api/v1/announcements/{upbit_notice_id}")
        if isinstance(data, dict) and isinstance(data.get("data"), dict):
            notice = data["data"]
            body = notice.get("body")
            if isinstance(body, str):
                currency = _market_table_currency(BeautifulSoup(body, "lxml"), ticker)
                if currency:
                    return currency
            return listing_currency(notice.get("title") or "", ticker)
    if parts.hostname == "feed.bithumb.com" and re.fullmatch(r"/notice/[0-9]+", parts.path):
        return _bithumb_currency(parts.path, ticker)
    if parts.hostname in EXCHANGE_HOSTS["Binance"] and "/support/announcement/" in parts.path:
        code = re.search(r"([0-9a-f]{32})/?$", parts.path, re.I)
        if code:
            data = _json("https://www.binance.com/bapi/composite/v1/public/cms/article/detail/query"
                         f"?articleCode={code[1]}")
            if isinstance(data, dict) and isinstance(data.get("data"), dict):
                article = data["data"]
                result = listing_currency(article.get("title") or "", ticker)
                if result:
                    return result
                body = article.get("body")
                if isinstance(body, str) and body.lstrip().startswith("{"):
                    body = json.loads(body)
                if isinstance(body, dict):
                    body = _binance_text(body)
                if isinstance(body, str):
                    soup = BeautifulSoup(body, "lxml")
                    return _market_table_currency(soup, ticker) or listing_currency(soup.get_text(" ", strip=True), ticker)
    if parts.hostname in {"x.com", "twitter.com"}:
        query = urlencode({"url": f"https://x.com{parts.path}", "omit_script": "true"})
        data = _json(f"https://publish.x.com/oembed?{query}")
        if isinstance(data, dict) and isinstance(data.get("html"), str):
            tweet = BeautifulSoup(data["html"], "lxml").select_one("blockquote p")
            return listing_currency(tweet.get_text(" ", strip=True), ticker) if tweet else None
    return None


def announcement_currency(url, ticker, exchange):
    """Read the quote currency for the row's first ticker, when published."""
    if not _supported(url, exchange):
        return None
    parts = urlsplit(url)
    if parts.hostname == DETAIL_HOST:
        return newlistings_details(url, ticker, exchange)[1]
    upbit_notice_id = _upbit_notice_id(parts)
    try:
        currency = _publisher_currency(parts, ticker, upbit_notice_id)
    except (requests.RequestException, ValueError, TypeError, RecursionError, ParserRejectedMarkup):
        currency = None
    if currency:
        return currency
    try:
        currency = _html_currency(_download(url), ticker, parts.hostname)
    except (requests.RequestException, ValueError, ParserRejectedMarkup):
        currency = None
    if not currency and upbit_notice_id:
        try:
            return _archived_upbit_currency(upbit_notice_id, ticker)
        except (requests.RequestException, KeyError, TypeError, ValueError, ParserRejectedMarkup):
            return None
    return currency
