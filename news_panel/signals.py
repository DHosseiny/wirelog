import re
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import cache
from heapq import merge
from itertools import chain, groupby, islice
from operator import itemgetter
from urllib.parse import urlsplit

import requests
from bs4 import BeautifulSoup

from .announcement_currency import (
    DETAIL_HOST, announcement_details, announcement_urls, listing_details, resolve_announcement, revised_trade_times,
)
from .announcement_time import reuse_announcement_times
from .coin_listing import coin_listing_headline
from .listing_currency import listing_currency
from .newlistings_detection import fill_newlistings_detection_times, load_newlistings_times
from .signal_charts import SignalCharts, SignalFeedError, coin_listing_start
from .signal_detection import CHART_EVENTS, fill_chart_detection_times, load_chart_times
from .sources.base import HTTP


FEEDS = {"Listing": "NewListingsFeed", "Delisting": "DelistingsFeed"}
COIN_LISTING = "coin_listing"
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


def _chart_slug(row, day=None):
    event = CHART_EVENTS.get((row["exchange"], row["market"], row["action"]))
    if not event:
        return None
    ticker = row["ticker"].lower()
    if not ticker.isascii():
        ticker = "u-" + ticker.encode("utf-8").hex()
    day = day or row.get("chart_day") or row["timestamp"][:10]
    return f"{event}-{ticker}-{day}"


def _ticker_positions(count, ticker_limit):
    # Positions refer to the distinct headline tickers, before chart filtering.
    if count == 1 or ticker_limit == "all":
        return range(1, count + 1)
    if ticker_limit == "first_two":
        return (1, 2)
    return (ticker_limit,) if ticker_limit <= count else ()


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
    positions = _ticker_positions(len(tickers), ticker_limit)
    if not positions:
        return None
    coins = []
    for position in positions:
        ticker = tickers[position - 1]
        currency = quotes or listing_currency(body, ticker, [other for other in tickers if other != ticker])
        coins.append({"ticker": ticker, "currency": currency, "ticker_position": position})
    return {"ticker_count": len(tickers), "exchange": exchange, "action": action, "market": market,
            **coins[0], "_other_coins": coins[1:]}


def _published(message):
    published = message.select_one(".tgme_widget_message_date time[datetime]")
    try:
        if published is None:
            raise ValueError
        timestamp = datetime.fromisoformat(published["datetime"].replace("Z", "+00:00"))
        if timestamp.tzinfo is None:
            raise ValueError
        return timestamp.astimezone(timezone.utc)
    except (OverflowError, ValueError) as exc:
        raise SignalFeedError("Telegram returned an invalid message timestamp.") from exc


def _page(content, exchange=None, action="Listing", ticker_limit=DEFAULT_TICKER_LIMIT, channel=None):
    channel = channel or FEEDS[action]
    history = BeautifulSoup(content, "lxml", from_encoding="utf-8").select_one(".tgme_channel_history")
    if history is None:
        raise SignalFeedError("Telegram did not return the channel history.")
    messages = history.select(".tgme_widget_message")
    if not messages and not history.select_one(".tme_no_messages_found"):
        raise SignalFeedError("Telegram returned an unrecognized channel page.")
    rows = []
    oldest = None
    for message in messages:
        identity = re.fullmatch(rf"{channel}/([1-9][0-9]*)", message.get("data-post", ""))
        if not identity:
            raise SignalFeedError("Telegram returned an invalid channel message ID.")
        published = _published(message)
        if oldest is None or published < oldest:
            oldest = published
        body = message.select_one(".tgme_widget_message_text")
        if body is None:
            continue
        for br in body.find_all("br"):
            br.replace_with("\n")
        for image in body.find_all("img", alt=True):
            image.replace_with(image["alt"])
        text = body.get_text()
        headline = coin_listing_headline(text) if channel == COIN_LISTING else text
        fields = parse_signal(headline, ticker_limit)
        if fields is None or (action and fields["action"] != action) or not _matches_exchange(fields["exchange"], exchange):
            continue
        utc = published.isoformat().replace("+00:00", "Z")
        links = (anchor["href"].replace("&amp;", "&") for anchor in body.select("a[href]"))
        urls = announcement_urls(links, fields["exchange"])
        listing = next((url for url in urls if urlsplit(url).hostname == DETAIL_HOST), None)
        row = {"id": int(identity[1]), "channel": channel, "text": text, "timestamp": utc,
               "announcement_url": urls[0] if urls else None,
               "newlistings_url": listing,
               "_announcement_urls": [url for url in urls if urlsplit(url).hostname != DETAIL_HOST], **fields}
        rows.append(row)
    more = history.select_one(".tme_messages_more:not([data-after])")
    if more is None:
        return rows, None, oldest
    cursor = more.get("data-before", "")
    if not re.fullmatch(r"[1-9][0-9]*", cursor):
        raise SignalFeedError("Telegram returned an invalid history cursor.")
    return rows, int(cursor), oldest


