import re
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import cache
from heapq import merge
from itertools import chain, islice
from urllib.parse import urlsplit

import requests
from bs4 import BeautifulSoup

from .announcement_currency import (
    DETAIL_HOST, announcement_details, announcement_urls, listing_details, resolve_announcement_url, revised_trade_times,
)
from .listing_currency import listing_currency
from .newlistings_detection import fill_newlistings_detection_times, load_newlistings_times
from .signal_charts import SignalCharts, SignalFeedError
from .signal_detection import CHART_EVENTS, fill_chart_detection_times, load_chart_times
from .sources.base import HTTP


FEEDS = {"Listing": "NewListingsFeed", "Delisting": "DelistingsFeed"}
DEFAULT_TICKER_LIMIT = "first_two"
CHART_INDEX_URL = "https://static.cryptolisting.ws/peaks.json"
NOTICES = {
    "added to Robinhood assets": ("Robinhood", "Listing", None),
    "live on Binance Alpha 2.0": ("Binance", "Listing", "Alpha"),
    "listed on Binance futures": ("Binance", "Listing", "Futures"),
    "listed on Binance spot": ("Binance", "Listing", "Spot"),
    "listed on Bithumb spot": ("Bithumb", "Listing", "Spot"),
    "listed on Coinbase spot": ("Coinbase", "Listing", "Spot"),
    "added to Coinbase roadmap": ("Coinbase", "Listing", "Roadmap"),
    "listed on Coinbase futures": ("Coinbase", "Listing", "Futures"),
    "listed on Coinbase International futures": ("Coinbase", "Listing", "Futures"),
    "delisted from Coinbase spot": ("Coinbase", "Delisting", "Spot"),
    "delisted from Coinbase futures": ("Coinbase", "Delisting", "Futures"),
    "delisted from Coinbase International futures": ("Coinbase", "Delisting", "Futures"),
    "delisted from Binance spot": ("Binance", "Delisting", "Spot"),
    "delisted from Binance futures": ("Binance", "Delisting", "Futures"),
    "delisted from Binance perps": ("Binance", "Delisting", "Futures"),
    "delisted from Bithumb spot": ("Bithumb", "Delisting", "Spot"),
    "delisted from Upbit spot": ("Upbit", "Delisting", "Spot"),
}
NON_UPBIT = "non-upbit"
SIGNAL_EXCHANGES = sorted({fields[0] for fields in NOTICES.values()} | {"Upbit"}) + [NON_UPBIT]
UPBIT = re.compile(r"listed on Upbit spot(?: \((?P<quotes>(?:KRW|BTC|USDT)(?:, *(?:KRW|BTC|USDT))*)\))?")
HEADLINE = re.compile(r"(\$[^\s,・]+(?:,[ \t]*\$[^\s,・]+)*)[ \t]+([^・]+?)[ \t]*・?")
# ECMAScript trimStart/trimEnd include the BOM and the Unicode space separators.
JS_WHITESPACE = (
    "\t\n\v\f\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
    + "".join(chr(c) for c in range(0x2000, 0x200B))
)


def _matches_exchange(venue, selection):
    if selection == NON_UPBIT:
        return venue != "Upbit"
    return selection is None or venue == selection


def _published_charts(http, exchange, action):
    try:
        index = http.get(CHART_INDEX_URL).json()
    except (requests.RequestException, ValueError) as exc:
        raise SignalFeedError("Could not load the CryptoListing.ws chart index. Try again.") from exc
    if not isinstance(index, dict) or any(not re.search(r"-\d{4}-\d{2}-\d{2}$", slug) for slug in index):
        raise SignalFeedError("CryptoListing.ws returned an invalid chart index. Try again.")
    charts = {}
    for kind in FEEDS:
        if action and action != kind:
            continue
        prefixes = tuple(event + "-" for (venue, _, event_action), event in CHART_EVENTS.items()
                         if event_action == kind and _matches_exchange(venue, exchange))
        matches = {slug for slug, peak in index.items() if peak and slug.startswith(prefixes)}
        if matches:
            charts[kind] = matches
    return charts


def _chart_slug(row):
    event = CHART_EVENTS.get((row["exchange"], row["market"], row["action"]))
    if not event:
        return None
    ticker = row["ticker"].lower()
    if not ticker.isascii():
        ticker = "u-" + ticker.encode("utf-8").hex()
    # _page normalizes the publication timestamp to UTC.
    return f"{event}-{ticker}-{row['timestamp'][:10]}"


