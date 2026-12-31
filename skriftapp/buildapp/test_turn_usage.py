"""Monthly estimates across key changes, account deletion, coverage and UTC boundaries."""

from datetime import UTC, datetime, timedelta

import pytest
from skrift.db.models.user import User
from sqlalchemy import delete

from buildapp import turn_usage
from buildapp.db_test_support import add_account, create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.turn_models import PROVIDER, UNTAGGED, TurnBucket, TurnTag


NOW = datetime(2027, 1, 1, 0, 30, tzinfo=UTC)


def bucket(tag, amount, minutes=5, key="key-one", environment="dev"):
    return TurnBucket(
        environment=environment, bucket=NOW - timedelta(minutes=minutes),
        key_id=key, tag=tag, egress_bytes=amount, polled_at=NOW, delay_seconds=20,
    )


@pytest.mark.asyncio
async def test_report_reconciles_independent_sampled_totals_and_leaves_no_identifiers():
    maker = in_memory_session_maker()
    engine = engine_for(maker)
    await create_skrift_tables(engine)
    async with maker() as db:
        a = await add_account(db, "a@example.test")
        b = await add_account(db, "b@example.test")
        db.add_all([
            TurnTag(user_id=a, environment="dev", tag="a"*32),
            TurnTag(user_id=b, environment="dev", tag="b"*32),
            bucket(PROVIDER, 900), bucket(UNTAGGED, 20), bucket("a"*32, 150),
            bucket("b"*32, 700), bucket("c"*32, 10),
            bucket("a"*32, 50, key="key-two"), bucket(PROVIDER, 50, key="key-two"),
            bucket(PROVIDER, 2000, 35), bucket("a"*32, 2000, 35),
            bucket(PROVIDER, 5000, environment="prod"),
        ])
        await db.commit()
        report = await turn_usage.report(db, None, NOW)
        assert report["month"] == "2027-01"
        assert report["accounts"] == [
            {"account_id": str(b), "egress_bytes": 700},
            {"account_id": str(a), "egress_bytes": 200},
        ]
        assert report["provider_bytes"] == 950
        assert report["unknown_bytes"] == 10 and report["untagged_bytes"] == 20
        assert report["reconciliation_delta_bytes"] == 20
        assert report["max_reporting_delay_seconds"] == 20
        assert report["covered_buckets"] == 1 and report["estimated"]
        assert report["max_egress_bytes"] == 700 and report["median_egress_bytes"] == 450
        assert all(secret not in str(report) for secret in ["example.test", "a"*32, "key-one"])
        assert (await turn_usage.report(db, "2026-12", NOW))["provider_bytes"] == 2000
        assert (await turn_usage.report(db, "2026-11", NOW))["provider_bytes"] is None
        await db.execute(delete(TurnTag).where(TurnTag.user_id == b))
        await db.execute(delete(User).where(User.id == b))
        assert (await turn_usage.report(db, None, NOW))["unknown_bytes"] == 710
    await engine.dispose()


@pytest.mark.parametrize("month", ["", "2027-1", "2026-12-01", "9999-12", "0000-01", "2001-13"])
def test_invalid_month(month):
    with pytest.raises(ValueError):
        turn_usage.month_bounds(month, NOW)


def test_operator_errors_cannot_disclose_credentials(monkeypatch, capsys):
    def broken():
        raise ValueError("sensitive")
    monkeypatch.setattr(turn_usage, "dev_database_url", broken)
    assert turn_usage.main(["report"]) == 1
    assert "sensitive" not in capsys.readouterr().err