def _linked_listing(row):
    return listing_details(row["newlistings_url"], row["ticker"], row["exchange"], row["market"], row["timestamp"])


def _fill_listing_details(row, pages):
    urls = row.pop("_announcement_urls").copy()
    ticker, exchange = row["ticker"], row["exchange"]
    market, published = row["market"], row["timestamp"]
    coin_listing = row["channel"] == COIN_LISTING
    delisting = row["action"] == "Delisting"
    if coin_listing:
        # Telegram remains the sorting/cursor timestamp. A later notice, edit,
        # schedule or independent feed detection must never delay entry.
        row.setdefault("announcement_at", None)
    if delisting and not coin_listing:
        row.update(detected_at=None, trade_times=None)
        return row
    listing = _linked_listing(row) if row["newlistings_url"] and not delisting else None
    if listing and listing.notice_url and listing.notice_url not in urls:
        urls.append(listing.notice_url)
    row["detected_at"] = listing.detected_at if listing else None
    times = None
    for index, source in enumerate(urls):
        # A catalog URL can resolve differently for each ticker in the post.
        key = (source, ticker if "/support/announcement/list/" in source else None)
        if key not in pages:
            pages[key] = resolve_announcement(source, ticker, exchange, market, None if delisting else published)
        page = pages[key]
        url = page.url
        if index == 0:
            row["announcement_url"] = url
        if not delisting:
            currency, schedule = announcement_details(url, ticker, exchange, market, published,
                                                      need_currency=not row["currency"], page=page)
            row["currency"] = row["currency"] or currency
            times = times or schedule
        if coin_listing and not row["announcement_at"] and page.published_at:
            row["announcement_at"] = page.published_at
            row["announcement_url"] = url
        complete = delisting or (times is not None and row["currency"])
        if complete and (not coin_listing or row["announcement_at"]):
            break
    if listing:
        row["currency"] = row["currency"] or listing.currency
        if times is None and listing.postponed:
            times = {"current": [], "previous": []}
        times = revised_trade_times(listing.trade_times, times)
    row["trade_times"] = times
    return row


def _fill_post(coins):
    # All tickers in a post share a copy of the publisher's response, but can
    # have different markets and trading schedules.
    pages = {}
    return [_fill_listing_details(row, pages) for row in coins if "_announcement_urls" in row]


def _enrich_posts(batch, listing_links, detections, pool):
    pending = []
    linked = []
    for row in chain.from_iterable(batch):
        fresh = "_announcement_urls" in row
        url = listing_links.get(_event_key(row))
        if url and (fresh or url != row["newlistings_url"]):
            linked.append((row, url, fresh))

    # Currency and trading schedules belong to the winning post. Detection is
    # shared by all tickers on a feed page, including those won by another post.
    for row in chain.from_iterable(pool.map(_fill_post, batch)):
        pending.append(row)
        url = row["newlistings_url"]
        if url and row["action"] == "Listing":
            # Each ticker has its own schedule lookup. A failed one must not
            # erase a detection already read from the same announcement.
            if url not in detections or not detections[url]:
                detections[url] = row["detected_at"]

    missing = {}
    for row, url, _ in linked:
        row["newlistings_url"] = url
        if url not in detections:
            missing[url] = row
    for url, details in zip(missing, pool.map(_linked_listing, missing.values()), strict=True):
        detections[url] = details.detected_at
    for row, url, fresh in linked:
        if detections[url]:
            row["detected_at"] = detections[url]
            if not fresh:
                row.pop("detected_source", None)
                if row["channel"] == COIN_LISTING:
                    # The detected time is context only for this channel.
                    continue
                # Older pages can reveal a link after a fallback chart was generated.
                row.pop("chart_key", None)
                row.pop("chart_pending", None)
                pending.append(row)
    return pending


