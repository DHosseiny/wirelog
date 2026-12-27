"""Cache published signal histories and generate missing ones with Candle Viewer."""

import hashlib
import json
import os
import subprocess
from datetime import datetime, timedelta, timezone
from math import isfinite
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock, Timer
from time import monotonic

import requests
from fastapi import HTTPException
from platformdirs import user_data_path

from .candle_viewer import CHILD_FLAGS, PACKAGE, SETUP, node_executable
from .sources.base import HTTP


class SignalFeedError(RuntimeError):
    """An upstream source could not supply the data needed for a signal lookup."""


def coin_listing_start(row):
    if row.get("channel") != "coin_listing":
        return None
    # Older saved rows can have only the original publication or Telegram time.
    message = row["timestamp"]
    announcement = row.get("start_at") or row.get("announcement_at")
    if announcement:
        try:
            if datetime.fromisoformat(announcement) < datetime.fromisoformat(message):
                return announcement
        except (ValueError, TypeError):
            pass
    return message


def _chart_key(row, *, lbank_only=False, lbank_through_ms=None):
    # Separate posts can name the same ticker on the same day. A corrected
    # detection time or headline must not reuse a chart with the old anchor.
    start = coin_listing_start(row)
    fields = [row["ticker"], row["market"], start or row.get("detected_at"), row["timestamp"]]
    if start:
        # A simultaneous detection and announcement still need distinct chart labels.
        fields.append("coin_listing")
    # Keep existing Coinbase cache keys valid.
    if row["exchange"] != "Coinbase":
        fields.append(row["exchange"])
    # Concurrent requests for different horizons must not overwrite each other's
    # results or change the file behind a previous archive lookup.
    if lbank_only and lbank_through_ms is not None:
        fields.append(lbank_through_ms)
    digest = hashlib.sha256(json.dumps(fields).encode()).hexdigest()[:24]
    prefix = "lb1" if lbank_only else "cb1"
    return f"{prefix}-{row['action'].lower()}-{row['id']}-{digest}"


def _anchor_us(row):
    anchor = datetime.fromisoformat(coin_listing_start(row) or row.get("detected_at") or row["timestamp"])
    return (anchor - datetime(1970, 1, 1, tzinfo=timezone.utc)) // timedelta(microseconds=1)


def _valid_chart(chart, row):
    return (isinstance(chart, dict) and chart.get("tk") == row["ticker"] and chart.get("us") == _anchor_us(row)
            and isinstance(chart.get("mk"), dict) and bool(chart["mk"]))


def _pending(chart):
    return chart.get("encours") or chart.get("incomplete")


def _fine_lbank(chart):
    market = chart["mk"]
    venue = chart.get("venue") or market.get("v")
    return (venue in ("lbank_spot", "lbank_perp") and market.get("v", venue) == venue
            and chart.get("min_entry_ms", 0) in (0, 1000)
            and any((market.get(tier) or {}).get(column) for tier, column in (("tr", "t"), ("a", "s"))))


def _lbank_end_ms(chart):
    # Older readers fetched independent windows. The last quote of an incomplete
    # chart could follow a missing page. New dedicated reads stop at the gap.
    if chart.get("incomplete") and not chart.get("lbank_through_ms"):
        return 0
    # Old mixed charts can report 24 hours of coverage from minute bars. Recover
    # the last trade (microsecond deltas) and 1-second close (second deltas).
    if chart.get("lbank_coverage_ms") is not None:
        return chart["lbank_coverage_ms"]
    market = chart["mk"]
    trades = (market.get("tr") or {}).get("t")
    seconds = (market.get("a") or {}).get("s")
    trade_end = sum(trades) / 1000 if trades and not market.get("trcut") else 0
    close_end = round((sum(seconds) + 1) * 1000, 3) if seconds else 0
    end = max(trade_end, close_end)
    coverage = (chart.get("stats") or {}).get("coverage_s")
    return min(end, coverage * 1000) if coverage is not None else end


