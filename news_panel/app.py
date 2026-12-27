import os
import re
from contextlib import asynccontextmanager
from datetime import date, datetime
from pathlib import Path
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from filelock import FileLock, Timeout
from platformdirs import user_data_path
from pydantic import BaseModel, ConfigDict, Field, model_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .candle_viewer import CandleViewer
from .google_sheets import GoogleSheets
from .signal_charts import SignalCharts
from .signals import DEFAULT_TICKER_LIMIT, SIGNAL_EXCHANGES, SignalFeedError, collect_signals, saved_signal_timestamp
from .sources import bitget, blockbeats, odaily, tree
from .sources.base import CHANNELS, DISPLAY_ZONE, HEADERS
from .store import Store
from .worker import Worker


ADAPTERS = {"tree": tree, "blockbeats": blockbeats, "odaily": odaily, "bitget": bitget}
DEFAULTS = {"tree": ["crypto"], "blockbeats": ["crypto"], "odaily": odaily.DEFAULTS, "bitget": ["crypto"]}
STATIC = Path(__file__).parent / "static"
IsoDate = Annotated[str, Field(pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")]


class LBankRetry(BaseModel):
    lbank_through_ms: int = Field(strict=True, gt=0, le=172_800_000)
    rows: list[dict]

    @model_validator(mode="after")
    def check_rows(self):
        for row in self.rows:
            saved_signal_timestamp(row)
        return self


class JobInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target: int | None = Field(default=None, strict=True, gt=0)
    start_date: IsoDate | None = None
    end_date: IsoDate | None = None
    filters: dict[str, list[str]]

    def check_filters(self):
        if not self.filters:
            raise ValueError("Select at least one source.")
        for channel, values in self.filters.items():
            if channel not in ADAPTERS or not values or set(values) - dict(ADAPTERS[channel].FILTERS).keys():
                raise ValueError(f"Select valid publisher filters for {channel}.")
            if len(set(values)) != len(values) or ("all" in values and len(values) > 1):
                raise ValueError(f"Choose All or individual categories for {channel}.")

    @model_validator(mode="after")
    def check_selection(self):
        if self.target is not None:
            if self.start_date is not None or self.end_date is not None:
                raise ValueError("Choose either a message count or a date range.")
            return self
        if self.start_date is None or self.end_date is None:
            raise ValueError("Enter a message count or both a start date and an end date.")
        start, end = date.fromisoformat(self.start_date), date.fromisoformat(self.end_date)
        if end < start:
            raise ValueError("The end date must be on or after the start date.")
        if end > datetime.now(DISPLAY_ZONE).date():
            raise ValueError("The end date cannot be after today in UTC+03:30.")
        return self


def create_app(root=None, sheets=None, adapters=None):
    root = Path(root or os.environ.get("WIRELOG_DATA_DIR") or user_data_path("Wirelog", appauthor=False))
    store = Store(root)
    sheets = sheets or GoogleSheets(store.root)
    worker = Worker(store, sheets, adapters or ADAPTERS)
    viewer = CandleViewer()

    @asynccontextmanager
    async def lifespan(app):
        lock = FileLock(root / "service.lock", timeout=0)
        try:
            lock.acquire()
        except Timeout as exc:
            raise RuntimeError("Wirelog is already running with this data folder.") from exc
        try:
            worker.start()
            yield
        finally:
            await viewer.stop()
            worker.stop()
            lock.release()

    app = FastAPI(title="Wirelog", lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.store, app.state.worker = store, worker
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])

    @app.middleware("http")
    async def local_requests(request: Request, call_next):
        viewer_login = request.method == "POST" and request.url.path == "/candles/login"
        if not viewer_login and request.method not in {"GET", "HEAD", "OPTIONS"} and request.headers.get("x-wirelog") != "1":
            return JSONResponse({"detail": "Open the local panel to make this change."}, status_code=403)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    def job(jid):
        data = store.get(jid)
        if data is None:
            raise HTTPException(404, "Job not found.")
        return data

    def enqueue(target, filters, start_date=None, end_date=None):
        jid = store.create(target, filters, start_date, end_date)
        worker.wake.set()
        return {"id": jid}

    @app.get("/api/config")
    def config():
        return {"sources": [{"id": c, "name": CHANNELS[c], "defaults": DEFAULTS[c],
                    "filters": [{"id": k, "label": v} for k, v in a.FILTERS]}
                for c, a in ADAPTERS.items()], "headers": HEADERS, "google": sheets.status(), "date_range": True,
                "signal_exchanges": SIGNAL_EXCHANGES}

    @app.get("/api/signals")
    def signals(count: int = Query(20, ge=1), exchange: str | None = None, action: str | None = None,
                ticker_count: str | None = None, before_listing: int | None = None, before_delisting: int | None = None,
                after_listing: int | None = None, after_delisting: int | None = None,
                cached_count: int = 0, oldest: str | None = None, market: str | None = None,
                ticker_limit: int | Literal["first_two", "all"] = DEFAULT_TICKER_LIMIT,
                include_missing_charts: bool = True,
                before_coin_listing: int | None = None, after_coin_listing: int | None = None,
                lbank_through_ms: int | None = None):
        try:
            return collect_signals(count, exchange, action, ticker_count, before_listing, before_delisting,
                                   after_listing, after_delisting, cached_count, oldest, market, root / "signal-charts",
                                   ticker_limit, include_missing_charts, before_coin_listing, after_coin_listing,
                                   lbank_through_ms)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        except SignalFeedError as exc:
            raise HTTPException(502, str(exc)) from exc

    @app.post("/api/signals/lbank")
    def retry_lbank(spec: LBankRetry):
        rows = [row for row in spec.rows if row.get("lbank_chart_pending")]
        with SignalCharts(root / "signal-charts", lbank_through_ms=spec.lbank_through_ms) as charts:
            charts.attach_lbank(rows)
        return {"rows": rows, "retry_count": len(rows)}

    @app.get("/api/signal-charts/{key}.json")
    def signal_chart(key: str):
        if not re.fullmatch(r"(?:(?:cb1|lb1)-(?:listing|delisting)-[1-9][0-9]*|cl1)-[a-f0-9]{24}", key) or len(key) > 120:
            raise HTTPException(404, "Chart not found.")
        path = root / "signal-charts" / f"{key}.json"
        if not path.is_file():
            raise HTTPException(404, "Chart not found.")
        return FileResponse(path, media_type="application/json")

    @app.post("/api/jobs", status_code=202)
    def start(spec: JobInput):
        try:
            spec.check_filters()
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        return enqueue(spec.target, spec.filters, spec.start_date, spec.end_date)

    @app.get("/api/jobs")
    def history(offset: int = Query(0, ge=0), limit: int = Query(25, ge=1, le=100)):
        return store.history(offset, limit)

    @app.get("/api/jobs/{jid}")
    def details(jid: str):
        return job(jid)

    @app.get("/api/jobs/{jid}/rows")
    def results(jid: str, offset: int = Query(0, ge=0), limit: int = Query(25, ge=1, le=250)):
        data = job(jid)
        return {"rows": store.rows(jid, offset, limit), "total": data["result_count"] or 0}

    @app.get("/api/jobs/{jid}/raw/{channel}")
    def raw(jid: str, channel: str):
        data = job(jid)
        if not data["ready"] or channel not in data["filters"]:
            raise HTTPException(404, "This job has no result file for that source.")
        return FileResponse(store.raw_path(jid, channel), filename=f"{channel}.txt", media_type="text/plain")

    @app.post("/api/jobs/{jid}/rerun", status_code=202)
    def rerun(jid: str):
        old = job(jid)
        return enqueue(old["target"], old["filters"], old["start_date"], old["end_date"])

    @app.post("/api/jobs/{jid}/export", status_code=202)
    def export(jid: str):
        job(jid)
        if not sheets.status()["connected"]:
            raise HTTPException(409, "Connect Google before retrying the export.")
        if not store.queue_exports(jid):
            raise HTTPException(409, "This job has no pending export.")
        worker.wake.set()
        return {"id": jid}

    @app.get("/api/google")
    def google_status():
        return sheets.status()

    @app.post("/api/google/client")
    def google_client(payload: dict):
        try:
            sheets.configure(payload.get("config"))
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        return sheets.status()

    @app.post("/api/google/connect")
    def google_connect(request: Request):
        try:
            return {"url": sheets.authorize(str(request.url_for("google_callback")))}
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get("/google/callback", name="google_callback")
    def google_callback(state: str = "", code: str = "", error: str = ""):
        if error or not code:
            return RedirectResponse("/#google")
        try:
            sheets.callback(state, code)
        except Exception as exc:
            raise HTTPException(400, "Google connection failed. Return to the panel and reconnect.") from exc
        store.queue_exports()
        worker.wake.set()
        return RedirectResponse("/#google")

    app.mount("/static", StaticFiles(directory=STATIC), name="assets")
    app.add_api_route("/candles/{path:path}", viewer.proxy, methods=["GET", "POST"], include_in_schema=False)

    @app.get("/")
    def index():
        return FileResponse(STATIC / "index.html")

    return app