def _feed_signals(http, channel, exchange, action, required_charts, resume_after, ticker_limit, listing_links,
                  before=None, after=None, market=None, ticker_count=None):
    url = f"https://t.me/s/{channel}"
    source = COIN_LISTING if channel == COIN_LISTING else action.lower()
    # Candle Viewer can cover announcements older than the published index.
    first_chart_day = min(slug[-10:] for slug in required_charts) if required_charts else None
    # An announcement and its Telegram copy can straddle UTC midnight. Until
    # the notice is read, allow exact event/ticker candidates from other days.
    possible_charts = {slug[:-11] for slug in required_charts} if required_charts and channel == COIN_LISTING else set()

    def candidate(coin):
        slug = _chart_slug(coin)
        return slug in required_charts or (slug and coin["_announcement_urls"] and slug[:-11] in possible_charts)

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
        batch, older, oldest = _page(response.content, exchange, action, "all", channel)
        if not before and older:
            resume_after.setdefault(source, older)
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
            # A different post can win the event or name this ticker at a different
            # position. Retain the feed's link independently of display filters.
            if channel == FEEDS["Listing"] and row["newlistings_url"]:
                for coin in coins:
                    listing_links[_event_key(coin)] = coin["newlistings_url"]
            if ticker_count and (row["ticker_count"] == 1) != (ticker_count == "single"):
                continue
            coins = [coins[i - 1] for i in _ticker_positions(len(coins), ticker_limit)]
            if required_charts is not None:
                coins = [coin for coin in coins if candidate(coin)]
            if coins:
                # Even a losing copy has been checked. Its channel must not
                # reintroduce it as a new signal on the next refresh.
                resume_after[source] = max(resume_after.get(source, 0), row["id"])
                yield datetime.fromisoformat(row["timestamp"]), coins
        if older is None or (after and older <= after + 1):
            return
        # A sparse channel can go many pages without a match. Let the merge
        # finish newer days without searching this channel's entire history.
        if oldest:
            if first_chart_day and oldest.date().isoformat() < first_chart_day:
                return
            yield oldest, []
        before = older


def saved_signal_timestamp(row):
    """Validate a saved retry row without changing its chart identity or display fields."""
    if (not isinstance(row, dict) or type(row.get("id")) is not int or row["id"] < 1
            or row.get("action") not in ("Listing", "Delisting") or "market" not in row or not row.get("ticker")
            or type(row.get("lbank_chart_pending", False)) is not bool
            or any(row.get(key) is not None and not isinstance(row[key], str)
                   for key in ("market", "announcement_url", "chart_key", "published_chart_key"))
            or any(not isinstance(row.get(key), str) for key in ("ticker", "exchange", "timestamp"))):
        raise ValueError("Invalid saved signal row.")
    stamp = datetime.fromisoformat(row["timestamp"])
    anchors = (row.get(key) for key in ("announcement_at", "detected_at", "start_at"))
    if not stamp.tzinfo or any(value is not None and (
            not isinstance(value, str) or not datetime.fromisoformat(value).tzinfo) for value in anchors):
        raise ValueError("Invalid saved signal timestamp.")
    return stamp


def _event_key(row):
    ticker = unicodedata.normalize("NFC", row["ticker"].lower())
    return row["exchange"], ticker, row["action"], row["market"], row["timestamp"][:10]


def _earliest_posts(entries):
    # Telegram IDs are local to a channel. Prefer the dedicated feed on a
    # timestamp tie, then the smaller ID within the same channel.
    winners = {}
    posts = [(stamp, coins) for stamp, coins in entries if coins]
    for published, coins in posts:
        first = coins[0]
        priority = (published, first["channel"] == COIN_LISTING, first["id"])
        for row in coins:
            key = _event_key(row)
            if key not in winners or priority < winners[key][0]:
                winners[key] = priority, row

    def newest_first(entry):
        stamp, coins = entry
        row = coins[0]
        return stamp, row["action"] == "Listing", row["channel"] != COIN_LISTING, row["id"]

    for _, coins in sorted(posts, key=newest_first, reverse=True):
        retained = [row for row in coins if winners[_event_key(row)][1] is row]
        if retained:
            yield retained


def _history_posts(feeds):
    # Finish each UTC day, including page boundaries, before counting posts.
    # A slightly earlier copy can change which posts make the cutoff.
    history = merge(*feeds, key=itemgetter(0), reverse=True)
    for _, entries in groupby(history, key=lambda entry: entry[0].date()):
        yield from _earliest_posts(entries)