def minute_only(chart):
    # Generated charts record the finest usable resolution across the signal
    # start. Published and older charts may only have the encoded price series.
    if chart.get("min_entry_ms") == 60_000:
        return True
    market = chart.get("mk") or {}
    if not isinstance(market, dict) or not market.get("d"):
        return False
    return not any(isinstance(market.get(tier), dict) and market[tier].get(column)
                   for tier, column in (("tr", "t"), ("a", "s"), ("b", "s"), ("c", "s")))


def _published_time(chart):
    micros = chart.get("us")
    if micros is None and type(chart.get("t0")) is int:
        micros = chart["t0"] * 1000
    if type(micros) is int and 0 < micros <= 2**53 - 1:
        stamp = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=micros)
        return stamp.isoformat().replace("+00:00", "Z")
    return None


def _published_ticker(chart, ticker):
    return isinstance(chart.get("tk"), str) and chart["tk"].lower() == ticker.lower()


def _published_history(chart, ticker):
    # Published files retain their provider clock. Each signal can later align
    # these same deltas to a different announcement or detection time.
    if not isinstance(chart, dict) or not _published_ticker(chart, ticker) or _pending(chart) or not _published_time(chart):
        return False
    market = chart.get("mk")
    unit = market.get("q") if isinstance(market, dict) else None
    if type(unit) not in (int, float) or not 0 < unit < float("inf"):
        return False
    for tier in ("tr", "a", "b", "c"):
        series = market.get(tier)
        if not isinstance(series, dict):
            continue
        times, prices = (series.get("t"), series.get("p")) if tier == "tr" else (series.get("s"), series.get("c"))
        if (isinstance(times, list) and times and isinstance(prices, list) and len(times) == len(prices)
                and all(type(t) is int or (tier != "tr" and type(t) is float and isfinite(t)) for t in times)
                and all(type(p) is int for p in prices) and prices[0] > 0):
            return True
    return False


def _read_chart(path):
    try:
        return json.loads(path.read_bytes())
    except (FileNotFoundError, ValueError):
        return None


def _cached(path, row, *, lbank_only=False):
    chart = _read_chart(path)
    if _valid_chart(chart, row) and (not lbank_only or _fine_lbank(chart)):
        return chart
    return None


_VERIFIED_MISS = object()


def _miss_marker(row):
    # A verified absence at entry applies to every duration for this exact
    # market, post, ticker and clock. Keep it separate from every price file.
    key = _chart_key(row, lbank_only=True).replace("lb1-", "lbm1-", 1)
    return {"version": 1, "key": key, "tk": row["ticker"], "us": _anchor_us(row), "lbank_unavailable": True}


def _cached_miss(path, expected):
    try:
        saved = _read_chart(path)
    except OSError:
        return None
    # JSON booleans and numbers can compare equal in Python.
    if (saved == expected and saved["lbank_unavailable"] is True
            and type(saved["version"]) is int and type(saved["us"]) is int):
        return saved
    return None


_write_lock = Lock()


