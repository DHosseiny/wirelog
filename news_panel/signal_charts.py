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


def _chart_key(row):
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
    return f"cb1-{row['action'].lower()}-{row['id']}-{digest}"


def _valid_chart(chart, row):
    anchor = datetime.fromisoformat(coin_listing_start(row) or row.get("detected_at") or row["timestamp"])
    micros = (anchor - datetime(1970, 1, 1, tzinfo=timezone.utc)) // timedelta(microseconds=1)
    return (isinstance(chart, dict) and chart.get("tk") == row["ticker"] and chart.get("us") == micros
            and isinstance(chart.get("mk"), dict) and bool(chart["mk"]))


def _pending(chart):
    return chart.get("encours") or chart.get("incomplete")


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


def _completed(path, row):
    try:
        chart = json.loads(path.read_bytes())
    except (FileNotFoundError, ValueError):
        return None
    return chart if _valid_chart(chart, row) and not _pending(chart) else None


_write_lock = Lock()


def _save(path, chart, row):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(chart, separators=(",", ":"), allow_nan=False).encode()
    out = NamedTemporaryFile(dir=path.parent, delete=False)
    tmp = Path(out.name)
    try:
        with out:
            out.write(data)
        with _write_lock:
            if not _completed(path, row):
                tmp.replace(path)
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

    def _generate(self, rows):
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
            process.stdin.write(json.dumps(query, ensure_ascii=False) + "\n")
        process.stdin.flush()
        for _ in rows:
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
                raise SignalFeedError(result["error"])
            if not isinstance(result, dict) or "chart" not in result:
                raise SignalFeedError("Candle Viewer returned an invalid response.")
            yield result["chart"]

    def attach(self, rows):
        """Only rows with a saved, usable chart receive a key and count as matches."""
        try:
            pending = []
            for row in rows:
                row.pop("chart_key", None)
                row.pop("chart_pending", None)
                key = _chart_key(row)
                chart = _completed(self.directory / f"{key}.json", row)
                if chart is None:
                    pending.append(row)
                elif not minute_only(chart):
                    row["chart_key"] = key
            if not pending:
                return
            for row, chart in zip(pending, self._generate(pending), strict=True):
                if chart is None:
                    continue
                if not _valid_chart(chart, row):
                    raise SignalFeedError("Candle Viewer returned an invalid chart.")
                key = _chart_key(row)
                _save(self.directory / f"{key}.json", chart, row)
                if minute_only(chart):
                    continue
                row["chart_key"] = key
                if _pending(chart):
                    row["chart_pending"] = True
        except (OSError, ValueError) as exc:
            raise SignalFeedError(f"Could not generate or save Candle Viewer charts. {SETUP}") from exc
