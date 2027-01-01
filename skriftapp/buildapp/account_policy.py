"""Manage Build account policy with the hosted operator's database access."""

from __future__ import annotations

import argparse
import asyncio
from contextlib import asynccontextmanager
import json
import os
import sys
from dataclasses import asdict
from uuid import UUID

from skrift.db.models.user import User
from sqlalchemy import select, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from buildapp.accounts import AccountPolicyValues, account_policy
from buildapp.dev_bootstrap import dev_database_url, dev_engine, verify_dev_connection
from buildapp.models import AccountPolicy, AccountPolicyAudit
from buildapp.plans import PLANS


PROD_DATABASE_HOSTS = {"build-postgres", "build-postgres.8ly.svc.cluster.local"}


class PolicyChangeRefused(Exception):
    """An operator request that is invalid for the target account."""


def prod_database_url() -> str:
    from skrift.config import get_settings

    settings = get_settings()
    if settings.auth.redirect_base_url != "https://getbuild.ing":
        raise PolicyChangeRefused("requires production issuer configuration")
    url = make_url(settings.db.url)
    if not (
        url.drivername == "postgresql+asyncpg"
        and url.host in PROD_DATABASE_HOSTS
        and url.port in (None, 5432)
        and url.username == url.database == "build"
        and not url.query
        and settings.db.db_schema is None
    ):
        raise PolicyChangeRefused("requires production database configuration")
    return settings.db.url


def prod_engine(url: str):
    return create_async_engine(url, poolclass=NullPool)


async def verify_prod_connection(connection) -> None:
    if connection.dialect.name == "postgresql" and await connection.scalar(text("""
        SELECT current_user = 'build' AND session_user = 'build'
          AND current_database() = 'build'
          AND current_schemas(false) = ARRAY['public']::name[]
    """)):
        return
    raise PolicyChangeRefused("requires production database identity and schema")


@asynccontextmanager
async def policy_session(url: str, environment: str):
    engine_factory, verify = {
        "dev": (dev_engine, verify_dev_connection),
        "prod": (prod_engine, verify_prod_connection),
    }[environment]
    engine = engine_factory(url)
    try:
        async with async_sessionmaker(engine)() as db:
            await verify(await db.connection())
            yield db
    finally:
        await engine.dispose()


async def account_for_change(
    db: AsyncSession, user_id: UUID, withdrawal_only: bool, dry_run: bool,
) -> None:
    # Lock the existing user even when there is no policy row. SQLite has no
    # row lock, so the offline operator fixture reserves its write transaction.
    statement = select(User.is_active).where(User.id == user_id)
    if not dry_run:
        if db.bind.dialect.name == "sqlite":
            await db.execute(text("BEGIN IMMEDIATE"))
        statement = statement.with_for_update()
    active = await db.scalar(statement)
    if active is None or (not active and not withdrawal_only):
        raise PolicyChangeRefused("policy change requires an active account in the selected issuer")


async def set_policy(
    url: str, user_id: UUID, actor: str, *, account_type: str | None = None,
    plan_id: str | None = None, turn_limit_bytes: int | str | None = None,
    tunnel_limit: int | str | None = None, tunnel_access: bool | None = None,
    build_webrtc: bool | None = None, build_tunnel: bool | None = None,
    dry_run: bool = False, environment: str = "dev",
) -> dict:
    if plan_id not in (None, "default") and plan_id not in PLANS:
        raise PolicyChangeRefused("unknown plan")
    overrides = (account_type, plan_id, turn_limit_bytes, tunnel_limit)
    if tunnel_access is not None and build_tunnel is not None:
        raise PolicyChangeRefused("choose one tunnel policy")
    grants = (build_webrtc, build_tunnel, tunnel_access)
    withdrawal_only = False in grants and True not in grants and all(value is None for value in overrides)
    async with policy_session(url, environment) as db:
        await account_for_change(db, user_id, withdrawal_only, dry_run)
        old = await account_policy(db, user_id)
        new = updated_policy(
            old, account_type, tunnel_access, plan_id, turn_limit_bytes, tunnel_limit,
            build_webrtc, build_tunnel,
        )
        report = {
            "environment": environment, "actor": actor, "user_id": str(user_id), "dry_run": dry_run,
            "changed": old != new, "old_policy": asdict(old), "new_policy": asdict(new),
        }
        if old != new and not dry_run:
            await db.merge(AccountPolicy(id=user_id, **report["new_policy"]))
            db.add(AccountPolicyAudit(
                target_user_id=user_id, actor=actor,
                old_policy=report["old_policy"], new_policy=report["new_policy"],
            ))
            if old.build_webrtc and not new.build_webrtc:
                from buildapp.turn_logins import revoke_account

                # Commit the withdrawal even if the optional queue needs the
                # worker's live-authority sweep to finish the revocation.
                await revoke_account(db, user_id)
            await db.commit()
        return report


async def lookup_prod_account(email: str) -> dict:
    async with policy_session(prod_database_url(), "prod") as db:
        result = await db.execute(select(User.id, User.is_active).where(User.email == email))
        account = result.one_or_none()
        if account is None:
            raise PolicyChangeRefused("no account matches the supplied email in the production issuer")
        return {"environment": "prod", "user_id": str(account.id), "active": account.is_active}


