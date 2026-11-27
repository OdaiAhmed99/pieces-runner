"""Django-side client for pieces-runner.

    client = PiecesClient("http://pieces-runner:8080", token=settings.RUNNER_TOKEN)
    client.run("http", "send_request", {"method": "GET", "url": "https://example.com"})
    client.piece("gmail", auth=connector.credentials()).send_email(receiver=["a@b.c"], subject="Hi", body="...")
    client.run_flow(flow_json, {"body": {...}}, {"client-42-gmail": {...}})

Only the standard library is used, so it drops into any Django project.
"""

from __future__ import annotations

import json
import random
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Optional

__all__ = [
    "PiecesClient",
    "PiecesError",
    "PiecesAuthError",
    "PiecesNotFound",
    "PiecesStepFailed",
    "PiecesTimeout",
    "PiecesUnavailable",
]


class PiecesError(Exception):
    """Base error. `status` is the HTTP status (None for network errors), `step` the failing step."""

    def __init__(self, message: str, status: Optional[int] = None, step: Optional[str] = None, details: Any = None):
        super().__init__(message)
        self.status = status
        self.step = step
        self.details = details


class PiecesAuthError(PiecesError):
    """401: wrong or missing RUNNER_TOKEN."""


class PiecesNotFound(PiecesError):
    """404: piece or action is not installed in the runner."""


class PiecesBadRequest(PiecesError):
    """400: the request was invalid (missing props, bad auth shape)."""


class PiecesStepFailed(PiecesError):
    """422: the action ran and failed (e.g. the vendor API returned an error)."""


class PiecesTimeout(PiecesError):
    """504 or a client-side timeout."""


class PiecesUnavailable(PiecesError):
    """5xx or a network error that persisted after retries."""


_STATUS_ERRORS = {400: PiecesBadRequest, 401: PiecesAuthError, 404: PiecesNotFound, 422: PiecesStepFailed, 504: PiecesTimeout}


class PieceProxy:
    """`client.piece("gmail", auth=...).send_email(**props)` calls action "send_email"."""

    def __init__(self, client: "PiecesClient", name: str, auth: Any = None):
        self._client = client
        self._name = name
        self._auth = auth

    def __getattr__(self, action: str) -> Callable[..., Any]:
        if action.startswith("_"):
            raise AttributeError(action)

        def call(**props: Any) -> Any:
            return self._client.run(self._name, action, props, auth=self._auth)

        call.__name__ = action
        return call

    def __repr__(self) -> str:
        return f"<PieceProxy {self._name}>"


class PiecesClient:
    def __init__(
        self,
        base_url: str,
        token: str,
        timeout: float = 75.0,
        retries: int = 3,
        backoff: float = 0.5,
        opener: Optional[Callable[..., Any]] = None,
    ):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.retries = retries
        self.backoff = backoff
        self._open = opener or urllib.request.urlopen

    # -- public API ---------------------------------------------------------------
    def run(self, piece: str, action: str, props: Optional[Dict[str, Any]] = None, auth: Any = None, client_id: Optional[str] = None) -> Any:
        """Runs one piece action and returns its output."""
        body: Dict[str, Any] = {"piece": piece, "action": action, "props": props or {}}
        if auth is not None:
            body["auth"] = auth
        if client_id is not None:
            body["clientId"] = client_id
        return self._request("POST", "/run-action", body)["output"]

    def run_flow(
        self,
        flow: Dict[str, Any],
        payload: Any = None,
        connections: Optional[Dict[str, Any]] = None,
        run_id: Optional[str] = None,
        client_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Runs a flow JSON. Returns {ok, runId, status, steps, failedStep?, durationMs}.
        A failed flow is returned (ok=False), not raised: it is a normal outcome worth logging."""
        body: Dict[str, Any] = {"flow": flow, "triggerPayload": payload if payload is not None else {}, "connections": connections or {}}
        if run_id is not None:
            body["runId"] = run_id
        if client_id is not None:
            body["clientId"] = client_id
        return self._request("POST", "/run-flow", body)

    def piece(self, name: str, auth: Any = None) -> PieceProxy:
        return PieceProxy(self, name, auth)

    def pieces(self) -> list:
        return self._request("GET", "/pieces")["pieces"]

    def health(self) -> Dict[str, Any]:
        return self._request("GET", "/health")

    # -- transport ----------------------------------------------------------------
    def _request(self, method: str, path: str, body: Any = None) -> Dict[str, Any]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        last_error: Optional[PiecesError] = None
        for attempt in range(self.retries + 1):
            req = urllib.request.Request(self.base_url + path, data=data, method=method)
            req.add_header("Authorization", f"Bearer {self.token}")
            req.add_header("Accept", "application/json")
            if data is not None:
                req.add_header("Content-Type", "application/json")
            try:
                with self._open(req, timeout=self.timeout) as resp:
                    return json.loads(resp.read().decode("utf-8") or "{}")
            except urllib.error.HTTPError as e:
                error = self._error_from_response(e.code, e.read())
                # Only server-side failures and timeouts are retried; a 4xx/422 will not change.
                if e.code < 500 or attempt == self.retries:
                    raise error
                last_error = error
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                reason = getattr(e, "reason", e)
                is_timeout = isinstance(reason, TimeoutError) or "timed out" in str(reason)
                cls = PiecesTimeout if is_timeout else PiecesUnavailable
                last_error = cls(f"pieces-runner request failed: {reason}")
                if attempt == self.retries:
                    raise last_error
            time.sleep(self.backoff * (2 ** attempt) + random.uniform(0, self.backoff / 2))
        raise last_error or PiecesUnavailable("pieces-runner request failed")

    @staticmethod
    def _error_from_response(status: int, raw: bytes) -> PiecesError:
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            payload = {"error": raw[:200].decode("utf-8", "replace")}
        cls = _STATUS_ERRORS.get(status, PiecesUnavailable if status >= 500 else PiecesError)
        return cls(payload.get("error") or f"HTTP {status}", status=status, step=payload.get("step"), details=payload.get("details"))
