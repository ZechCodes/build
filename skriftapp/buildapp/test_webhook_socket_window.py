"""The delivery window's timing on its own, with an explicit clock."""

from datetime import datetime, timezone

from buildapp.webhook_queue_views import RecoveredDelivery
from buildapp.webhook_socket_window import DeliveryLimits, DeliveryWindow

LIMITS = DeliveryLimits(
    resend_after=10, retry_base=1, retry_cap=4, poll_every=15, in_flight=4, per_hook=1
)
NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)


def delivery(delivery_id: str, hook_id: str = "hook-1") -> RecoveredDelivery:
    return RecoveredDelivery(
        delivery_id, hook_id, "project-1", "agent-1", "rev-1", 0, 3, NOW, NOW, b"sealed"
    )


def test_backoff_doubles_up_to_its_cap():
    assert [LIMITS.backoff(failures) for failures in range(1, 6)] == [1, 2, 4, 4, 4]


def test_a_due_retry_held_back_by_its_hook_does_not_spin():
    window = DeliveryWindow(LIMITS)
    blocked, holder = delivery("a"), delivery("b")
    window.sent(blocked, 0)
    window.failed("a", 0)
    window.sent(holder, 0.5)
    assert not window.may_send(
        blocked, 5
    )  # due since 1, but the hook's one slot is taken
    assert window.next_due(5) == 5.5  # the holder's resend, not zero


def test_an_idle_window_waits_one_poll():
    assert DeliveryWindow(LIMITS).next_due(0) == LIMITS.poll_every


def test_a_silent_call_is_failed_after_resend_after():
    window = DeliveryWindow(LIMITS)
    window.sent(delivery("a"), 0)
    window.expire_silent(9.9)
    assert not window.may_send(delivery("a"), 9.9)
    window.expire_silent(10)
    assert not window.may_send(delivery("a"), 10.5)
    assert window.may_send(delivery("a"), 11)


def test_a_finished_call_is_never_offered_again_until_the_queue_drops_it():
    window = DeliveryWindow(LIMITS)
    window.sent(delivery("a"), 0)
    window.finished("a")
    assert not window.may_send(delivery("a"), 100)
    window.cycle_complete()  # "a" was seen this cycle, so it is remembered
    window.cycle_complete()  # not listed for a whole cycle: forgotten
    assert window.may_send(delivery("a"), 100)


def test_a_nack_for_a_call_never_offered_schedules_nothing():
    window = DeliveryWindow(LIMITS)
    for n in range(1000):
        window.failed(f"ghost-{n}", 0)
    assert window.next_due(0) == LIMITS.poll_every


def test_a_receipt_for_a_call_never_offered_is_not_remembered():
    window = DeliveryWindow(LIMITS)
    window.finished("ghost")
    assert window.may_send(delivery("ghost"), 0)