def collect_signals(count, exchange=None, action=None, ticker_count=None, before_listing=None, before_delisting=None,
                    after_listing=None, after_delisting=None, cached_count=0, oldest=None, market=None, chart_dir=None,
                    ticker_limit=DEFAULT_TICKER_LIMIT, include_missing_charts=True,
                    before_coin_listing=None, after_coin_listing=None, lbank_through_ms=None, *, defer_lbank=None):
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
    before = {FEEDS["Listing"]: before_listing, FEEDS["Delisting"]: before_delisting, COIN_LISTING: before_coin_listing}
    after = {FEEDS["Listing"]: after_listing, FEEDS["Delisting"]: after_delisting, COIN_LISTING: after_coin_listing}
    for cursor in (*before.values(), *after.values()):
        if cursor is not None and (type(cursor) is not int or cursor < 1):
            raise ValueError("Invalid signal history cursor.")
    if type(cached_count) is not int or cached_count < 0:
        raise ValueError("Invalid cached signal count.")
    if cached_count and not any(after.values()):
        raise ValueError("Missing latest signal cursor.")
    if oldest is not None and (not isinstance(oldest, str) or not datetime.fromisoformat(oldest).tzinfo):
        raise ValueError("Invalid oldest signal timestamp.")

    with (HTTP() as http, SignalCharts(chart_dir, lbank_through_ms=lbank_through_ms) as viewer,
          ThreadPoolExecutor(max_workers=4) as pool):
        charts = {} if exchange == "Coinbase" else _published_charts(http, exchange, action)
        recent, history = [], []
        listing_links, detections = {}, {}
        resume_after = {name: cursor for name, cursor in (
            ("listing", after_listing), ("delisting", after_delisting), (COIN_LISTING, after_coin_listing)
        ) if cursor}
        feeds = {channel: kind for kind, channel in FEEDS.items()
                 if (not action or kind == action) and (not market or kind == "Listing")
                 and (include_missing_charts or kind in charts)}
        if feeds:
            # The mixed channel has one history and one cursor for both actions.
            feeds[COIN_LISTING] = action
        for channel, kind in feeds.items():
            matches = None if include_missing_charts else (charts[kind] if kind else set().union(*charts.values()))
            args = http, channel, exchange, kind, matches, resume_after, ticker_limit, listing_links
            if after[channel]:
                fresh = _feed_signals(*args, after=after[channel], market=market, ticker_count=ticker_count)
                recent.extend(fresh)
                # An after cursor alone requests only posts newer than the cache.
                if not before[channel]:
                    continue
            older = _feed_signals(*args, before=before[channel], market=market, ticker_count=ticker_count)
            if not after[channel] and cached_count and oldest:
                # The combined cache may contain no posts yet from this channel.
                boundary = datetime.fromisoformat(oldest)
                for entry in older:
                    if entry[0] < boundary:
                        older = chain([entry], older)
                        break
                    recent.append(entry)
            history.append(older)
        posts = []
        # Resolve chart anchors before generation, fetching each catalog at most once per lookup.
        newlistings_times = cache(load_newlistings_times)
        chart_times = cache(load_chart_times)
        published_info = cache(viewer.published_info)

        def has_published_chart(row):
            return _chart_slug(row) in charts.get(row["action"], ())

        def append_matches(candidates, limit=None):
            # Count whole posts, even when only some of their coins have charts.
            while limit is None or len(posts) < limit:
                size = 4 if limit is None else min(4, limit - len(posts))
                batch = list(islice(candidates, size))
                if not batch:
                    break
                rows = _enrich_posts(batch, listing_links, detections, pool)
                reuse_announcement_times(rows, viewer.directory if chart_dir else None)
                for row in rows:
                    if row["channel"] != COIN_LISTING:
                        continue
                    row["start_at"] = coin_listing_start(row)
                    if row["start_at"][:10] != row["timestamp"][:10]:
                        day = row["start_at"][:10]
                        if _chart_slug(row, day) in charts.get(row["action"], ()):
                            row["chart_day"] = day
                fill_newlistings_detection_times(rows, newlistings_times)
                fill_chart_detection_times(rows, chart_times)
                published = {_chart_slug(row): row["ticker"] for row in chain.from_iterable(batch)
                             if has_published_chart(row)}
                histories = pool.map(published_info, published, published.values())
                usable_slugs = {slug: (detected, key) for slug, (skip, detected, key) in zip(published, histories)
                                if not skip}
                if include_missing_charts:
                    viewer.attach([row for row in rows if not has_published_chart(row)])
                for coins in batch:
                    usable = [row for row in coins if "chart_key" in row or _chart_slug(row) in usable_slugs]
                    for row in usable:
                        if "chart_key" in row:
                            continue
                        detected, key = usable_slugs[_chart_slug(row)]
                        if key:
                            row["published_chart_key"] = key
                        else:
                            row["chart_pending"] = True
                        if detected and row["channel"] != COIN_LISTING and not row["detected_at"]:
                            row.update(detected_at=detected, detected_source="CryptoListing.ws")
                    if usable:
                        posts.append(usable)

        fresh = list(_earliest_posts(recent))
        target = count - cached_count
        if len(fresh) >= target:
            append_matches(iter(fresh))
        if len(posts) < target:
            # One channel's fresh reports can overlap another's older pages.
            # When the gap already requires older pages, resolve those events together
            # before fetching their details or generating any charts.
            history.append([(datetime.fromisoformat(coins[0]["timestamp"]), coins) for coins in fresh])
            posts.clear()
            append_matches(_history_posts(history), target)
        rows = list(chain.from_iterable(posts))
        if defer_lbank is None:
            viewer.attach_lbank(rows)
        else:
            viewer.attach_lbank(rows, defer=defer_lbank)
    result = {"rows": rows}
    if resume_after:
        result["resume_after" if rows else "empty_after"] = resume_after
    return result
