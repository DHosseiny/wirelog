from collections import defaultdict
from datetime import datetime, timedelta, timezone

import requests

from .sources.base import HTTP


ANNOUNCEMENTS_URL = "https://cryptolisting.ws/data/recent-announcements.json"
CHART_EVENTS = {
    ("Binance", "Spot", "Listing"): "binance-spot-listing",
    ("Binance", "Spot", "Delisting"): "binance-spot-delisting",
    ("Binance", "Futures", "Listing"): "binance-futures-listing",
    ("Binance", "Futures", "Delisting"): "binance-futures-delisting",
    ("Bithumb", "Spot", "Listing"): "bithumb-spot-listing",
    ("Bithumb", "Spot", "Delisting"): "bithumb-spot-delisting",
    ("Upbit", "Spot", "Listing"): "upbit-spot-listing",
    ("Upbit", "Spot", "Delisting"): "upbit-spot-delisting",
    ("Robinhood", None, "Listing"): "robinhood-wallet-listing",
}
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def load_chart_times():
    try:
        with HTTP() as http:
            catalog = http.get(ANNOUNCEMENTS_URL).json()
    except (requests.RequestException, ValueError):
        return {}
    if not isinstance(catalog, dict) or not isinstance(catalog.get("events"), list):
        return {}

    matches = defaultdict(set)
    for event in catalog["events"]:
        if not isinstance(event, dict) or not all(isinstance(event.get(k), str) for k in ("cex", "type", "ticker")):
            continue
        micros = event.get("detected_at_us")
        if type(micros) is not int or micros <= 0:
            continue
        try:
            detected = EPOCH + timedelta(microseconds=micros)
        except OverflowError:
            continue
        key = (event["cex"], event["type"], event["ticker"].lower(), detected.date())
        matches[key].add(detected)
    return matches


def fill_chart_detection_times(rows, load_times=load_chart_times):
    """Fill missing detection times from matching public CryptoListing announcements."""
    matches = None
    for row in rows:
        if row.get("detected_at"):
            continue
        prefix = CHART_EVENTS.get((row.get("exchange"), row.get("market"), row.get("action")))
        if not prefix or not isinstance(row.get("ticker"), str) or not row["ticker"]:
            continue
        try:
            published = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
            if published.tzinfo is None:
                continue
            published = published.astimezone(timezone.utc)
        except (AttributeError, KeyError, ValueError, OverflowError):
            continue
        exchange, event_type = prefix.split("-", 1)
        key = (exchange, event_type.replace("-", "_"), row["ticker"].lower(), published.date())
        if matches is None:
            matches = load_times()
        # Independent detections can precede or follow the Telegram publication second.
        nearby = [stamp for stamp in matches.get(key, ()) if abs(stamp - published) <= timedelta(minutes=5)]
        if len(nearby) == 1:
            row["detected_at"] = nearby[0].isoformat(timespec="microseconds").replace("+00:00", "Z")
            row["detected_source"] = "CryptoListing.ws"
    return rows
