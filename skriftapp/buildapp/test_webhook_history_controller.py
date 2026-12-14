"""The device's signed history reads over HTTP: ``POST /hooks/{hook_id}/calls`` and
``POST /hooks/list``, each ``{cursor, limit}``-paged with opaque bound cursors."""

import logging
from datetime import timedelta

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from buildapp import test_webhook_device_controller as device_routes
from buildapp.webhook_ingress_test_support import repair_signing_device, signing_device
from buildapp.webhook_intake_controller import INTAKE_PATH, TOKEN_HEADER
from buildapp.webhook_queue import DELIVERY_TTL

pytestmark = pytest.mark.asyncio

# The device route tests' app, signing bridge and fixtures, shared as module attributes.
HOOK, Bridge = device_routes.HOOK, device_routes.Bridge
sessions, clock, client, bridge = device_routes.sessions, device_routes.clock, device_routes.client, device_routes.bridge

CALL_FIELDS = {
    "delivery_id", "status", "received_at_ms", "expires_at_ms", "stored_at_ms",
    "closed_at_ms", "closed_code", "settled_at_ms", "failure_code", "body_bytes",
}
SENDER_SIGNATURE = "sha256=" + "ab" * 32
BODY = b'{"ref": "refs/heads/main", "token": "body-secret-value"}'


async def registered(bridge, **fields):
    await bridge.call("POST", "/recipient-keys", bridge.key_registration(1, X25519PrivateKey.generate()))
    return (await bridge.call("POST", "/hooks", {**HOOK, **fields})).json()


async def send(client, hook, delivery="sender-key-one"):
    reply = await client.post(INTAKE_PATH, content=BODY, headers={
        TOKEN_HEADER: hook["secret"], "X-Hub-Signature-256": SENDER_SIGNATURE, "X-GitHub-Delivery": delivery,
    })
    assert reply.status_code == 202
    return reply.json()


def calls_of(bridge, hook_id, cursor=None, limit=10):
    return bridge.call("POST", f"/hooks/{hook_id}/calls", {"cursor": cursor, "limit": limit})


def hooks_of(bridge, project_id=None, cursor=None, limit=10):
    return bridge.call("POST", "/hooks/list", {"project_id": project_id, "cursor": cursor, "limit": limit})


async def test_recent_calls_are_redacted_and_newest_first(bridge, client, clock):
    hook = await registered(bridge)
    first = await send(client, hook, "sender-key-one")
    clock.advance(timedelta(seconds=1))
    second = await send(client, hook, "sender-key-two")
    reply = await calls_of(bridge, hook["hook_id"])
    assert reply.status_code == 200
    assert reply.headers["cache-control"] == "no-store" and reply.headers["referrer-policy"] == "no-referrer"
    page = reply.json()
    assert set(page) == {"calls", "next_cursor"} and page["next_cursor"] is None
    assert [c["delivery_id"] for c in page["calls"]] == [second["delivery_id"], first["delivery_id"]]
    newest = page["calls"][0]
    assert set(newest) == CALL_FIELDS
    assert newest["status"] == "pending" and newest["received_at_ms"] == second["received_at_ms"]
    assert newest["expires_at_ms"] == second["received_at_ms"] + DELIVERY_TTL // timedelta(milliseconds=1)
    assert newest["body_bytes"] == len(BODY)
    for value in ("body-secret-value", SENDER_SIGNATURE, "sender-key-one", hook["secret"]):
        assert value not in reply.text


async def test_calls_page_with_a_cursor_and_a_deleted_hook_keeps_its_history(bridge, client):
    hook = await registered(bridge)
    sent = [await send(client, hook, f"d-{n}") for n in range(3)]
    first = (await calls_of(bridge, hook["hook_id"], limit=2)).json()
    assert len(first["calls"]) == 2 and isinstance(first["next_cursor"], str)
    await bridge.call("POST", f"/hooks/{hook['hook_id']}/delete", {"expected_pending": 3, "operation_id": "del-1"})
    rest = (await calls_of(bridge, hook["hook_id"], first["next_cursor"], 2)).json()
    seen = [c["delivery_id"] for c in first["calls"] + rest["calls"]]
    assert sorted(seen) == sorted(s["delivery_id"] for s in sent) and rest["next_cursor"] is None
    assert {(c["status"], c["closed_code"]) for c in rest["calls"]} == {("cancelled", "hook_revoked")}
    assert all(isinstance(c["closed_at_ms"], int) for c in rest["calls"])


async def test_inventory_rows_carry_the_newest_call(bridge, client, clock):
    hook = await registered(bridge)
    await send(client, hook, "sender-key-one")
    clock.advance(timedelta(seconds=1))
    newest = await send(client, hook, "sender-key-two")
    [row] = (await hooks_of(bridge)).json()["hooks"]
    [call] = (await calls_of(bridge, hook["hook_id"], limit=1)).json()["calls"]
    assert row["last_call"] == call and call["delivery_id"] == newest["delivery_id"]
    assert row["pending_count"] == 2


async def test_a_cursor_moved_to_another_hook_or_method_conflicts(bridge, client):
    hook = await registered(bridge)
    other = (await bridge.call("POST", "/hooks", {**HOOK, "registration_key": "reg-2"})).json()
    for n in range(2):
        await send(client, hook, f"d-{n}")
    cursor = (await calls_of(bridge, hook["hook_id"], limit=1)).json()["next_cursor"]
    moved = await calls_of(bridge, other["hook_id"], cursor, 1)
    assert moved.status_code == 409 and moved.json() == {"error": "cursor_conflict"}
    as_inventory = await hooks_of(bridge, cursor=cursor, limit=1)
    assert as_inventory.status_code == 409 and as_inventory.json() == {"error": "cursor_conflict"}


