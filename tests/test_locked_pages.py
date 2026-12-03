import base64
import hashlib
import hmac
import json
import re
import secrets

import pytest
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from news_panel.lock_pages import build_locked


@pytest.fixture
def paths(tmp_path):
    plain, locked = tmp_path / "dist", tmp_path / "published"
    files = {"index.html": b"<h1>Private panel test</h1>",
             "wirelog.json": json.dumps({"filters": ["private-config-test"]}).encode(),
             "static/app.js": b"window.testPrivateSource = true;",
             "candles/index.html": b"<h1>Private charts test</h1>",
             "candles/vendor/charts.js": b"export const privateTest = 1;"}
    for name, value in files.items():
        file = plain / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(value)
    root = secrets.token_bytes(32)
    return plain, locked, files, root, base64.urlsafe_b64encode(root).decode().rstrip("=")


def test_published_site_only_contains_shells_and_authenticated_ciphertext(paths):
    plain, locked, files, root, encoded = paths
    build = build_locked(plain, locked, "https://gate.example", encoded)
    assert re.fullmatch(r"[a-f\d]{32}", build)
    public = {file.relative_to(locked).as_posix() for file in locked.rglob("*")
              if file.is_file() and not file.is_relative_to(locked / "locked")}
    assert public == {"index.html", "candles/index.html", "wirelog-entry.js", "wirelog-worker.js", ".nojekyll"}
    for file in public:
        contents = (locked / file).read_bytes()
        assert encoded.encode() not in contents
        assert all(data not in contents for data in files.values())
    assert 'src="../wirelog-entry.js"' in (locked / "candles/index.html").read_text()
    for login in ("index.html", "candles/index.html"):
        page = (locked / login).read_text(encoding="utf-8")
        assert "GitHub access token" in page and "Connect GitHub" in page
        assert "DHosseiny/wirelog" in page and "actions=write" in page
        assert "Website password" not in page

    cipher = AESGCM(hmac.digest(root, f"wirelog-pages-v1:{build}".encode(), hashlib.sha256))
    for name, original in files.items():
        encrypted = (locked / "locked" / build / (name + ".bin")).read_bytes()
        assert encrypted != original
        assert cipher.decrypt(encrypted[:12], encrypted[12:], name.encode()) == original
        with pytest.raises(InvalidTag):
            cipher.decrypt(encrypted[:12], encrypted[12:], b"different/path")


def test_configuration_errors_cannot_publish_plaintext(paths):
    plain, locked, files, _, encoded = paths
    for origin, value in [("https://gate.example", ""), ("http://gate.example", encoded)]:
        with pytest.raises(ValueError):
            build_locked(plain, locked, origin, value)
        assert not locked.exists()
    with pytest.raises(ValueError):
        build_locked(plain, plain, "https://gate.example", encoded)
    assert (plain / "index.html").read_bytes() == files["index.html"]
