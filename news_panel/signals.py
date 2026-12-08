import re
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import urlsplit

import requests
from bs4 import BeautifulSoup

from .announcement_currency import (
    DETAIL_HOST, announcement_details, announcement_urls, listing_details, resolve_announcement_url, revised_trade_times,
)
from .listing_currency import listing_currency
from .sources.base import HTTP


FEED_URL = "https://t.me/s/NewListingsFeed"
CHART_INDEX_URL = "https://static.cryptolisting.ws/peaks.json"
# Event prefixes accepted by the embedded CryptoListing.ws chart.
CHART_EVENTS = {
    ("Binance", "Spot"): "binance-spot-listing",
    ("Binance", "Futures"): "binance-futures-listing",
    ("Bithumb", "Spot"): "bithumb-spot-listing",
    ("Upbit", "Spot"): "upbit-spot-listing",
    ("Robinhood", None): "robinhood-wallet-listing",
}
NOTICES = {
    "added to Robinhood assets": ("Robinhood", "Listing", None),
    "live on Binance Alpha 2.0": ("Binance", "Listing", "Alpha"),
    "listed on Binance futures": ("Binance", "Listing", "Futures"),
    "listed on Binance spot": ("Binance", "Listing", "Spot"),
    "listed on Bithumb spot": ("Bithumb", "Listing", "Spot"),
    "listed on Coinbase spot": ("Coinbase", "Listing", "Spot"),
    "added to Coinbase roadmap": ("Coinbase", "Listing (roadmap)", None),
}
SIGNAL_EXCHANGES = sorted({fields[0] for fields in NOTICES.values()} | {"Upbit"})
UPBIT = re.compile(r"listed on Upbit spot(?: \((?P<quotes>(?:KRW|BTC|USDT)(?:, *(?:KRW|BTC|USDT))*)\))?")
HEADLINE = re.compile(r"(\$[^\s,・]+(?:,[ \t]*\$[^\s,・]+)*)[ \t]+([^・]+?)[ \t]*・?")
POST_ID = re.compile(r"NewListingsFeed/([1-9][0-9]*)")
# ECMAScript trimStart/trimEnd include the BOM and the Unicode space separators.
JS_WHITESPACE = (
    "\t\n\v\f\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
    + "".join(chr(c) for c in range(0x2000, 0x200B))
)


class SignalFeedError(RuntimeError):
    """An upstream source could not supply the data needed for a signal lookup."""


def _published_charts(http, exchange):
    try:
        index = http.get(CHART_INDEX_URL).json()
    except (requests.RequestException, ValueError) as exc:
        raise SignalFeedError("Could not load the CryptoListing.ws chart index. Try again.") from exc
    if not isinstance(index, dict) or any(not re.search(r"-\d{4}-\d{2}-\d{2}$", slug) for slug in index):
        raise SignalFeedError("CryptoListing.ws returned an invalid chart index. Try again.")
    prefixes = tuple(event + "-" for (venue, _), event in CHART_EVENTS.items() if not exchange or venue == exchange)
    return {slug for slug, peak in index.items() if peak and slug.startswith(prefixes)}


def _chart_slug(row):
    event = CHART_EVENTS.get((row["exchange"], row["market"]))
    if row["action"] != "Listing" or not event:
        return None
    ticker = row["ticker"].lower()
    if not ticker.isascii():
        ticker = "u-" + ticker.encode("utf-8").hex()
    # _page normalizes the publication timestamp to UTC.
    return f"{event}-{ticker}-{row['timestamp'][:10]}"


def parse_signal(text):
    # Match the trading bot's case-sensitive, first-line grammar. A ticker can
    # contain combining marks after its first Unicode letter or number.
    headline, _, body = text.lstrip(JS_WHITESPACE).partition("\n")
    match = HEADLINE.fullmatch(headline.rstrip(JS_WHITESPACE))
    if not match:
        return None
    notice = match[2]
    fields = NOTICES.get(notice)
    upbit = UPBIT.fullmatch(notice)
    if upbit:
        fields = ("Upbit", "Listing", "Spot")
    if fields is None:
        return None
    tickers = [part.lstrip()[1:] for part in match[1].split(",")]
    for ticker in tickers:
        if (unicodedata.category(ticker[0])[0] not in "LN" or
                any(unicodedata.category(char)[0] not in "LMN" for char in ticker[1:])):
            return None
    exchange, action, market = fields
    if upbit and upbit["quotes"]:
        currency = ", ".join(dict.fromkeys(code.strip() for code in upbit["quotes"].split(",")))
    else:
        currency = listing_currency(body, tickers[0], tickers[1:])
    return {"ticker": tickers[0], "exchange": exchange, "action": action, "market": market, "currency": currency}