def _save(path, chart, read_current, *, lbank_only=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(chart, separators=(",", ":"), allow_nan=False).encode()
    out = NamedTemporaryFile(dir=path.parent, delete=False)
    tmp = Path(out.name)
    try:
        with out:
            out.write(data)
        with _write_lock:
            saved = read_current()
            if saved and not _pending(saved):
                return saved
            if saved and lbank_only:
                # A rolled-off snapshot can look final while covering less of
                # the requested day than the file we are trying to extend.
                end = _lbank_end_ms(chart)
                if (_pending(chart) or end < (chart.get("lbank_through_ms") or 0)) and _lbank_end_ms(saved) > end:
                    return saved
            tmp.replace(path)
            return chart
    finally:
        tmp.unlink(missing_ok=True)


class SignalCharts:
    """Share one lazily started Node worker and its contract cache per lookup."""

    def __init__(self, directory, *, lbank_through_ms=None):
        if lbank_through_ms is not None and (
                type(lbank_through_ms) is not int or not 1 <= lbank_through_ms <= 172_800_000):
            raise ValueError("Invalid LBank history duration.")
        if directory is None:
            directory = os.environ.get("WIRELOG_SIGNAL_CHART_DIR") or (
                user_data_path("Wirelog", appauthor=False) / "signal-charts"
            )
        self.directory = Path(directory)
        self.process = None
        self.lbank_through_ms = lbank_through_ms
        self._lbank_checked = set()
        self._primary_misses = {}
        self._lbank_ends = {}
        self._partial_lbank = set()
        self._lbank_files = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        if self.process is None:
            return
        with self.process as process:
            if exc[0]:
                process.kill()
            else:
                process.stdin.close()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()

    def published_info(self, slug, ticker):
        """Return the resolution check, original detection and optional raw history key."""
        key = "cl1-" + hashlib.sha256(slug.encode()).hexdigest()[:24]
        path = self.directory / f"{key}.json"

        def cached():
            try:
                saved = _read_chart(path)
            except OSError:
                return None
            return saved if _published_history(saved, ticker) else None

        chart = cached()
        if chart is None:
            # peaks.json identifies available charts but omits their candle intervals.
            try:
                with HTTP() as http:
                    chart = http.get(f"https://static.cryptolisting.ws/charts/{slug}.json").json()
            except (requests.RequestException, ValueError):
                # The browser can still try the original URL on a transient failure.
                return False, None, None
            # Never carry a different coin's clock into the LBank lookup.
            if not isinstance(chart, dict) or ("tk" in chart and not _published_ticker(chart, ticker)):
                return False, None, None
            if not _published_history(chart, ticker):
                key = None
            else:
                try:
                    chart = _save(path, chart, cached)
                except (OSError, ValueError):
                    key = None
        return minute_only(chart), _published_time(chart), key

    def _generate(self, rows, *, lbank_only=False):
        """Return primary charts in order and tagged LBank replies as soon as each is ready."""
        if self.process is None:
            try:
                node = node_executable()
            except HTTPException as exc:
                raise SignalFeedError(exc.detail) from exc
            self.process = subprocess.Popen(
                [node, str(PACKAGE / "signal-chart.mjs")], cwd=PACKAGE, creationflags=CHILD_FLAGS,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8",
            )
        process = self.process
        # Six histories share the worker's single rate limiter. Its 255-second
        # LBank budget leaves 45 seconds for final reads and serialization.
        limit = 6 if lbank_only else 4
        timeout = 300 if lbank_only else 240
        deadlines = {}

        def submit(index):
            row = rows[index]
            query = {key: row.get(key) for key in ("ticker", "timestamp", "detected_at", "exchange", "action", "market")}
            if start := coin_listing_start(row):
                query["start_at"] = start
            if lbank_only:
                query["lbank_only"] = True
                query["lbank_request_id"] = index
                if self.lbank_through_ms is not None:
                    query["lbank_through_ms"] = self.lbank_through_ms
            process.stdin.write(json.dumps(query, ensure_ascii=False) + "\n")
            process.stdin.flush()
            deadlines[index] = monotonic() + timeout

        for index in range(min(limit, len(rows))):
            submit(index)
        for received in range(len(rows)):
            # Fast replies must not continually reset a stuck symbol's deadline.
            oldest = next(iter(deadlines))
            timer = Timer(deadlines[oldest] - monotonic(), process.kill)
            timer.start()
            try:
                line = process.stdout.readline()
            finally:
                timer.cancel()
            if not line:
                raise SignalFeedError(f"Candle Viewer stopped before returning a chart. {SETUP}")
            result = json.loads(line)
            if not isinstance(result, dict):
                raise SignalFeedError("Candle Viewer returned an invalid response.")
            index = result.get("lbank_request_id", oldest)
            if type(index) is not int or index not in deadlines or (not lbank_only and index != oldest):
                raise SignalFeedError("Candle Viewer returned an unexpected chart ID.")
            del deadlines[index]
            row = rows[index]
            if isinstance(result.get("error"), str):
                if not lbank_only:
                    raise SignalFeedError(result["error"])
                chart = None  # Keep the error pending without discarding other symbols.
            elif "chart" in result:
                chart = result["chart"]
                if (lbank_only and chart is None and result.get("lbank_unavailable") is True
                        and not _pending(result) and not result.get("error")):
                    chart = _VERIFIED_MISS
            else:
                raise SignalFeedError("Candle Viewer returned an invalid response.")
            # Start the next market before writing or publishing this one.
            if received + limit < len(rows):
                submit(received + limit)
            yield (row, chart) if lbank_only else chart

    def attach(self, rows):
        """Only rows with a saved, usable chart receive a key and count as matches."""
        try:
            self._attach(rows, lbank_only=False)
        except (OSError, ValueError) as exc:
            raise SignalFeedError(f"Could not generate or save Candle Viewer charts. {SETUP}") from exc

    def attach_lbank(self, rows, *, defer=None, on_complete=None):
        """Supplement the final selection without changing which signals made the table."""
        candidates = []
        for row in rows:
            row.pop("lbank_miss_key", None)
            outlier = (row["exchange"], row["action"], row["ticker"].upper()) == ("Upbit", "Listing", "RITUAL")
            if outlier or row.get("chart_key") in self._lbank_checked:
                row.pop("lbank_chart_key", None)
                row.pop("lbank_chart_pending", None)
            else:
                # Checkpoints can run mid-batch. Leave each row retryable until
                # its own cache check or worker reply conclusively settles it.
                row["lbank_chart_pending"] = True
                candidates.append(row)
        try:
            self._attach(candidates, lbank_only=True, defer=defer, on_complete=on_complete)
        except (SignalFeedError, OSError, ValueError):
            # Keep completed rows and the primary charts if this optional worker stops.
            return

    def _remember_fine(self, key, chart):
        end = self._lbank_ends[key] = _lbank_end_ms(chart)
        if _pending(chart):
            self._partial_lbank.add(key)
        else:
            self._partial_lbank.discard(key)
        return end

    def _remember_primary(self, key, chart):
        if _fine_lbank(chart):
            end = self._remember_fine(key, chart)
            if not _pending(chart) and end >= (self.lbank_through_ms or 0):
                self._lbank_checked.add(key)
        else:
            self._lbank_ends[key] = None
            if not _pending(chart) and chart.get("lbank_unavailable") is True:
                # Older primary readers could use a narrower probe. Preserve the
                # default shortcut, but require proof before saving a durable miss.
                verified = chart.get("lbank_unavailable_verified") is True
                if verified or self.lbank_through_ms is None:
                    self._primary_misses[key] = verified

    def _save_miss(self, row, marker):
        path = self.directory / (marker["key"] + ".json")
        try:
            _save(path, marker, lambda: _cached_miss(path, marker))
        except OSError:
            row["lbank_chart_pending"] = True
        else:
            row["lbank_miss_key"] = marker["key"]
            row.pop("lbank_chart_pending", None)

    def _other_lbank(self, row, key, legacy):
        # A duration is part of the digest. Index names once, then inspect only
        # files for the same action and post ID and verify their full identities.
        if self._lbank_files is None:
            self._lbank_files = {}
            for path in self.directory.glob("lb1-*.json"):
                self._lbank_files.setdefault(path.stem.rpartition("-")[0], set()).add(path)
        fallback, best_end = None, -1
        for path in sorted(self._lbank_files.get(key.rpartition("-")[0], ())):
            if path.stem in (legacy, key):
                continue
            chart = _cached(path, row, lbank_only=True)
            if not chart:
                continue
            through = chart.get("lbank_through_ms")
            if type(through) is not int or path.stem != _chart_key(row, lbank_only=True, lbank_through_ms=through):
                continue
            end = _lbank_end_ms(chart)
            if not _pending(chart) and end >= (self.lbank_through_ms or 0):
                return path.stem, chart
            # A shorter or live history still proves that LBank had prices.
            if end > best_end:
                fallback, best_end = (path.stem, chart), end
        return fallback

    def _attach(self, rows, *, lbank_only, defer=None, on_complete=None):
        key_field = "lbank_chart_key" if lbank_only else "chart_key"
        pending_field = "lbank_chart_pending" if lbank_only else "chart_pending"
        through = self.lbank_through_ms if lbank_only else None

        def has_history(row):
            return bool(row.get("lbank_chart_key")) or self._lbank_ends.get(row.get("chart_key")) is not None

        def link(row, key, chart):
            if minute_only(chart):
                return
            if lbank_only:
                end = self._remember_fine(key, chart)
                # A rolling snapshot may now end earlier than the saved series.
                previous = row.get(key_field) or row.get("chart_key")
                if (through and end < (self._lbank_ends.get(previous) or 0)
                        and (_pending(chart) or previous not in self._partial_lbank)):
                    if _pending(chart):
                        row[pending_field] = True
                    else:
                        row.pop(pending_field, None)
                    return
            else:
                self._remember_primary(key, chart)
            row[key_field] = key
            if _pending(chart):
                row[pending_field] = True
            else:
                row.pop(pending_field, None)

        pending = []
        for row in rows:
            row.pop(key_field, None)
            if not lbank_only:
                row.pop(pending_field, None)
            else:
                # A deferred worker may not have run the primary lookup itself.
                primary = row.get("chart_key")
                if primary and primary not in self._lbank_ends and primary == _chart_key(row):
                    saved = _cached(self.directory / f"{primary}.json", row)
                    if saved:
                        self._remember_primary(primary, saved)
                        if primary in self._lbank_checked:
                            row.pop(pending_field, None)
                            continue
                old_key = _chart_key(row, lbank_only=True)
            if through:
                # Reuse a legacy chart if it reaches the requested exit. A shorter
                # chart remains available if a fresh lookup cannot extend it.
                older = _cached(self.directory / f"{old_key}.json", row, lbank_only=True)
                if older:
                    link(row, old_key, older)
                    if not _pending(older) and self._lbank_ends[old_key] >= through:
                        continue
            key = _chart_key(row, lbank_only=lbank_only, lbank_through_ms=through)
            chart = _cached(self.directory / f"{key}.json", row, lbank_only=lbank_only)
            # A rolling LBank snapshot can stop covering an event while we wait
            # for later prices. Retain the verified series if a refresh misses it.
            if chart and (lbank_only or not _pending(chart)):
                link(row, key, chart)
            if lbank_only and (not chart or _pending(chart) or self._lbank_ends[key] < (through or 0)):
                if other := self._other_lbank(row, key, old_key):
                    other_key, alternative = other
                    if not _pending(alternative) or not chart or _pending(chart):
                        link(row, other_key, alternative)
                    if not _pending(alternative) and self._lbank_ends[other_key] >= (through or 0):
                        continue
                if not has_history(row):
                    marker = _miss_marker(row)
                    if _cached_miss(self.directory / (marker["key"] + ".json"), marker):
                        row["lbank_miss_key"] = marker["key"]
                        row.pop(pending_field, None)
                        continue
                    if primary in self._primary_misses:
                        if self._primary_misses[primary]:
                            self._save_miss(row, marker)
                        else:
                            row.pop(pending_field, None)
                        continue
            # An exact, finished lookup can have a last trade before the exit
            # on a quiet or delisted pair. Only a missing or unfinished read
            # should send that same duration back through the worker.
            if not chart or _pending(chart):
                if lbank_only:
                    row[pending_field] = True
                pending.append(row)
        if not pending:
            return
        if defer:
            defer(pending)
            return
        if lbank_only:
            results = self._generate(pending, lbank_only=True)
        else:
            results = zip(pending, self._generate(pending), strict=True)
        for row, chart in results:
            if lbank_only and chart is _VERIFIED_MISS and not has_history(row):
                self._save_miss(row, _miss_marker(row))
            elif lbank_only and (chart is None or chart is _VERIFIED_MISS):
                # A rolled-off snapshot cannot erase a previously observed entry.
                # A null without a verified miss may also mean a transient outage.
                row[pending_field] = True
            elif chart is not None:
                if not _valid_chart(chart, row) or (lbank_only and not _fine_lbank(chart)):
                    if not lbank_only:
                        raise SignalFeedError("Candle Viewer returned an invalid chart.")
                    row[pending_field] = True
                else:
                    key = _chart_key(row, lbank_only=lbank_only, lbank_through_ms=through)
                    path = self.directory / f"{key}.json"
                    chart = _save(path, chart, lambda: _cached(path, row, lbank_only=lbank_only), lbank_only=lbank_only)
                    if lbank_only and self._lbank_files is not None:
                        self._lbank_files.setdefault(key.rpartition("-")[0], set()).add(path)
                    link(row, key, chart)
            if on_complete:
                on_complete(row)
