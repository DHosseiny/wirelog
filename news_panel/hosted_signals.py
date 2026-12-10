"""Collect a Signals tab lookup for the hosted panel."""
import json
import os

from .signals import SignalFeedError, collect_signals


def lookup(raw):
    try:
        request = json.loads(raw)
    except (TypeError, ValueError):
        return {"error": "Enter a valid JSON signals request."}
    allowed = {"count", "exchange", "action", "ticker_count"}
    if not isinstance(request, dict) or "count" not in request or request.keys() - allowed:
        return {"error": "Provide a signal count."}
    try:
        return {**collect_signals(**request), "query": request}
    except (ValueError, SignalFeedError) as exc:
        return {"error": str(exc)}


if __name__ == "__main__":
    print(json.dumps(lookup(os.environ.get("WIRELOG_REQUEST")), ensure_ascii=False))
