"""Generate and cache signal charts with Candle Viewer's Node readers."""

import hashlib
import json
import os
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock, Timer

from fastapi import HTTPException
from platformdirs import user_data_path

from .candle_viewer import CHILD_FLAGS, PACKAGE, SETUP, node_executable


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


def _chart_key(row, *, lbank_only=False):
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
    digest = hashlib.sha256(json.dumps(fields).encode()).hexdigest()[:24]
    prefix = "lb1" if lbank_only else "cb1"
    return f"{prefix}-{row['action'].lower()}-{row['id']}-{digest}"


def _valid_chart(chart, row):
    anchor = datetime.fromisoformat(coin_listing_start(row) or row.get("detected_at") or row["timestamp"])
    micros = (anchor - datetime(1970, 1, 1, tzinfo=timezone.utc)) // timedelta(microseconds=1)
    return (isinstance(chart, dict) and chart.get("tk") == row["ticker"] and chart.get("us") == micros
            and isinstance(chart.get("mk"), dict) and bool(chart["mk"]))


def _pending(chart):
    return chart.get("encours") or chart.get("incomplete")


def _fine_lbank(chart):
    market = chart["mk"]
    venue = chart.get("venue") or market.get("v")
    return (venue in ("lbank_spot", "lbank_perp") and market.get("v", venue) == venue
            and chart.get("min_entry_ms", 0) in (0, 1000)
            and any((market.get(tier) or {}).get(column) for tier, column in (("tr", "t"), ("a", "s"))))


def minute_only(chart):
    # Generated charts record the finest usable resolution across the signal
    # start. Published and older charts may only have the encoded price series.
    if chart.get("min_entry_ms") == 60_000:
        return True
    market = chart.get("mk") or {}
    if not market.get("d"):
        return False
    return not any((market.get(tier) or {}).get(column)
                   for tier, column in (("tr", "t"), ("a", "s"), ("b", "s"), ("c", "s")))


def _cached(path, row, *, lbank_only=False):
    try:
        chart = json.loads(path.read_bytes())
    except (FileNotFoundError, ValueError):
        return None
    if _valid_chart(chart, row) and (not lbank_only or _fine_lbank(chart)):
        return chart
    return None


_write_lock = Lock()


def _save(path, chart, row, *, lbank_only=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(chart, separators=(",", ":"), allow_nan=False).encode()
    out = NamedTemporaryFile(dir=path.parent, delete=False)
    tmp = Path(out.name)
    try:
        with out:
            out.write(data)
        with _write_lock:
            saved = _cached(path, row, lbank_only=lbank_only)
            if saved and not _pending(saved):
                return saved
            if (saved and lbank_only and _pending(chart)
                    and saved.get("stats", {}).get("coverage_s", 0) > chart.get("stats", {}).get("coverage_s", 0)):
                return saved
            tmp.replace(path)
            return chart
    finally:
        tmp.unlink(missing_ok=True)


class SignalCharts:
    """Share one lazily started Node worker and its contract cache per lookup."""

    def __init__(self, directory):
        if directory is None:
            directory = os.environ.get("WIRELOG_SIGNAL_CHART_DIR") or (
                user_data_path("Wirelog", appauthor=False) / "signal-charts"
            )
        self.directory = Path(directory)
        self.process = None
        self._lbank_checked = set()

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

    def _generate(self, rows, *, lbank_only=False):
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
        for row in rows:
            query = {key: row.get(key) for key in ("ticker", "timestamp", "detected_at", "exchange", "action", "market")}
            if start := coin_listing_start(row):
                query["start_at"] = start
            if lbank_only:
                query["lbank_only"] = True
            process.stdin.write(json.dumps(query, ensure_ascii=False) + "\n")
        process.stdin.flush()
        for row in rows:
            timer = Timer(240, process.kill)
            timer.start()
            try:
                line = process.stdout.readline()
            finally:
                timer.cancel()
            if not line:
                raise SignalFeedError(f"Candle Viewer stopped before returning a chart. {SETUP}")
            result = json.loads(line)
            if isinstance(result, dict) and isinstance(result.get("error"), str):
                if lbank_only:
                    # Keep consuming the batch so an outage for one pair doesn't lose other coins.
                    row["lbank_chart_pending"] = True
                    yield None
                    continue
                raise SignalFeedError(result["error"])
            if not isinstance(result, dict) or "chart" not in result:
                raise SignalFeedError("Candle Viewer returned an invalid response.")
            yield result["chart"]

    def attach(self, rows):
        """Only rows with a saved, usable chart receive a key and count as matches."""
        try:
            self._attach(rows, lbank_only=False)
        except (OSError, ValueError) as exc:
            raise SignalFeedError(f"Could not generate or save Candle Viewer charts. {SETUP}") from exc

    def attach_lbank(self, rows):
        """Supplement the final selection without changing which signals made the table."""
        candidates = []
        for row in rows:
            outlier = (row["exchange"], row["action"], row["ticker"].upper()) == ("Upbit", "Listing", "RITUAL")
            if outlier or row.get("chart_key") in self._lbank_checked:
                row.pop("lbank_chart_key", None)
                row.pop("lbank_chart_pending", None)
            else:
                candidates.append(row)
        try:
            self._attach(candidates, lbank_only=True)
        except (SignalFeedError, OSError, ValueError):
            # The normal charts remain usable if the optional worker or cache is unavailable.
            for row in candidates:
                if "lbank_chart_key" not in row:
                    row["lbank_chart_pending"] = True

    def _attach(self, rows, *, lbank_only):
        key_field = "lbank_chart_key" if lbank_only else "chart_key"
        pending_field = "lbank_chart_pending" if lbank_only else "chart_pending"

        def link(row, key, chart):
            if minute_only(chart):
                return
            row[key_field] = key
            if _pending(chart):
                row[pending_field] = True
            else:
                row.pop(pending_field, None)
            # A primary LBank chart can supply the comparison from its own fine series.
            if not lbank_only and (_fine_lbank(chart) or chart.get("lbank_unavailable")):
                self._lbank_checked.add(key)

        pending = []
        for row in rows:
            row.pop(key_field, None)
            row.pop(pending_field, None)
            key = _chart_key(row, lbank_only=lbank_only)
            chart = _cached(self.directory / f"{key}.json", row, lbank_only=lbank_only)
            # A rolling LBank snapshot can stop covering an event while we wait
            # for later prices. Retain the verified series if a refresh misses it.
            if chart and (lbank_only or not _pending(chart)):
                link(row, key, chart)
            if not chart or _pending(chart):
                pending.append(row)
        # Bound concurrent requests even when supplementing a large published table.
        for i in range(0, len(pending), 4):
            batch = pending[i:i + 4]
            charts = self._generate(batch, lbank_only=True) if lbank_only else self._generate(batch)
            for row, chart in zip(batch, charts, strict=True):
                if chart is None:
                    continue
                if not _valid_chart(chart, row) or (lbank_only and not _fine_lbank(chart)):
                    if lbank_only:
                        continue
                    raise SignalFeedError("Candle Viewer returned an invalid chart.")
                key = _chart_key(row, lbank_only=lbank_only)
                chart = _save(self.directory / f"{key}.json", chart, row, lbank_only=lbank_only)
                link(row, key, chart)