def parse_signal(text, ticker_limit=DEFAULT_TICKER_LIMIT):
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
    tickers = list(dict.fromkeys(part.lstrip()[1:] for part in match[1].split(",")))
    for ticker in tickers:
        if (unicodedata.category(ticker[0])[0] not in "LN" or
                any(unicodedata.category(char)[0] not in "LMN" for char in ticker[1:])):
            return None
    exchange, action, market = fields
    quotes = None
    if upbit and upbit["quotes"]:
        quotes = ", ".join(dict.fromkeys(code.strip() for code in upbit["quotes"].split(",")))
    # Select positions in the original distinct headline before testing chart availability.
    if len(tickers) == 1 or ticker_limit == "all":
        positions = range(1, len(tickers) + 1)
    elif ticker_limit == "first_two":
        positions = (1, 2)
    elif ticker_limit <= len(tickers):
        positions = (ticker_limit,)
    else:
        return None
    coins = []
    for position in positions:
        ticker = tickers[position - 1]
        currency = quotes or listing_currency(body, ticker, [other for other in tickers if other != ticker])
        coins.append({"ticker": ticker, "currency": currency, "ticker_position": position})
    return {"ticker_count": len(tickers), "exchange": exchange, "action": action, "market": market,
            **coins[0], "_other_coins": coins[1:]}


def _page(content, exchange=None, action="Listing", ticker_limit=DEFAULT_TICKER_LIMIT):
    history = BeautifulSoup(content, "lxml", from_encoding="utf-8").select_one(".tgme_channel_history")
    if history is None:
        raise SignalFeedError("Telegram did not return the channel history.")
    messages = history.select(".tgme_widget_message")
    if not messages and not history.select_one(".tme_no_messages_found"):
        raise SignalFeedError("Telegram returned an unrecognized channel page.")
    rows = []
    for message in messages:
        identity = re.fullmatch(rf"{FEEDS[action]}/([1-9][0-9]*)", message.get("data-post", ""))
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
        fields = parse_signal(text, ticker_limit)
        if fields is None or fields["action"] != action or not _matches_exchange(fields["exchange"], exchange):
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
    urls = row.pop("_announcement_urls").copy()
    if row["action"] == "Delisting":
        # Trading start times apply only to listing announcements.
        row.update(detected_at=None, trade_times=None)
        return row
    ticker, exchange = row["ticker"], row["exchange"]
    market, published = row["market"], row["timestamp"]
    listing_url = row["newlistings_url"]
    listing = listing_details(listing_url, ticker, exchange, market, published) if listing_url else None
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


def _feed_signals(http, exchange, action, required_charts, first_page, ticker_limit, before=None, after=None, market=None):
    url = f"https://t.me/s/{FEEDS[action]}"
    # Candle Viewer can cover announcements older than the published index.
    first_chart_day = min(slug[-10:] for slug in required_charts) if required_charts else None
    seen = set()
    while True:
        params = {"before": before} if before else {}
        # Telegram caps public text search at roughly 22 matches, even with
        # before=. Use it for the first page, then walk regular channel history.
        if not before and exchange == "Coinbase":
            params["q"] = "Coinbase roadmap" if market else "Coinbase"
        try:
            response = http.get(url, params=params)
        except requests.Timeout as exc:
            raise SignalFeedError("Telegram timed out. Try again.") from exc
        except requests.RequestException as exc:
            if exc.response is not None and exc.response.status_code == 429:
                raise SignalFeedError("Telegram is rate limiting requests. Try again later.") from exc
            raise SignalFeedError("Could not retrieve the Telegram channel. Try again.") from exc
        batch, older = _page(response.content, exchange, action, ticker_limit)
        if not before and older:
            first_page[action.lower()] = older
        if older is not None and before is not None and older >= before:
            raise SignalFeedError("Telegram history pagination stopped advancing.")
        for row in sorted(batch, key=lambda row: row["id"], reverse=True):
            if after and row["id"] <= after:
                return
            if row["id"] in seen or (before is not None and row["id"] >= before):
                continue
            seen.add(row["id"])
            if first_chart_day and row["timestamp"][:10] < first_chart_day:
                return
            if market and row["market"] != market:
                continue
            others = row.pop("_other_coins")
            coins = [row, *({**row, **coin} for coin in others)]
            if required_charts is not None:
                coins = [coin for coin in coins if _chart_slug(coin) in required_charts]
            if coins:
                yield coins
        if older is None or (after and older <= after + 1):
            return
        before = older


