import argparse
import json
import os
from pathlib import Path

import uvicorn
from platformdirs import user_data_path

from .app import create_app


def saved_launch():
    path = user_data_path("Wirelog", appauthor=False) / "launch.json"
    try:
        settings = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return 8731, None
    except (OSError, ValueError) as exc:
        raise ValueError(f"Cannot read Wirelog launch settings at {path}: {exc}") from exc
    if not isinstance(settings, dict):
        raise ValueError(f"Expected a JSON object in {path}")
    port, directory = settings.get("port"), settings.get("data_dir")
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError(f"Expected a port from 1 to 65535 in {path}")
    if not isinstance(directory, str) or not Path(directory).is_absolute():
        raise ValueError(f"Expected an absolute data_dir in {path}")
    return port, directory


def main():
    parser = argparse.ArgumentParser(description="Start the Wirelog local news panel")
    parser.add_argument("--port", type=int)
    parser.add_argument("--data-dir", help="Folder for the permanent job archive")
    args = parser.parse_args()
    directory = args.data_dir or os.environ.get("WIRELOG_DATA_DIR")
    port = 8731
    if not directory:
        try:
            port, directory = saved_launch()
        except ValueError as exc:
            parser.error(str(exc))
    uvicorn.run(create_app(directory), host="127.0.0.1", port=args.port if args.port is not None else port,
                access_log=False, proxy_headers=False)


if __name__ == "__main__":
    main()
