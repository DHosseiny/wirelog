import hashlib
from urllib.parse import urljoin, urlsplit

import pytest
from fastapi.testclient import TestClient

from news_panel import candle_viewer
from news_panel.app import create_app


LOCAL = "http://127.0.0.1:8731"


def test_missing_viewer_build_keeps_news_available(tmp_path, monkeypatch):
    monkeypatch.setattr(candle_viewer, "ENTRY", tmp_path / "absent.js")
    with TestClient(create_app(tmp_path), base_url=LOCAL) as client:
        assert client.get("/api/config").status_code == 200
        response = client.get("/candles/")
        assert response.status_code == 503
        assert "npm run build" in response.json()["detail"]
        assert client.post("/api/jobs", json={}).status_code == 403
        assert client.post("/candles/login", content=b"a" * 4097).status_code == 413


@pytest.mark.skipif(not candle_viewer.ENTRY.is_file(), reason="Build candle-viewer to exercise the Node integration")
def test_viewer_login_and_assets_under_wirelog(tmp_path, monkeypatch):
    salt = bytes(range(16))
    key = hashlib.scrypt(b"example-password", salt=salt, n=16384, r=8, p=1, dklen=32)
    monkeypatch.setenv("CANDLE_VIEWER_PASSWORD_HASH", f"{salt.hex()}:{key.hex()}")
    monkeypatch.setenv("CANDLE_VIEWER_SECURE_COOKIE", "false")
    with TestClient(create_app(tmp_path), base_url=LOCAL) as client:
        assert client.get("/candles/healthz").json() == {"status": "ok"}
        login = client.get("/candles")
        assert login.url.path == "/candles/login"
        assert client.get("/candles/api/candles").status_code == 401
        form = {"password": "example-password"}
        assert client.post("/candles/login", data=form, headers={"Origin": "https://other.invalid"}).status_code == 403
        auth = client.post("/candles/login", data=form, headers={"Origin": LOCAL}, follow_redirects=False)
        assert auth.status_code == 303
        assert urlsplit(urljoin(str(auth.url), auth.headers["location"])).path == "/candles/"
        assert "; Path=/candles/;" in auth.headers["set-cookie"]
        assert client.get("/candles/").status_code == 200
        for asset in ("app.js", "volume-profile.js", "profile-overlay.js"):
            assert client.get(f"/candles/{asset}").headers["content-type"].startswith("text/javascript")
        assert client.get("/candles/vendor/lightweight-charts.js").status_code == 200
        invalid = client.get("/candles/api/candles?coin=BTC&at=2026-01-01T12%3A30&interval=invalid")
        assert invalid.status_code == 400
        assert "interval" in invalid.json()["error"]
