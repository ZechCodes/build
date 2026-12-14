"""Which pending calls a webhook socket may send now.

The window holds the calls on the wire and the backoff of calls that failed. A call
fails when the bridge nacks it or stays silent for ``resend_after``; it is offered
again after a backoff that doubles from ``retry_base`` up to ``retry_cap``. Failures
are per connection: they never touch the queue's row, so a call stays pending until
the bridge stores it or the sweep expires it.

Fairness: at most ``per_hook`` calls of one hook are in flight, so a blocked hook
cannot hold the whole window, and the recovery cursor moves across passes, so a call
behind a long backlog is reached within a bounded number of passes.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass

from buildapp.webhook_queue_views import RecoveredDelivery


@dataclass(frozen=True)
class DeliveryLimits:
    resend_after: float = 30.0
    retry_base: float = 2.0
    retry_cap: float = 60.0
    poll_every: float = 15.0
    in_flight: int = 32
    per_hook: int = 8
    page_size: int = 100
    max_pages: int = 10

    def backoff(self, failures: int) -> float:
        return min(self.retry_base * 2 ** (failures - 1), self.retry_cap)


@dataclass
class _Sent:
    hook_id: str
    at: float


class DeliveryWindow:
    def __init__(self, limits: DeliveryLimits) -> None:
        self._limits = limits
        self._sent: dict[str, _Sent] = {}
        self._failures: Counter[str] = Counter()
        self._due: dict[str, float] = {}
        self._finished: set[str] = set()
        self._seen: set[str] = set()

    @property
    def full(self) -> bool:
        return len(self._sent) >= self._limits.in_flight

    def may_send(self, delivery: RecoveredDelivery, now: float) -> bool:
        """Not finished, not on the wire, not backing off and its hook has room."""
        key = delivery.delivery_id
        self._seen.add(key)
        if key in self._finished or key in self._sent or self._due.get(key, 0.0) > now:
            return False
        return self._in_flight_for(delivery.hook_id) < self._limits.per_hook

    def sent(self, delivery: RecoveredDelivery, now: float) -> None:
        self._sent[delivery.delivery_id] = _Sent(delivery.hook_id, now)
        self._due.pop(delivery.delivery_id, None)

    def failed(self, delivery_id: str, now: float) -> None:
        """Nacked, or silent too long: back off before offering it again. An id this
        window never offered is ignored, so a peer cannot grow its bookkeeping."""
        if not self._offered(delivery_id):
            return
        self._sent.pop(delivery_id, None)
        self._failures[delivery_id] += 1
        self._due[delivery_id] = now + self._limits.backoff(self._failures[delivery_id])

    def finished(self, delivery_id: str) -> None:
        """Stored (or no longer the bridge's to store): never offer it again. An id
        this window never offered is ignored."""
        if not self._offered(delivery_id):
            return
        self._sent.pop(delivery_id, None)
        self._failures.pop(delivery_id, None)
        self._due.pop(delivery_id, None)
        self._finished.add(delivery_id)

    def expire_silent(self, now: float) -> None:
        overdue = [
            key
            for key, sent in self._sent.items()
            if now - sent.at >= self._limits.resend_after
        ]
        for key in overdue:
            self.failed(key, now)

    def next_due(self, now: float) -> float:
        """Seconds until a resend falls due, at most one poll interval. A retry already
        due but held back by a full window waits for the receipt that frees room (a
        wake) rather than spinning."""
        moments = [sent.at + self._limits.resend_after for sent in self._sent.values()]
        moments += self._due.values()
        soonest = min(
            (moment for moment in moments if moment > now),
            default=now + self._limits.poll_every,
        )
        return min(soonest - now, self._limits.poll_every)

    def cycle_complete(self) -> None:
        """The cursor wrapped: forget calls the queue no longer lists as pending."""
        keep = self._seen | set(self._sent)
        self._finished &= keep
        self._due = {key: due for key, due in self._due.items() if key in keep}
        self._failures = Counter(
            {key: count for key, count in self._failures.items() if key in keep}
        )
        self._seen = set()

    def _offered(self, delivery_id: str) -> bool:
        return delivery_id in self._sent or delivery_id in self._seen

    def _in_flight_for(self, hook_id: str) -> int:
        return sum(1 for sent in self._sent.values() if sent.hook_id == hook_id)
