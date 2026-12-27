"""A signed-in client for one bridge's HTTP API, as the app would use it."""

import json
from pathlib import Path
import re
import ssl
import time
from urllib.parse import quote
from uuid import uuid4

import httpx

REPO = Path(__file__).resolve().parents[2]
RESOURCES = "desktop/src/bridge-http-resources.json"
REQUEST_SECONDS = 30
WRITE_SECONDS = 30
READ_SECONDS = 15
CHECK_SECONDS = 10
PROOF_SECONDS = 90
PROOF_PAUSE_SECONDS = 15
SIGNED_OUT = 401
SESSION_GONE = 404


class BridgeRefused(RuntimeError):
    def __init__(self, message, code=None, status=None):
        super().__init__(message)
        self.code = code
        self.status = status


class BridgeApi:
    """Calls the bridge's operations by name, such as `tasks.create`."""

    def __init__(self, checkout, issuer, origin, access_token, ca_file):
        resources = json.loads((checkout / RESOURCES).read_text())
        self.routes = {route["method"]: route for route in resources["operations"]}
        context = ssl.create_default_context(cafile=str(ca_file))
        self.client = httpx.Client(verify=context, timeout=REQUEST_SECONDS, trust_env=False)
        self.issuer = issuer
        self.origin = origin
        self.access_token = access_token
        self.sign_in()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.send("DELETE", f"/v1/sessions/{self.session}")
        self.client.close()

    def sign_in(self):
        self.headers = {"Origin": self.issuer, "Authorization": "Bearer " + patiently(self.bridge_token)}
        self.open_session()

    def open_session(self):
        self.session = self.send("POST", "/v1/sessions", {"api_range": "^3.0.0"})["session_id"]
        self.checked_at = time.monotonic()

    def bridge_token(self):
        """What the app does when someone adds a device by its address."""
        issuer = self.issuer
        account = {"Authorization": "Bearer " + self.access_token}
        challenge = checked(self.client.post(issuer + "/api/bridge-discovery/challenges",
                                             headers=account, json={"origin": self.origin}))
        proof = checked(self.client.post(self.origin + "/.well-known/build-bridge", headers={"Origin": issuer}, json={
            "challenge_id": challenge["challenge_id"], "nonce": challenge["nonce"]}))
        return checked(self.client.post(issuer + "/api/bridge-discovery/complete", headers=account, json={
            "challenge_id": challenge["challenge_id"], "proof": proof["proof"]}))["access_token"]

    def has(self, method):
        return method in self.routes

    def send(self, verb, path, body=None, **headers):
        response = self.client.request(verb, self.origin + path, json=body, headers={**self.headers, **headers})
        return checked(response) if response.content else None

    def call(self, method, operation=None, **params):
        """The result. A write that names an `operation` is only accepted; see `finish`."""
        self.stay_signed_in()
        try:
            return self._call(method, operation, dict(params))
        except BridgeRefused as refusal:
            if refusal.status != SIGNED_OUT:
                raise
        self.come_back()  # The bridge turned the call away without acting on it, so asking again is safe.
        return self._call(method, operation, params)

    def read(self, method, **params):
        """Like `call`, but asks again while a change makes the bridge turn reads away. Never for a write."""
        deadline = time.monotonic() + READ_SECONDS
        while True:
            try:
                return self.call(method, **params)
            except BridgeRefused as refusal:
                if refusal.code != "unavailable" or time.monotonic() >= deadline:
                    raise
            time.sleep(0.05)

    def _call(self, method, operation, params):
        route = self.routes[method]
        path = re.sub(r"\{(\w+)\}", lambda name: quote(str(params.pop(name[1])), safe=""), route["path"])
        headers = {"X-Build-Session": self.session, "X-Build-Request-Id": str(uuid4()), "X-Build-Priority": "user"}
        if operation:
            headers["Idempotency-Key"] = operation
        answer = self.send(route["verb"], path, None if route["verb"] == "GET" else params, **headers)
        return answer.get("result", answer)

    def finish(self, method, **params):
        """For the writes that a bridge only carries out in the background."""
        operation = str(uuid4())
        self.call(method, operation=operation, **params)
        deadline = time.monotonic() + WRITE_SECONDS
        while time.monotonic() < deadline:
            row = self.write_status(operation)
            if row["state"] == "succeeded":
                return row["result"]
            if row["state"] == "failed":
                raise BridgeRefused(f"{method}: {json.dumps(row)[:400]}")
            time.sleep(0.05)
        raise TimeoutError(f"{method} did not finish")

    def write_status(self, operation):
        try:
            return self.call("writes.status", operation_ids=[operation])["operations"][0]
        except BridgeRefused as refusal:
            if refusal.code == "unavailable":  # The write itself was changing what may be read.
                return {"state": "executing"}
            raise

    def stay_signed_in(self):
        """Both the session and the token behind it run out during a long evaluation."""
        if time.monotonic() - self.checked_at < CHECK_SECONDS:
            return
        self.checked_at = time.monotonic()
        try:
            self.send("PATCH", f"/v1/sessions/{self.session}")
        except BridgeRefused as refusal:
            if refusal.status not in (SIGNED_OUT, SESSION_GONE):
                raise
            self.come_back()

    def come_back(self):
        """A session ends after half a minute without a word. The token lasts longer, and a new one costs the bridge a proof."""
        try:
            self.open_session()
        except BridgeRefused as refusal:
            if refusal.status != SIGNED_OUT:
                raise
            self.sign_in()


def patiently(ask):
    """Waits while a bridge has signed as many proofs as it will in a minute, for the app and the suite together.

    Asks seldom, because the bridge counts what it refuses too, and starts over each time, because a challenge runs out."""
    deadline = time.monotonic() + PROOF_SECONDS
    while True:
        try:
            return ask()
        except BridgeRefused as refusal:
            if refusal.code != "overloaded" or time.monotonic() >= deadline:
                raise
        time.sleep(PROOF_PAUSE_SECONDS)


def checked(response):
    body = response.json() if response.content else {}
    if response.is_error or (isinstance(body, dict) and body.get("error")):
        raise BridgeRefused(f"{response.request.method} {response.request.url.path}: {response.status_code} {response.text[:400]}",
                            body.get("error_code"), response.status_code)
    return body