def _page(content, exchange=None):
    history = BeautifulSoup(content, "lxml", from_encoding="utf-8").select_one(".tgme_channel_history")
    if history is None:
        raise SignalFeedError("Telegram did not return the channel history.")
    messages = history.select(".tgme_widget_message")
    if not messages and not history.select_one(".tme_no_messages_found"):
        raise SignalFeedError("Telegram returned an unrecognized channel page.")
    rows = []
    for message in messages:
        identity = POST_ID.fullmatch(message.get("data-post", ""))
        if not identity:
            raise SignalFeedError("Telegram returned an invalid channel message ID.")
        body = message.select_one(".tgme_widget_message_text")
        if body is None:
            continue
        for br in body.find_all("br"):
            br.replace_with("\n")
        for image in body.find_all("img", alt=True):
            image.replace_with(image["alt"])
        text = body.get_text()
        fields = parse_signal(text)
        if fields is None or (exchange is not None and fields["exchange"] != exchange):
            continue
        published = message.select_one(".tgme_widget_message_date time[datetime]")
        try:
            if published is None:
                raise ValueError
            timestamp = datetime.fromisoformat(published["datetime"].replace("Z", "+00:00"))
            if timestamp.tzinfo is None:
                raise ValueError
            utc = timestamp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        except (OverflowError, ValueError) as exc:
            raise SignalFeedError("Telegram returned an invalid message timestamp.") from exc
        links = (anchor["href"] for anchor in body.select("a[href]"))
        urls = announcement_urls(links, fields["exchange"])
        listing = next((url for url in urls if urlsplit(url).hostname == DETAIL_HOST), None)
        row = {"id": int(identity[1]), "text": text, "timestamp": utc,
               "announcement_url": urls[0] if urls else None,
               "newlistings_url": listing, "_announcement_urls": [url for url in urls if url != listing], **fields}
        rows.append(row)
    more = history.select_one(".tme_messages_more:not([data-after])")
    if more is None:
        return rows, None
    cursor = more.get("data-before", "")
    if not re.fullmatch(r"[1-9][0-9]*", cursor):
        raise SignalFeedError("Telegram returned an invalid history cursor.")
    return rows, int(cursor)


def _fill_listing_details(row):
    ticker, exchange = row["ticker"], row["exchange"]
    market, published = row["market"], row["timestamp"]
    listing_url = row["newlistings_url"]
    listing = listing_details(listing_url, ticker, exchange, market, published) if listing_url else None
    urls = row.pop("_announcement_urls")
    if listing and listing.notice_url and listing.notice_url not in urls:
        urls.append(listing.notice_url)
    row["detected_at"] = listing.detected_at if listing else None
    times = None
    for index, source in enumerate(urls):
        url = resolve_announcement_url(source, ticker, exchange, market, published)
        if index == 0:
            row["announcement_url"] = url
        currency, schedule = announcement_details(url, ticker, exchange, market, published,
                                                  need_currency=not row["currency"])
        row["currency"] = row["currency"] or currency
        times = times or schedule
        if times is not None and row["currency"]:
            break
    if listing:
        row["currency"] = row["currency"] or listing.currency
        if times is None and listing.postponed:
            times = {"current": [], "previous": []}
        times = revised_trade_times(listing.trade_times, times)
    row["trade_times"] = times
    return row


def collect_signals(count, exchange=None):
    if type(count) is not int or count < 1:
        raise ValueError("Enter a positive whole number of signals.")
    if exchange is not None and exchange not in SIGNAL_EXCHANGES:
        raise ValueError("Choose a supported exchange.")
    rows = []
    seen = set()
    before = None
    with HTTP() as http:
        charts = _published_charts(http, exchange)
        if not charts:
            return {"rows": []}
        first_chart_day = min(slug[-10:] for slug in charts)
        while len(rows) < count:
            try:
                response = http.get(FEED_URL, params={"before": before} if before else {})
            except requests.Timeout as exc:
                raise SignalFeedError("Telegram timed out. Try again.") from exc
            except requests.RequestException as exc:
                if exc.response is not None and exc.response.status_code == 429:
                    raise SignalFeedError("Telegram is rate limiting requests. Try again later.") from exc
                raise SignalFeedError("Could not retrieve the Telegram channel. Try again.") from exc
            batch, older = _page(response.content, exchange)
            if older is not None and before is not None and older >= before:
                raise SignalFeedError("Telegram history pagination stopped advancing.")
            for row in sorted(batch, key=lambda row: row["id"], reverse=True):
                if row["id"] in seen or (before is not None and row["id"] >= before):
                    continue
                seen.add(row["id"])
                if row["timestamp"][:10] < first_chart_day:
                    older = None
                    break
                if _chart_slug(row) not in charts:
                    continue
                rows.append(row)
                if len(rows) == count:
                    break
            if older is None:
                break
            before = older
    with ThreadPoolExecutor(max_workers=4) as pool:
        return {"rows": list(pool.map(_fill_listing_details, rows))}
