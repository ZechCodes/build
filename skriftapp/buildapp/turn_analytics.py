"""Cloudflare account analytics. Query estimates and their account-specific limits."""

from dataclasses import dataclass, field
from datetime import datetime, timedelta

from buildapp.turn_models import PROVIDER, UNTAGGED

STEP = timedelta(minutes=5)
LIMIT = 10000
QUERY = """
query Turn($account: string!, $key: string!, $start: Time!, $end: Time!, $limit: uint64!) {
  viewer {
    accounts(filter: {accountTag: $account}) {
      detail: callsTurnUsageAdaptiveGroups(
        filter: {keyId: $key, datetime_geq: $start, datetime_lt: $end}, limit: $limit
      ) {
        dimensions { keyId datetimeFiveMinutes customIdentifier }
        sum { egressBytes }
      }
      totals: callsTurnUsageAdaptiveGroups(
        filter: {keyId: $key, datetime_geq: $start, datetime_lt: $end}, limit: $limit
      ) {
        dimensions { keyId datetimeFiveMinutes }
        sum { egressBytes }
      }
    }
  }
}
"""


@dataclass(frozen=True)
class Config:
    environment: str
    account: str
    key: str
    token: str = field(repr=False)


SETTINGS = """
query Limits($account: string!) {
  viewer {
    accounts(filter: {accountTag: $account}) {
      settings {
        callsTurnUsageAdaptiveGroups { enabled notOlderThan maxDuration maxPageSize }
      }
    }
  }
}
"""


@dataclass(frozen=True)
class Limits:
    retention: timedelta
    duration: timedelta
    page_size: int


class FullPage(ValueError):
    """Retry a shorter interval before treating a page as complete."""


def _account(config, send, query, **variables):
    variables["account"] = config.account
    response = send(
        "https://api.cloudflare.com/client/v4/graphql",
        headers={"Authorization": f"Bearer {config.token}"},
        json={"query": query, "variables": variables}, timeout=10, allow_redirects=False,
    )
    if response.status_code != 200:
        raise ValueError("analytics HTTP error")
    data = response.json()
    if data.get("errors"):
        raise ValueError("incomplete analytics")
    account, = data["data"]["viewer"]["accounts"]
    return account


def read_limits(config, send):
    advertised = _account(config, send, SETTINGS)["settings"]["callsTurnUsageAdaptiveGroups"]
    names = ("notOlderThan", "maxDuration", "maxPageSize")
    if any(type(advertised[n]) is not int or advertised[n] < 1 for n in names):
        raise ValueError("invalid analytics limits")
    if not advertised["enabled"]:
        raise ValueError("analytics disabled")
    return Limits(
        timedelta(seconds=advertised["notOlderThan"]),
        timedelta(seconds=advertised["maxDuration"]),
        min(advertised["maxPageSize"], LIMIT),
    )


def read_window(config, send, start: datetime, end: datetime, limit: int):
    try:
        account = _account(config, send, QUERY, key=config.key, start=start.isoformat(),
                           end=end.isoformat(), limit=limit)
        detail = _groups(account["detail"], config.key, start, end, True, limit)
        totals = _groups(account["totals"], config.key, start, end, False, limit)
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError("invalid analytics result") from exc
    if {t for t, _ in detail} - {t for t, _ in totals}:
        raise ValueError("missing key totals")
    return detail, totals


def _groups(rows, key, start, end, detail, limit):
    # Cloudflare's adaptive sums are already estimates. Never scale by a sample rate.
    if not isinstance(rows, list):
        raise ValueError("missing groups")
    if len(rows) >= limit:
        raise FullPage("possibly truncated groups")
    groups = {}
    for row in rows:
        dims = row["dimensions"]
        t = datetime.fromisoformat(dims["datetimeFiveMinutes"])
        if dims["keyId"] != key or not start <= t < end or (t - start) % STEP:
            raise ValueError("group outside requested key or window")
        tag = dims["customIdentifier"] if detail else PROVIDER
        if tag is None:
            tag = UNTAGGED
        size = row["sum"]["egressBytes"]
        if not isinstance(tag, str) or type(size) is not int or not 0 <= size < 2**63:
            raise ValueError("invalid group")
        if groups.setdefault((t, tag), size) != size:
            raise ValueError("conflicting duplicate")
    return groups
