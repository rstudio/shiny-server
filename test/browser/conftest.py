"""Starts a Shiny Server for the tests, as the current user.

It is the one in this checkout, or the command in SHINY_SERVER, such as that of
an installed package.
"""

import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from string import Template

import pytest

HERE = Path(__file__).parent
ROOT = HERE.parent.parent


@pytest.fixture(scope="session")
def server(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("shiny-server")
    (tmp / "bookmarks").mkdir()
    (tmp / "log").mkdir()
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    config = tmp / "shiny-server.conf"
    template = Template((HERE / "shiny-server.conf").read_text())
    config.write_text(
        template.substitute(dir=tmp, port=port, apps=HERE / "apps", venv=sys.prefix)
    )

    installed = os.environ.get("SHINY_SERVER")
    command = [installed] if installed else ["node", str(ROOT / "dist/main.js")]
    log = tmp / "server.log"
    with log.open("w") as out:
        process = subprocess.Popen(
            [*command, str(config)], stdout=out, stderr=subprocess.STDOUT
        )
    url = f"http://127.0.0.1:{port}"
    try:
        for _ in range(60):
            try:
                urllib.request.urlopen(f"{url}/ping", timeout=5)
                break
            except OSError:
                if process.poll() is not None:
                    break
                time.sleep(0.5)
        else:
            process.terminate()
        assert process.poll() is None, f"No server:\n{log.read_text()}"
        yield url
        assert process.poll() is None, "The server stopped during the tests"
    finally:
        process.terminate()
        process.wait(timeout=30)
        # pytest shows this when a test fails.
        for file in [log, *(tmp / "log").glob("*.log")]:
            print(f"--- {file.name}\n{file.read_text()}")
