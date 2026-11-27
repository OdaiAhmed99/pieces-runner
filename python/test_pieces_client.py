"""Tests for pieces_client.py. Run: python3 -m unittest discover -s python

If PIECES_RUNNER_URL and RUNNER_TOKEN are set, a live test also calls a running runner."""

import io
import json
import os
import unittest
import urllib.error

from pieces_client import PiecesClient, PiecesNotFound, PiecesStepFailed, PiecesUnavailable


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


class FakeOpener:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def __call__(self, req, timeout=None):
        self.requests.append(req)
        status, body = self.responses.pop(0)
        raw = json.dumps(body).encode()
        if status >= 400:
            raise urllib.error.HTTPError(req.full_url, status, "err", {}, io.BytesIO(raw))
        return FakeResponse(raw)


class ClientTests(unittest.TestCase):
    def client(self, responses):
        opener = FakeOpener(responses)
        return PiecesClient("http://runner:8080/", "tok", retries=2, backoff=0, opener=opener), opener

    def test_attribute_calls_map_to_actions(self):
        c, opener = self.client([(200, {"ok": True, "output": {"id": "m1"}})])
        out = c.piece("gmail", auth={"access_token": "a"}).send_email(receiver=["x@y.z"], subject="Hi")
        self.assertEqual(out, {"id": "m1"})
        req = opener.requests[0]
        self.assertEqual(req.full_url, "http://runner:8080/run-action")
        self.assertEqual(req.get_header("Authorization"), "Bearer tok")
        self.assertEqual(
            json.loads(req.data),
            {"piece": "gmail", "action": "send_email", "props": {"receiver": ["x@y.z"], "subject": "Hi"}, "auth": {"access_token": "a"}},
        )

    def test_retries_5xx_then_succeeds(self):
        c, opener = self.client([(503, {"ok": False, "error": "busy"}), (200, {"ok": True, "output": 1})])
        self.assertEqual(c.run("http", "send_request", {}), 1)
        self.assertEqual(len(opener.requests), 2)

    def test_gives_up_after_retries(self):
        c, opener = self.client([(500, {"ok": False, "error": "x"})] * 3)
        with self.assertRaises(PiecesUnavailable):
            c.run("http", "send_request", {})
        self.assertEqual(len(opener.requests), 3)

    def test_does_not_retry_4xx_and_raises_typed_errors(self):
        c, opener = self.client([(404, {"ok": False, "error": "nope", "step": None})])
        with self.assertRaises(PiecesNotFound):
            c.run("stripe", "x", {})
        self.assertEqual(len(opener.requests), 1)
        c, _ = self.client([(422, {"ok": False, "error": "vendor said no", "step": "send_email"})])
        with self.assertRaises(PiecesStepFailed) as ctx:
            c.run("gmail", "send_email", {})
        self.assertEqual(ctx.exception.step, "send_email")
        self.assertEqual(ctx.exception.status, 422)

    def test_run_flow_body(self):
        c, opener = self.client([(200, {"ok": True, "status": "SUCCEEDED", "steps": {}})])
        res = c.run_flow({"trigger": {}}, {"body": {"a": 1}}, {"conn": "k"}, run_id="r1")
        self.assertEqual(res["status"], "SUCCEEDED")
        body = json.loads(opener.requests[0].data)
        self.assertEqual(body, {"flow": {"trigger": {}}, "triggerPayload": {"body": {"a": 1}}, "connections": {"conn": "k"}, "runId": "r1"})


class OAuthClientTests(unittest.TestCase):
    def client(self, responses):
        opener = FakeOpener(responses)
        return PiecesClient("http://runner:8080/", "tok", retries=2, backoff=0, opener=opener), opener

    def test_authorize_url_body(self):
        c, op = self.client([(200, {"ok": True, "url": "https://x/auth?a=1", "codeVerifier": "v", "grantType": "authorization_code"})])
        res = c.authorize_url("gmail", "cid", "https://d/cb", "st", props={"subdomain": "acme"})
        self.assertEqual(res["url"], "https://x/auth?a=1")
        self.assertEqual(op.requests[0].full_url, "http://runner:8080/oauth/authorize-url")
        self.assertEqual(json.loads(op.requests[0].data), {"piece": "gmail", "redirectUrl": "https://d/cb", "state": "st", "clientId": "cid", "props": {"subdomain": "acme"}})

    def test_exchange_returns_connection_and_is_not_retried(self):
        c, op = self.client([(200, {"ok": True, "connection": {"type": "OAUTH2", "access_token": "a"}})])
        self.assertEqual(c.exchange("gmail", "cid", "sec", "https://d/cb", "code1", code_verifier="v")["access_token"], "a")
        self.assertEqual(json.loads(op.requests[0].data), {"piece": "gmail", "clientId": "cid", "clientSecret": "sec", "redirectUrl": "https://d/cb", "code": "code1", "codeVerifier": "v"})
        c, op = self.client([(502, {"ok": False, "error": "Token request failed (invalid_client)"}), (200, {})])
        with self.assertRaises(PiecesUnavailable):
            c.exchange("gmail", "cid", "sec", "https://d/cb", "code1")
        self.assertEqual(len(op.requests), 1)

    def test_refresh(self):
        c, op = self.client([(200, {"ok": True, "refreshed": True, "connection": {"access_token": "b"}})])
        res = c.refresh("gmail", {"access_token": "a"}, "sec")
        self.assertEqual(res, {"refreshed": True, "connection": {"access_token": "b"}})
        self.assertEqual(json.loads(op.requests[0].data), {"piece": "gmail", "connection": {"access_token": "a"}, "force": False, "clientSecret": "sec"})

    def test_validate_auth(self):
        c, _ = self.client([(200, {"ok": True, "valid": False, "error": "bad key"})])
        self.assertEqual(c.validate_auth("x", "k"), {"valid": False, "error": "bad key"})


@unittest.skipUnless(os.environ.get("PIECES_RUNNER_URL") and os.environ.get("RUNNER_TOKEN"), "no live runner")
class LiveTests(unittest.TestCase):
    def test_health_and_pieces(self):
        c = PiecesClient(os.environ["PIECES_RUNNER_URL"], os.environ["RUNNER_TOKEN"])
        self.assertTrue(c.health()["ok"])
        self.assertIn("http", [p["name"] for p in c.pieces()])

    def test_unknown_piece(self):
        c = PiecesClient(os.environ["PIECES_RUNNER_URL"], os.environ["RUNNER_TOKEN"])
        with self.assertRaises(PiecesNotFound):
            c.piece("not-installed").do_thing()


if __name__ == "__main__":
    unittest.main()
