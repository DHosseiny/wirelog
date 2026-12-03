import json
import sys

import pytest

from news_panel import __main__ as launch


@pytest.fixture
def start(tmp_path, monkeypatch):
    settings = tmp_path / "launch.json"
    calls = []
    monkeypatch.delenv("WIRELOG_DATA_DIR", raising=False)
    monkeypatch.setattr(launch, "user_data_path", lambda name, appauthor: tmp_path)
    monkeypatch.setattr(launch, "create_app", lambda directory: directory)
    monkeypatch.setattr(launch.uvicorn, "run", lambda app, **kwargs: calls.append((app, kwargs["port"])))

    def run(*args):
        monkeypatch.setattr(sys, "argv", ["news_panel", *args])
        launch.main()
        return calls[-1]

    return settings, run


def test_default_and_saved_launch(start, tmp_path):
    settings, run = start
    assert run() == (None, 8731)
    archive = str(tmp_path / "archive")
    settings.write_text(json.dumps({"port": 8732, "data_dir": archive}), encoding="utf-8")
    assert run() == (archive, 8732)
    assert run("--port", "9010") == (archive, 9010)


def test_custom_archives_do_not_inherit_the_production_port(start, monkeypatch):
    settings, run = start
    settings.write_text("invalid", encoding="utf-8")
    monkeypatch.setenv("WIRELOG_DATA_DIR", "env-data")
    assert run() == ("env-data", 8731)
    assert run("--data-dir", "cli-data", "--port", "0") == ("cli-data", 0)


@pytest.mark.parametrize("data", ["invalid", "[]", '{"port":false}', '{"port":8732,"data_dir":"relative"}'])
def test_invalid_saved_launch_reports_the_file(start, capsys, data):
    settings, run = start
    settings.write_text(data, encoding="utf-8")
    with pytest.raises(SystemExit) as exc:
        run()
    assert exc.value.code == 2 and str(settings) in capsys.readouterr().err
