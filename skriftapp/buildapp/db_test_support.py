"""The database and ASGI wiring the tests share, so no test file copies another's
fixture.

One in-memory database (StaticPool, so every session in a test reaches the same
connection), one schema builder, one account factory, one alpha-membership factory,
one Litestar builder for every route the tests drive over HTTP, the three moves every
membership-gated HTTP spec makes over a client (enrol a member, sign out, revoke the
alpha), and one jinja environment for the admin templates. The pytest fixtures over
these live in ``conftest.py``."""

from __future__ import annotations

import sqlite3
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, closing
from pathlib import Path
from uuid import UUID, uuid4

from jinja2 import ChoiceLoader, DictLoader, Environment, FileSystemLoader
from litestar import Litestar
from litestar.di import Provide
from litestar.middleware.session.client_side import CookieBackendConfig
from litestar.testing import TestClient
from litestar.template import TemplateConfig
from skrift.auth.services import invalidate_user_permissions_cache
from skrift.auth.session_keys import SESSION_USER_ID
from skrift.db.base import Base
from skrift.db.models.role import Role, RolePermission
from skrift.db.models.user import User
from sqlalchemy import DDL, select
from sqlalchemy.engine import URL, make_url
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import NullPool, StaticPool

from buildapp import invites
from buildapp.clock import utc_now
from buildapp.models import Invite

IN_MEMORY_DATABASE_URL = "sqlite+aiosqlite:///:memory:"
MEMBER_ADDRESS = "member@example.com"
SESSION_SECRET = b"0123456789abcdef0123456789abcdef"
ADMINISTRATOR = "administrator"
ADMIN_BASE_TEMPLATE = "admin/base.html"
ADMIN_BASE_STUB = "{% block admin_content %}{% endblock %}"
TEMPLATES_DIR = Path(__file__).resolve().parent.parent / "templates"


def in_memory_session_maker() -> async_sessionmaker[AsyncSession]:
    """A session maker over a fresh in-memory database."""
    engine = _new_engine(IN_MEMORY_DATABASE_URL, poolclass=StaticPool)
    return session_maker_for(engine)


def file_session_maker(database: Path) -> async_sessionmaker[AsyncSession]:
    """Independent connections to one throwaway file, for competing transactions."""
    engine = _new_engine(f"sqlite+aiosqlite:///{database}")
    return session_maker_for(engine)


def live_session_maker(database: Path) -> async_sessionmaker[AsyncSession]:
    """``file_session_maker`` for tests that hang up on a live socket session.

    Hanging up can cancel a query, and SQLite then holds its read lock until the
    dead cursor is garbage collected. WAL mode keeps a reader from blocking a commit,
    as in production's PostgreSQL. Two writers still conflict."""
    with closing(sqlite3.connect(database)) as connection:
        connection.execute("PRAGMA journal_mode=WAL")
    return file_session_maker(database)


def postgres_proof_engine(url: str | URL) -> AsyncEngine:
    """One disposable PostgreSQL connection; callers validate local proof URLs."""
    return _new_engine(url, poolclass=NullPool)


def postgres_request_pool(url: URL, *, pool_size: int, pool_timeout: float) -> AsyncEngine:
    """A bounded request pool over a caller's disposable PostgreSQL database."""
    return _new_engine(url, pool_size=pool_size, max_overflow=0, pool_timeout=pool_timeout)


@asynccontextmanager
async def disposable_postgres_database(raw_url: str, *, role: str) -> AsyncIterator[AsyncEngine]:
    """Isolate a proof in a fresh database on an explicitly named local test server."""
    url = make_url(raw_url)
    assert url.drivername == "postgresql+asyncpg" and not url.query
    assert url.host in {"localhost", "127.0.0.1", "::1"}
    assert url.database == url.username == role
    database = f"{role}_{uuid4().hex}"
    admin = postgres_proof_engine(url)
    try:
        async with admin.connect() as connection:
            connection = await connection.execution_options(isolation_level="AUTOCOMMIT")
            name = {"database": connection.dialect.identifier_preparer.quote_identifier(database)}
            await connection.execute(DDL("CREATE DATABASE %(database)s", context=name))
            try:
                engine = postgres_proof_engine(url.set(database=database))
                try:
                    yield engine
                finally:
                    await engine.dispose()
            finally:
                await connection.execute(DDL("DROP DATABASE IF EXISTS %(database)s WITH (FORCE)", context=name))
    finally:
        await admin.dispose()


def session_maker_for(
    engine: AsyncEngine, *, info: dict[str, str] | None = None
) -> async_sessionmaker[AsyncSession]:
    """Sessions over an existing test engine, with optional witness metadata."""
    return async_sessionmaker(engine, expire_on_commit=False, info=info)


def _new_engine(url: str | URL, **options) -> AsyncEngine:
    """The one place a test database engine is built."""
    return create_async_engine(url, **options)


def engine_for(session_maker: async_sessionmaker[AsyncSession]) -> AsyncEngine:
    """The engine a maker was built over, so a caller carries one value rather than
    two and still gets to create its schema and dispose it."""
    return session_maker.kw["bind"]


async def create_skrift_tables(engine: AsyncEngine) -> None:
    """Every framework table plus buildapp's, so the real auth guard can resolve a
    user's roles the way it does in production."""
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)


