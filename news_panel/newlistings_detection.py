import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from urllib.parse import urljoin, urlsplit

import requests
from bs4 import BeautifulSoup, ParserRejectedMarkup

from .coin_listing import coin_listing_headline
from .sources.base import HTTP


UPBIT_CATALOG = "https://newlistings.pro/upbit-websocket-listings"
RECORD = re.compile(
    r"(\$[^\s,·]+(?:,\s*\$[^\s,·]+)*)\s*·\s*"
    r"(?:KRW|BTC|USDT)(?:(?:,\s*| and )(?:KRW|BTC|USDT))*\s*·\s*"
    r"detected (\d{2}:\d{2}:\d{2}\.\d{6}) UTC"
)


def _catalog_times(content):
    times = defaultdict(set)
    soup = BeautifulSoup(content, "lxml", from_encoding="utf-8")
    for link in soup.select("li a[href]"):
        record = RECORD.fullmatch(link.get_text(" ", strip=True))
        if not record:
            continue
        date = re.match(r"([A-Z][a-z]{2} \d{1,2}, \d{4})\b", link.find_parent("li").get_text(" ", strip=True))
        if not date:
            continue
        try:
            parts = urlsplit(urljoin(UPBIT_CATALOG, link["href"]))
            if (parts.scheme != "https" or parts.netloc != "newlistings.pro"
                    or not re.fullmatch(r"/listings/upbit/[^/]+/?", parts.path)):
                continue
            stamp = datetime.strptime(date[1] + " " + record[2], "%b %d, %Y %H:%M:%S.%f").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        tickers = tuple(re.findall(r"\$([^,\s]+)", record[1]))
        times[tickers].add(stamp)
    return times


def load_newlistings_times():
    try:
        with HTTP() as http:
            return _catalog_times(http.get(UPBIT_CATALOG).content)
    except (requests.RequestException, ValueError, ParserRejectedMarkup):
        return {}


def fill_newlistings_detection_times(rows, load_times=load_newlistings_times):
    """Recover missing Upbit spot detection times from NewListings' recorded listings."""
    pending = [row for row in rows if not row.get("detected_at") and row["exchange"] == "Upbit"
               and row["action"] == "Listing" and row["market"] == "Spot"]
    if not pending:
        return

    times = load_times()
    for row in pending:
        text = coin_listing_headline(row["text"]) if row.get("channel") == "coin_listing" else row["text"]
        headline = text.lstrip().partition("\n")[0]
        symbols, notice, _ = headline.partition(" listed on Upbit spot")
        tickers = tuple(re.findall(r"\$([^,\s]+)", symbols))
        if not notice or row["ticker"] not in tickers:
            continue
        try:
            published = datetime.fromisoformat(row["timestamp"])
        except (TypeError, ValueError):
            continue
        if published.tzinfo is None:
            continue
        # Telegram truncates to a whole second. Allow for a short delivery delay.
        matches = [stamp for stamp in times.get(tickers, ())
                   if -timedelta(seconds=1) < published - stamp <= timedelta(seconds=30)]
        if len(matches) == 1:
            row["detected_at"] = matches[0].isoformat().replace("+00:00", "Z")
