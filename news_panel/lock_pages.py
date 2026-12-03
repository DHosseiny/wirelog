"""Package a Pages build so its application files can only be opened with a gate-issued key."""
import argparse
import base64
import hashlib
import hmac
import html
import os
import re
import secrets
import shutil
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


LOGIN_ASSETS = Path(__file__).with_name("locked")


def build_locked(source, destination, gate_origin, encoded_root):
    source, destination = Path(source).resolve(), Path(destination).resolve()
    if source == destination or source in destination.parents or destination in source.parents:
        raise ValueError("Choose separate directories for the plain build and locked output.")
    if destination.exists():
        raise ValueError("The locked output directory must be new.")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", encoded_root):
        raise ValueError("WIRELOG_GATE_KEY must be an unpadded base64url-encoded 32-byte key.")
    origin = urlsplit(gate_origin)
    if (origin.scheme != "https" or not origin.hostname or origin.username is not None
            or origin.password is not None or origin.path not in ("", "/") or origin.query or origin.fragment):
        raise ValueError("WIRELOG_GATE_ORIGIN must be an HTTPS origin.")
    for path in ("index.html", "wirelog.json", "candles/index.html"):
        if not (source / path).is_file():
            raise ValueError(f"Missing Pages build file: {path}")

    build = secrets.token_hex(16)
    root = base64.urlsafe_b64decode(encoded_root + "=")
    key = hmac.digest(root, f"wirelog-pages-v1:{build}".encode("ascii"), hashlib.sha256)
    cipher = AESGCM(key)
    template = (LOGIN_ASSETS / "login.html").read_text(encoding="utf-8")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        packaged = Path(temp) / "site"
        objects = packaged / "locked" / build
        objects.mkdir(parents=True)
        for path in sorted(source.rglob("*")):
            if path.is_symlink():
                raise ValueError("Unexpected symlink in Pages build.")
            if not path.is_file() or path.name == ".nojekyll":
                continue
            name = path.relative_to(source).as_posix()
            nonce = secrets.token_bytes(12)
            blob = nonce + cipher.encrypt(nonce, path.read_bytes(), name.encode("utf-8"))
            output = objects / (name + ".bin")
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(blob)
            if path.name == "index.html":
                login = packaged / name
                login.parent.mkdir(parents=True, exist_ok=True)
                loader = "../" * (len(path.relative_to(source).parts) - 1) + "wirelog-entry.js"
                login.write_text(template.replace("{{loader}}", loader).replace("{{build}}", build)
                                 .replace("{{gate}}", html.escape(gate_origin.rstrip("/"), quote=True))
                                 .replace("{{entry}}", html.escape(name, quote=True)), encoding="utf-8")
        for name in ("wirelog-entry.js", "wirelog-worker.js"):
            shutil.copyfile(LOGIN_ASSETS / name, packaged / name)
        (packaged / ".nojekyll").touch()
        packaged.rename(destination)
    return build


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path, nargs="?")
    args = parser.parse_args()
    build_locked(args.source, args.destination or args.source.with_name("locked-dist"),
                 os.environ.get("WIRELOG_GATE_ORIGIN", ""), os.environ.get("WIRELOG_GATE_KEY", ""))