async def create_skrift_schema_in(database: Path) -> None:
    """Skrift's whole schema in a SQLite file, for a test that runs the real app
    (``skrift.asgi.create_app``) over that file instead of its migrations."""
    engine = _new_engine(f"sqlite+aiosqlite:///{database}")
    await create_skrift_tables(engine)
    await engine.dispose()


async def add_account(session: AsyncSession, email: str, *, administrator: bool = False) -> UUID:
    user = User(id=uuid4(), email=email, name="Someone")
    if administrator:
        role = Role(id=uuid4(), name=ADMINISTRATOR)
        role.permissions.append(RolePermission(id=uuid4(), permission=ADMINISTRATOR))
        user.roles.append(role)
    session.add(user)
    await session.commit()
    invalidate_user_permissions_cache(user.id)
    return user.id


async def add_member(
    session: AsyncSession, user_id: UUID, email: str = MEMBER_ADDRESS
) -> Invite:
    """Make this account an alpha member the only way there is: issue an invite to its
    address and redeem it. Membership is the redeemed row, so no test hand-builds one.
    A test that made up the id gets the active account behind it too: only an active
    account is a member."""
    if await session.get(User, user_id) is None:
        session.add(User(id=user_id, email=email, name="Someone"))
    invite, _ = await invites.issue_invite(session, email, None, utc_now())
    assert invites.redeem(invite, user_id, email, utc_now()).ok
    await session.commit()
    return invite


def session_backend_config() -> CookieBackendConfig:
    return CookieBackendConfig(secret=SESSION_SECRET)


def asgi_app(
    route_handlers: list,
    *,
    session_maker: async_sessionmaker[AsyncSession],
    session_config: CookieBackendConfig | None = None,
    seed: Callable[[AsyncSession], Awaitable[None]] | None = None,
    template_config: TemplateConfig | None = None,
) -> Litestar:
    """The stack every route the tests drive over HTTP needs: a ``db_session``
    dependency over ``session_maker``, the whole schema built on startup, an optional
    ``seed`` run over it once, the cookie session a user id or CSRF token lives in when
    a route reads one, and both names the app reads its maker back through —
    ``make_session`` for a test that wants to look at the rows, ``session_maker_class``
    for the auth guard."""
    engine = engine_for(session_maker)

    async def provide_db_session() -> AsyncIterator[AsyncSession]:
        async with session_maker() as session:
            yield session

    async def create_tables(app: Litestar) -> None:
        await create_skrift_tables(engine)
        if seed is not None:
            async with session_maker() as session:
                await seed(session)

    async def dispose_engine(app: Litestar) -> None:
        await engine.dispose()

    app = Litestar(
        route_handlers=route_handlers,
        dependencies={"db_session": Provide(provide_db_session)},
        middleware=[session_config.middleware] if session_config else [],
        on_startup=[create_tables],
        on_shutdown=[dispose_engine],
        template_config=template_config,
    )
    app.state.make_session = session_maker
    app.state.session_maker_class = session_maker
    return app


def stored_invites(client: TestClient) -> list[Invite]:
    """Every invite row the app under test holds, read through its own session maker."""

    async def read() -> list[Invite]:
        async with client.app.state.make_session() as session:
            return await invites.all_invites(session)

    with client.portal() as portal:
        return portal.call(read)


def sign_in(client: TestClient, email: str, *, administrator: bool = False) -> UUID:
    """Create an account with this address and put it in the client's session."""

    async def create() -> UUID:
        async with client.app.state.make_session() as session:
            return await add_account(session, email, administrator=administrator)

    with client.portal() as portal:
        user_id = portal.call(create)
    client.set_session_data({SESSION_USER_ID: str(user_id)})
    return user_id


def sign_in_member(client: TestClient, email: str = MEMBER_ADDRESS) -> UUID:
    """Sign a fresh account in over the client and enrol it in the alpha — the one
    move every membership-gated route needs made before it will answer."""
    user_id = sign_in(client, email)

    async def enrol() -> None:
        async with client.app.state.make_session() as session:
            await add_member(session, user_id, email)

    with client.portal() as portal:
        portal.call(enrol)
    return user_id


def sign_out(client: TestClient) -> None:
    """Forget the session cookie, so whatever the client does next has no browser
    identity behind it."""
    client.cookies.clear()


def revoke_every_invite(client: TestClient) -> None:
    """Revoke the alpha for everyone the app under test knows — how a spec puts a
    member outside the gate they were just inside."""

    async def revoke() -> None:
        async with client.app.state.make_session() as session:
            for invite in (await session.execute(select(Invite))).scalars().all():
                invite.revoked_at = utc_now()
            await session.commit()

    with client.portal() as portal:
        portal.call(revoke)


def admin_template_environment() -> Environment:
    """The real admin templates with ``admin/base.html`` stubbed, so a template test
    renders the page under test and nothing of the framework's chrome."""
    return Environment(  # nosemgrep: python.flask.security.xss.audit.direct-use-of-jinja2.direct-use-of-jinja2
        loader=ChoiceLoader(
            [
                DictLoader({ADMIN_BASE_TEMPLATE: ADMIN_BASE_STUB}),
                FileSystemLoader(str(TEMPLATES_DIR)),
            ]
        ),
        autoescape=True,
    )
