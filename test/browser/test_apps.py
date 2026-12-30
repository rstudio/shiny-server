"""Uses apps in a real browser: what someone sees through Shiny Server.

For each test: an app in R and in Python, with WebSockets and without.
"""

import os
import random
import re

import pytest
from playwright.sync_api import Page, expect
from shiny.playwright import controller

# Starting R on a busy CI machine is slow.
START = 90_000


class App:
    def __init__(self, page: Page, url: str):
        self.page = page
        self.problems: list[str] = []
        self.websockets: list[str] = []
        page.on("pageerror", lambda error: self.problems.append(str(error)))
        page.on("websocket", lambda socket: self.websockets.append(socket.url))
        page.goto(url, timeout=START)
        self.n = controller.InputNumeric(page, "n")
        self.doubled = controller.OutputText(page, "doubled")
        self.session_id = controller.OutputText(page, "session_id")
        self.upload = controller.InputFile(page, "upload")
        self.uploaded = controller.OutputText(page, "uploaded")
        self.download = controller.DownloadButton(page, "download")
        self.doubled.expect_value("2", timeout=START)


@pytest.fixture(params=["r", "python"])
def language(request):
    return request.param


@pytest.fixture(params=["websocket", "no-websocket"])
def connection(request):
    return request.param


@pytest.fixture
def app(page: Page, server: str, language: str, connection: str):
    app = App(page, f"{server}/{connection}/{language}/")
    yield app
    assert app.problems == []


def test_an_output_follows_an_input(app: App, connection: str):
    app.n.set("21")
    app.doubled.expect_value("42")
    # Otherwise, both kinds of connection would test the same.
    assert bool(app.websockets) == (connection == "websocket")


def test_a_file_comes_back_the_same_after_upload_and_download(app: App, tmp_path):
    # Not text, and large enough to arrive in many parts.
    content = os.urandom(3_000_000)
    file = tmp_path / "some data.bin"
    file.write_bytes(content)

    app.upload.set(file)
    app.upload.expect_complete(timeout=30_000)
    app.uploaded.expect_value("some data.bin 3000000")

    with app.page.expect_download() as download:
        app.download.click()
    assert download.value.suggested_filename == "copy-of-some data.bin"
    assert download.value.path().read_bytes() == content


def test_a_dropped_connection_continues_the_same_session(
    page: Page, server: str, language: str
):
    connections = []

    def connect(route):
        connections.append((route, route.connect_to_server()))

    page.route_web_socket(re.compile("__sockjs__"), connect)
    app = App(page, f"{server}/websocket/{language}/")
    app.n.set("21")
    app.doubled.expect_value("42")
    session_id = app.session_id.get_value()
    assert len(connections) == 1

    for side in connections[0]:
        side.close(code=3001, reason="Dropped by the test")

    app.n.set("100")
    app.doubled.expect_value("200", timeout=30_000)
    app.session_id.expect_value(session_id)
    assert len(connections) == 2
    expect(page.locator("#shiny-disconnected-overlay")).to_have_count(0)
    assert app.problems == []


def test_visitors_who_leave_at_any_moment_do_not_stop_the_server(
    page: Page, server: str, language: str, connection: str
):
    # The same moments each time, so that a failure can be repeated.
    moments = random.Random(1)
    base = f"{server}/{connection}"
    # Already running, so that visits get past the start of the app.
    App(page, f"{base}/{language}/")

    for i in range(30):
        # Every third visit is to an app that can't start.
        app = "broken" if i % 3 == 0 else language
        visitor = page.context.new_page()
        # As soon as there is an answer, or while waiting for one.
        visitor.evaluate("url => { location.href = url }", f"{base}/{app}/")
        visitor.wait_for_timeout(moments.uniform(0, 500))
        visitor.close()

    page.goto(f"{base}/broken/", timeout=START)
    expect(page.locator("body")).to_contain_text("The application failed to start")
    app = App(page, f"{base}/{language}/")
    app.n.set("21")
    app.doubled.expect_value("42")
    assert app.problems == []