def override(previous, requested):
    if requested is None:
        return previous
    return None if requested == "default" else requested


def updated_policy(
    old: AccountPolicyValues, account_type: str | None, tunnel_access: bool | None,
    plan_id: str | None, turn_limit_bytes: int | str | None, tunnel_limit: int | str | None,
    build_webrtc: bool | None, build_tunnel: bool | None,
) -> AccountPolicyValues:
    webrtc = override(old.build_webrtc, build_webrtc)
    tunnel = override(old.build_tunnel, build_tunnel)
    legacy = old.tunnel_access
    if tunnel_access is not None:
        # A legacy promotion restores inheritance. A withdrawal is an explicit
        # denial, including when the user only had the invite default.
        legacy = tunnel_access
        tunnel = None if legacy else False
    elif build_tunnel is False:
        legacy = False  # Old issuers and workers must also see the withdrawal.
    return AccountPolicyValues(
        plan_id=override(old.plan_id, plan_id),
        turn_limit_bytes=override(old.turn_limit_bytes, turn_limit_bytes),
        tunnel_limit=override(old.tunnel_limit, tunnel_limit),
        account_type=old.account_type if account_type is None else account_type,
        tunnel_access=legacy,
        build_webrtc=webrtc,
        build_tunnel=tunnel,
        webrtc_revision=old.webrtc_revision + int(webrtc != old.build_webrtc),
        tunnel_revision=old.tunnel_revision + int((legacy, tunnel) != (old.tunnel_access, old.build_tunnel)),
        promotion_revision=old.promotion_revision + int(tunnel_access is True and not old.tunnel_access),
    )


def operator_actor(value: str) -> str:
    if not value or len(value) > 512 or not value.isprintable() or value != value.strip():
        raise argparse.ArgumentTypeError("invalid operator actor")
    return value


def limit_type(bits):
    def parse(value):
        if value == "default":
            return value
        limit = int(value)
        if not 0 <= limit < 2 ** (bits - 1):
            raise argparse.ArgumentTypeError("limit out of range")
        return limit

    return parse


def parse_args(argv):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    change = commands.add_parser("set", allow_abbrev=False)
    change.add_argument("--env", required=True, choices=("dev", "prod"))
    change.add_argument("--user-id", required=True, type=UUID)
    change.add_argument("--type", dest="account_type", choices=("member", "admin"))
    change.add_argument("--plan", dest="plan_id", choices=(*PLANS, "default"))
    change.add_argument("--turn-limit-bytes", type=limit_type(64))
    change.add_argument("--tunnel-limit", type=limit_type(32))
    change.add_argument("--build-webrtc", choices=("on", "off"))
    tunnel = change.add_mutually_exclusive_group()
    tunnel.add_argument("--build-tunnel", choices=("on", "off"))
    tunnel.add_argument("--tunnel-access", choices=("on", "off"))
    change.add_argument("--dry-run", action="store_true")
    change.add_argument("--actor", type=operator_actor, default=f"uid:{os.geteuid()}")
    change.add_argument("--authorize-prod", action="store_true")
    change.add_argument("--confirm-user-id", type=UUID)
    lookup = commands.add_parser("lookup", allow_abbrev=False, help="look up an exact email on stdin")
    lookup.add_argument("--env", required=True, choices=("prod",))
    args = parser.parse_args(argv)
    if args.command == "set":
        validate_change_args(change, args)
    return args


def validate_change_args(parser, args):
    fields = (
        args.account_type, args.tunnel_access, args.build_webrtc, args.build_tunnel,
        args.plan_id, args.turn_limit_bytes, args.tunnel_limit,
    )
    if all(value is None for value in fields):
        parser.error("supply an account type, access change, plan or limit")
    if args.env == "prod":
        if not args.authorize_prod:
            parser.error("production account set requires --authorize-prod")
        if args.confirm_user_id != args.user_id:
            parser.error("production account set requires --confirm-user-id matching --user-id")
    elif args.authorize_prod or args.confirm_user_id is not None:
        parser.error("production confirmation flags require --env prod")


async def run_command(args) -> dict:
    if args.command == "lookup":
        email = sys.stdin.read(257).removesuffix("\n")
        if not (1 <= len(email) <= 255 and email.isprintable() and "@" in email):
            raise PolicyChangeRefused("provide one email on stdin")
        return await lookup_prod_account(email)
    access = {"on": True, "off": False, None: None}
    url = prod_database_url() if args.env == "prod" else dev_database_url()
    return await set_policy(
        url, args.user_id, args.actor, account_type=args.account_type,
        plan_id=args.plan_id, turn_limit_bytes=args.turn_limit_bytes, tunnel_limit=args.tunnel_limit,
        tunnel_access=access[args.tunnel_access], build_webrtc=access[args.build_webrtc],
        build_tunnel=access[args.build_tunnel], dry_run=args.dry_run, environment=args.env,
    )


def main(argv=None) -> int:
    args = parse_args(argv)
    try:
        report = asyncio.run(run_command(args))
    except (RuntimeError, PolicyChangeRefused) as error:
        print(str(error), file=sys.stderr)
        return 1
    except Exception:
        print("account policy operation failed; inspect the operator environment", file=sys.stderr)
        return 1
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
