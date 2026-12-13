"""The refusal codes a bridge reports after it has stored a call: each settles once,
survives a lost reply and a duplicate report, and leaves one redacted history entry."""

import pytest
import pytest_asyncio

from buildapp.db_test_support import (
    create_skrift_tables,
    engine_for,
    in_memory_session_maker,
)
from buildapp.webhook_queue import AckResult, FinalOutcome
from buildapp.webhook_queue_test_support import (
    FakeClock,
    call,
    paired_device,
    queue_over,
    registration,
    seal,
)

pytestmark = pytest.mark.asyncio

BRIDGE_REFUSALS = ["target_closed", "delivery_failed"]


@pytest_asyncio.fixture
async def sessions():
    maker = in_memory_session_maker()
    await create_skrift_tables(engine_for(maker))
    yield maker
    await engine_for(maker).dispose()


@pytest.mark.parametrize("code", BRIDGE_REFUSALS)
async def test_a_bridge_refusal_settles_once_from_a_stored_receipt(sessions, code):
    queue = queue_over(sessions, FakeClock())
    device = await paired_device(sessions)
    hook = await queue.register(device.actor, registration())
    receipt = await queue.accept(await queue.authenticate(hook.secret), call(), seal)
    assert (
        await queue.mark_stored(device.actor, receipt.delivery_id) is AckResult.APPLIED
    )

    outcome = FinalOutcome("refused", code)
    assert (
        await queue.settle(device.actor, receipt.delivery_id, outcome)
        is AckResult.APPLIED
    )
    # The reply was lost: the bridge reports the same outcome again after reconnecting.
    assert (
        await queue.settle(device.actor, receipt.delivery_id, outcome)
        is AckResult.ALREADY_APPLIED
    )
    # A duplicate report with another outcome cannot rewrite history.
    assert (
        await queue.settle(device.actor, receipt.delivery_id, FinalOutcome("delivered"))
        is AckResult.REFUSED
    )

    [summary] = await queue.hooks(device.actor)
    assert (summary.pending_count, summary.stored_count) == (0, 0)
    [entry] = (await queue.calls(device.actor, hook.hook_id)).calls
    assert (entry.status, entry.failure_code) == ("refused", code)
    assert not hasattr(entry, "envelope")


@pytest.mark.parametrize("status", ["delivered", "script_failed"])
@pytest.mark.parametrize("code", BRIDGE_REFUSALS)
async def test_bridge_refusal_codes_belong_only_to_refused(status, code):
    with pytest.raises(ValueError):
        FinalOutcome(status, code)


async def test_unknown_refusal_codes_stay_rejected():
    with pytest.raises(ValueError):
        FinalOutcome("refused", "target_gone")
