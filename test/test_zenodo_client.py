"""Zenodo clients against a fake server that refuses unnamed clients and rate limits."""

import http.server
import json
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from scripts import doi_license, zenodo_catalog
from scripts.doi_license import CatalogueError, fetch_catalogue
from scripts.zenodo_catalog import RDM_JSON, _probe_get, build_session, user_records

LICENSES = {"hits": {"total": 2, "hits": [{"id": "other-open"}, {"id": "other-closed"}]}}
RECORDS = {"hits": {"hits": [{"is_published": True, "metadata": {"title": "demo_1.0_20260101"}}]}}


class FakeZenodo(http.server.ThreadingHTTPServer):
    """Refuses library-default User-Agents, then plays `script` statuses before answering 200."""

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.script = []
        self.requests = []

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_port}/api"


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        agent = self.headers.get("User-Agent", "")
        self.server.requests.append((path, self.headers.get("Authorization")))
        if not agent or agent.startswith(("python-requests", "python-urllib3", "curl")):
            self.answer(403, b"restricted due to unusual traffic from your network")
        elif self.server.script:
            self.answer(self.server.script.pop(0), b"", {"Retry-After": "7"})
        else:
            body = LICENSES if path.startswith("/api/licenses") else RECORDS
            self.answer(200, json.dumps(body).encode())

    def answer(self, status, body, headers=None):
        self.send_response(status)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class ZenodoClientTests(unittest.TestCase):
    def setUp(self):
        self.server = FakeZenodo()
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        for target, name, value in (
            (doi_license, "CATALOGUE_URL", f"{self.server.url}/licenses/"),
            (zenodo_catalog, "ZENODO_API", self.server.url),
        ):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def session(self):
        session = build_session("secret-token")
        # The fake server speaks plain HTTP; give it the production retry adapter.
        session.mount("http://", session.get_adapter("https://"))
        return session

    def test_license_catalogue_is_served_to_the_named_client(self):
        self.assertEqual(set(fetch_catalogue()["entries"]), {"other-open", "other-closed"})
        self.assertEqual(self.server.requests, [("/api/licenses/", None)])

    def test_authenticated_requests_are_served_to_the_named_client(self):
        session = self.session()
        self.assertIn("demo_1.0_20260101", user_records(session))
        probe = _probe_get(session, f"{self.server.url}/user/records",
                           headers={"Accept": RDM_JSON}, timeout=(5, 5))
        self.assertEqual(probe.status_code, 200)
        self.assertEqual({auth for _, auth in self.server.requests}, {"Bearer secret-token"})

    def test_license_catalogue_waits_for_retry_after_on_429(self):
        self.server.script = [429, 429]
        with patch("scripts.doi_license.time.sleep") as sleep:
            fetch_catalogue()
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [7, 7])

    def test_license_catalogue_gives_up_after_three_429s(self):
        self.server.script = [429] * 5
        with patch("scripts.doi_license.time.sleep"), self.assertRaisesRegex(CatalogueError, "HTTP 429"):
            fetch_catalogue()
        self.assertEqual(len(self.server.requests), 3)

    def test_license_catalogue_does_not_retry_403(self):
        self.server.script = [403]
        with patch("scripts.doi_license.time.sleep") as sleep, \
                self.assertRaisesRegex(CatalogueError, "HTTP 403"):
            fetch_catalogue()
        sleep.assert_not_called()
        self.assertEqual(len(self.server.requests), 1)

    def test_authenticated_requests_wait_for_retry_after_on_429(self):
        self.server.script = [429]
        with patch("urllib3.util.retry.time.sleep") as sleep:
            self.assertIn("demo_1.0_20260101", user_records(self.session()))
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [7])


if __name__ == "__main__":
    unittest.main()
