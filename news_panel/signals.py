import re
import unicodedata
from datetime import datetime, timezone

import requests
from bs4 import BeautifulSoup

from .sources.base import HTTP


FEED_URL = "https://t.me/s/NewListingsFeed"
NOTICES = {
    "added to Robinhood assets": ("Robinhood", "Listing", None),
    "live on Binance Alpha 2.0": ("Binance", "Listing", "Alpha"),
    "listed on Binance futures": ("Binance", "Listing", "Futures"),
    "listed on Binance spot": ("Binance", "Listing", "Spot"),
    "listed on Bithumb spot": ("Bithumb", "Listing", "Spot"),
    "listed on Coinbase spot": ("Coinbase", "Listing", "Spot"),
    "added to Coinbase roadmap": ("Coinbase", "Listing (roadmap)", None),
}
UPBIT = re.compile(r"listed on Upbit spot(?: \((?:KRW|BTC|USDT)(?:, *(?:KRW|BTC|USDT))*\))?")
HEADLINE = re.compile(r"(\$[^\s,・]+(?:,[ \t]*\$[^\s,・]+)*)[ \t]+([^・]+?)[ \t]*・?")
POST_ID = re.compile(r"NewListingsFeed/([1-9][0-9]*)")
# ECMAScript trimStart/trimEnd include the BOM and the Unicode space separators.
JS_WHITESPACE = (
    "\t\n\v\f\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
    + "".join(chr(c) for c in range(0x2000, 0x200B))
)


class SignalFeedError(RuntimeError):
    """The public Telegram channel could not supply a valid page of messages."""


def parse_signal(text):
    # Match the trading bot's case-sensitive, first-line grammar. A ticker can
    # contain combining marks after its first Unicode letter or number.
    headline = text.lstrip(JS_WHITESPACE).partition("\n")[0].rstrip(JS_WHITESPACE)
    match = HEADLINE.fullmatch(headline)
    if not match:
        return None
    notice = match[2]
    fields = NOTICES.get(notice)
    if UPBIT.fullmatch(notice):
        fields = ("Upbit", "Listing", "Spot")
    if fields is None:
        return None
    tickers = [part.lstrip()[1:] for part in match[1].split(",")]
    for ticker in tickers:
        if (unicodedata.category(ticker[0])[0] not in "LN" or
                any(unicodedata.category(char)[0] not in "LMN" for char in ticker[1:])):
            return None
    exchange, action, market = fields
    return {"ticker": tickers[0], "exchange": exchange, "action": action, "market": market}


def _page(content):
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
        if fields is None:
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
        rows.append({"id": int(identity[1]), "text": text, "timestamp": utc, **fields})
    more = history.select_one(".tme_messages_more:not([data-after])")
    if more is None:
        return rows, None
    cursor = more.get("data-before", "")
    if not re.fullmatch(r"[1-9][0-9]*", cursor):
        raise SignalFeedError("Telegram returned an invalid history cursor.")
    return rows, int(cursor)


def collect_signals(count):
    if type(count) is not int or count < 1:
        raise ValueError("Enter a positive whole number of signals.")
    rows = []
    seen = set()
    before = None
    with HTTP() as http:
        while len(rows) < count:
            try:
                response = http.get(FEED_URL, params={"before": before} if before else {})
            except requests.Timeout as exc:
                raise SignalFeedError("Telegram timed out. Try again.") from exc
            except requests.RequestException as exc:
                if exc.response is not None and exc.response.status_code == 429:
                    raise SignalFeedError("Telegram is rate limiting requests. Try again later.") from exc
                raise SignalFeedError("Could not retrieve the Telegram channel. Try again.") from exc
            batch, older = _page(response.content)
            if older is not None and before is not None and older >= before:
                raise SignalFeedError("Telegram history pagination stopped advancing.")
            for row in sorted(batch, key=lambda row: row["id"], reverse=True):
                if row["id"] in seen or (before is not None and row["id"] >= before):
                    continue
                rows.append(row)
                seen.add(row["id"])
                if len(rows) == count:
                    break
            if older is None:
                break
            before = older
    return {"rows": rows}
