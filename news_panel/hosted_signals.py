"""Collect a Signals tab lookup for the hosted panel."""
import json
import os

from .signals import SignalFeedError, collect_signals


def lookup(raw):
    try:
        request = json.loads(raw)
    except (TypeError, ValueError):
        return {"error": "Enter a valid JSON signals request."}
    allowed = {"count", "exchange", "action", "ticker_count", "ticker_limit", "market", "include_missing_charts",
               "lbank_through_ms",
               "before_listing", "before_delisting", "before_coin_listing",
               "after_listing", "after_delisting", "after_coin_listing", "cached_count", "oldest", "base_run", "schema"}
    if not isinstance(request, dict) or "count" not in request or request.keys() - allowed:
        return {"error": "Provide a signal count."}
    try:
        params = {k: v for k, v in request.items() if k not in ("base_run", "schema")}
        return {**collect_signals(**params), "query": request}
    except (ValueError, SignalFeedError) as exc:
        return {"error": str(exc)}


if __name__ == "__main__":
    print(json.dumps(lookup(os.environ.get("WIRELOG_REQUEST")), ensure_ascii=False))