def collect_signals(count, exchange=None, action=None, ticker_count=None, before_listing=None, before_delisting=None,
                    after_listing=None, after_delisting=None, cached_count=0, oldest=None, market=None, chart_dir=None,
                    ticker_limit=DEFAULT_TICKER_LIMIT, include_missing_charts=True):
    if type(count) is not int or count < 1:
        raise ValueError("Enter a positive whole number of signals.")
    if exchange is not None and exchange not in SIGNAL_EXCHANGES:
        raise ValueError("Choose a supported exchange.")
    if action is not None and (not isinstance(action, str) or action not in FEEDS):
        raise ValueError("Choose a supported signal type.")
    if ticker_count not in (None, "single", "multi"):
        raise ValueError("Choose a supported ticker count.")
    if ticker_limit not in ("first_two", "all") and (type(ticker_limit) is not int or ticker_limit < 1):
        raise ValueError("Choose a ticker position, 1 & 2, or All.")
    if type(include_missing_charts) is not bool:
        raise ValueError("Choose whether to include signals without CryptoListing.ws charts.")
    if market is not None and (market != "Roadmap" or exchange != "Coinbase"):
        raise ValueError("Choose Roadmap only for Coinbase.")
    before = {"Listing": before_listing, "Delisting": before_delisting}
    after = {"Listing": after_listing, "Delisting": after_delisting}
    for cursor in (*before.values(), *after.values()):
        if cursor is not None and (type(cursor) is not int or cursor < 1):
            raise ValueError("Invalid signal history cursor.")
    if type(cached_count) is not int or cached_count < 0:
        raise ValueError("Invalid cached signal count.")
    if cached_count and not any(after.values()):
        raise ValueError("Missing latest signal cursor.")
    if oldest is not None and (not isinstance(oldest, str) or not datetime.fromisoformat(oldest).tzinfo):
        raise ValueError("Invalid oldest signal timestamp.")

    def matching(feed):
        for coins in feed:
            if ticker_count is None or (coins[0]["ticker_count"] == 1) == (ticker_count == "single"):
                yield coins

    def published(coins):
        return datetime.fromisoformat(coins[0]["timestamp"])

    with HTTP() as http, SignalCharts(chart_dir) as viewer, ThreadPoolExecutor(max_workers=4) as pool:
        charts = {} if exchange == "Coinbase" else _published_charts(http, exchange, action)
        recent, history = [], []
        first_page = {}
        for kind in FEEDS:
            if (action and kind != action) or (market and kind != "Listing"):
                continue
            if not include_missing_charts and kind not in charts:
                continue
            matches = None if include_missing_charts else charts[kind]
            if after[kind]:
                fresh = _feed_signals(http, exchange, kind, matches, first_page, ticker_limit, after=after[kind], market=market)
                recent.extend(matching(fresh))
                # An after cursor alone requests only posts newer than the cache.
                if not before[kind]:
                    continue
            older = _feed_signals(http, exchange, kind, matches, first_page, ticker_limit, before[kind], market=market)
            if not after[kind] and cached_count and oldest:
                # The combined cache may contain no posts yet from this channel.
                boundary = datetime.fromisoformat(oldest)
                for coins in matching(older):
                    if published(coins) < boundary:
                        older = chain([coins], older)
                        break
                    recent.append(coins)
            history.append(matching(older))
        posts = []
        # Resolve chart anchors before generation, fetching each catalog at most once per lookup.
        newlistings_times = cache(load_newlistings_times)
        chart_times = cache(load_chart_times)

        def has_published_chart(row):
            return _chart_slug(row) in charts.get(row["action"], ())

        def append_matches(candidates, limit=None):
            # Count whole posts, even when only some of their coins have charts.
            while limit is None or len(posts) < limit:
                size = 4 if limit is None else min(4, limit - len(posts))
                batch = list(islice(candidates, size))
                if not batch:
                    break
                rows = list(pool.map(_fill_listing_details, chain.from_iterable(batch)))
                fill_newlistings_detection_times(rows, newlistings_times)
                fill_chart_detection_times(rows, chart_times)
                if include_missing_charts:
                    viewer.attach([row for row in rows if not has_published_chart(row)])
                for coins in batch:
                    usable = [row for row in coins if "chart_key" in row or has_published_chart(row)]
                    if usable:
                        posts.append(usable)

        append_matches(iter(sorted(recent, key=published, reverse=True)))
        append_matches(merge(*history, key=published, reverse=True), count - cached_count)
    rows = list(chain.from_iterable(posts))
    # A channel with no matches has no row ID to resume from. Recheck its
    # latest page next time without walking all the older pages again.
    for row in rows:
        first_page.pop(row["action"].lower(), None)
    return {"rows": rows, **({"empty_after": first_page} if first_page else {})}
