"""Build a static Wirelog panel for a GitHub Pages project site."""
import argparse
import json
import os
import re
import shutil
from pathlib import Path

from .app import ADAPTERS, DEFAULTS, STATIC
from .sources.base import CHANNELS, HEADERS


def build_candle_viewer(output):
    viewer = Path(__file__).resolve().parents[1] / "candle-viewer"
    public = viewer / "public" / "candle-viewer"
    library = viewer / "node_modules" / "lightweight-charts"
    vendor = output / "vendor"
    vendor.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(library / "dist" / "lightweight-charts.standalone.production.mjs", vendor / "lightweight-charts.js")
    shutil.copyfile(library / "LICENSE", vendor / "LICENSE.txt")
    for filename in ("app.js", "style.css"):
        shutil.copyfile(public / filename, output / filename)
    shutil.copyfile(STATIC / "hosted-candles.js", output / "hosted-candles.js")
    html = (public / "index.html").read_text(encoding="utf-8")
    html = html.replace("{{localDate}}", "").replace("{{localTime}}", "").replace(
        '<script type="module"', '<script defer src="./hosted-candles.js"></script>\n  <script type="module"',
    )
    (output / "index.html").write_text(html, encoding="utf-8")


def build(output, repository, archive):
    for name in (repository, archive):
        if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", name):
            raise ValueError(f"Invalid GitHub repository: {name}")
    output = Path(output)
    assets = output / "static"
    assets.mkdir(parents=True, exist_ok=True)
    for filename in ("app.js", "hosted.js", "style.css"):
        shutil.copyfile(STATIC / filename, assets / filename)
    config = {
        "repository": repository, "archive": archive, "headers": HEADERS, "date_range": True,
        "sources": [{"id": key, "name": CHANNELS[key], "defaults": DEFAULTS[key],
                     "filters": [{"id": value, "label": label} for value, label in adapter.FILTERS]}
                    for key, adapter in ADAPTERS.items()],
    }
    (output / "wirelog.json").write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
    build_candle_viewer(output / "candles")
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    html = html.replace('href="./candles/"', 'href="#candles" data-nav="candles"')
    html = html.replace('"/static/', '"./static/').replace(
        '<script defer src="./static/app.js"></script>',
        '<script defer src="./static/hosted.js"></script>\n  <script defer src="./static/app.js"></script>',
    ).replace('>Google Sheets<span id="google-dot"', '>GitHub access<span id="google-dot"')
    (output / "index.html").write_text(html, encoding="utf-8")
    (output / ".nojekyll").touch()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    repository = os.environ.get("GITHUB_REPOSITORY", "DHosseiny/wirelog")
    archive = os.environ.get("WIRELOG_ARCHIVE_REPOSITORY") or f"{repository}-archive"
    build(parser.parse_args().output, repository, archive)