async def test_another_devices_hook_is_not_found(bridge, sessions):
    hook = await registered(bridge)
    other = Bridge(bridge.client, await signing_device(sessions))
    reply = await calls_of(other, hook["hook_id"])
    assert reply.status_code == 404 and reply.json() == {"error": "hook_not_found"}


@pytest.mark.parametrize(
    "payload",
    [
        {"cursor": None},
        {"cursor": None, "limit": 10, "extra": 1},
        {"cursor": None, "limit": 0},
        {"cursor": None, "limit": 101},
        {"cursor": None, "limit": True},
        {"cursor": 5, "limit": 10},
        [],
    ],
)
async def test_malformed_calls_requests_are_refused(bridge, payload):
    hook = await registered(bridge)
    reply = await bridge.call("POST", f"/hooks/{hook['hook_id']}/calls", payload)
    assert reply.status_code == 400 and reply.json() == {"error": "invalid_request"}


async def test_the_calls_read_is_signed(bridge):
    hook = await registered(bridge)
    path = bridge.root() + f"/hooks/{hook['hook_id']}/calls"
    reply = await bridge.client.post(path, json={"cursor": None, "limit": 10})
    assert reply.status_code == 401 and reply.json() == {"error": "device_proof_refused"}


async def test_inventory_pages_by_project_with_the_hook_summary(bridge):
    await registered(bridge, registration_key="a-0", project_id="proj-a")
    for n in range(1, 3):
        await bridge.call("POST", "/hooks", {**HOOK, "registration_key": f"a-{n}", "project_id": "proj-a"})
    await bridge.call("POST", "/hooks", {**HOOK, "registration_key": "b-0", "project_id": "proj-b"})
    first = (await hooks_of(bridge, "proj-a", limit=2)).json()
    assert set(first) == {"hooks", "next_cursor"} and len(first["hooks"]) == 2
    rest = (await hooks_of(bridge, "proj-a", first["next_cursor"], 2)).json()
    assert len(rest["hooks"]) == 1 and rest["next_cursor"] is None
    listed = {h["hook_id"]: h for h in (await bridge.call("GET", "/hooks")).json()["hooks"]}
    for summary in first["hooks"] + rest["hooks"]:
        assert summary == {**listed[summary["hook_id"]], "last_call": None} and "secret" not in summary
    unfiltered = (await hooks_of(bridge, limit=100)).json()
    assert len(unfiltered["hooks"]) == 4
    wrong_scope = await hooks_of(bridge, "proj-b", first["next_cursor"], 2)
    assert wrong_scope.status_code == 409 and wrong_scope.json() == {"error": "cursor_conflict"}


async def test_a_replaced_pairing_keeps_its_owners_history_and_its_old_cursors_conflict(bridge, client, sessions):
    hook = await registered(bridge)
    await bridge.call("POST", "/hooks", {**HOOK, "registration_key": "reg-2"})
    sent = await send(client, hook)
    cursor = (await hooks_of(bridge, limit=1)).json()["next_cursor"]
    repaired = Bridge(bridge.client, await repair_signing_device(sessions, bridge.device))
    listing = (await hooks_of(repaired)).json()
    assert {h["state"] for h in listing["hooks"]} == {"pairing_replaced"} and len(listing["hooks"]) == 2
    assert (await repaired.call("GET", "/hooks")).json() == {"hooks": []}
    [old_call] = (await calls_of(repaired, hook["hook_id"])).json()["calls"]
    assert old_call["delivery_id"] == sent["delivery_id"]
    stale = await hooks_of(repaired, cursor=cursor, limit=1)
    assert stale.status_code == 409 and stale.json() == {"error": "cursor_conflict"}


@pytest.mark.parametrize(
    "payload",
    [
        {"cursor": None, "limit": 10},
        {"project_id": None, "cursor": None, "limit": 0},
        {"project_id": "bad project", "cursor": None, "limit": 10},
        {"project_id": None, "cursor": None, "limit": 10, "extra": True},
    ],
)
async def test_malformed_inventory_requests_are_refused(bridge, payload):
    reply = await bridge.call("POST", "/hooks/list", payload)
    assert reply.status_code == 400 and reply.json() == {"error": "invalid_request"}


async def test_existing_routes_still_answer(bridge):
    hook = await registered(bridge)
    assert (await bridge.call("GET", "/hooks")).status_code == 200
    rotated = await bridge.call("POST", f"/hooks/{hook['hook_id']}/rotate", {"mode": "immediate", "operation_id": "o"})
    assert rotated.status_code == 200


async def test_history_reads_log_no_cursor_or_proof(bridge, client, caplog):
    hook = await registered(bridge)
    for n in range(2):
        await send(client, hook, f"d-{n}")
    with caplog.at_level(logging.DEBUG):
        cursor = (await calls_of(bridge, hook["hook_id"], limit=1)).json()["next_cursor"]
        await calls_of(bridge, "00000000-0000-0000-0000-000000000000", cursor, 1)
        await hooks_of(bridge, cursor=cursor)
    for value in (cursor, "Build-Device", hook["secret"]):
        assert value not in caplog.text
