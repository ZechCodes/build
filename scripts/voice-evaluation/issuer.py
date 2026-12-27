"""The made-up account's own sign-in server, with one paired bridge per device."""

import argparse
import asyncio
import json
import os
from pathlib import Path
import sys
from uuid import UUID

QUALIFICATION = Path(__file__).resolve().parents[1] / "bridge-http-qualification"
sys.path.insert(0, str(QUALIFICATION))

from fixture import (configure, create_certificates, generated_identity, private_write,  # noqa: E402
                     seeded_tokens, serve)

EMAIL = "voice-evaluation@example.com"
ACCESS_SECONDS = 6 * 60 * 60


async def seed(run_dir, issuer, names):
    """Create the account and its devices, and return what each bridge needs."""
    from buildapp.db_test_support import add_account, add_member, create_skrift_schema_in, file_session_maker
    from buildapp.models import Device
    from skrift.db.models.setting import Setting

    database = run_dir / "app.db"
    await create_skrift_schema_in(database)
    maker = file_session_maker(database)
    devices = []
    try:
        async with maker() as session:
            account = await add_account(session, EMAIL)
            await add_member(session, account, EMAIL)
            session.add(Setting(key="setup_completed_at", value="voice-evaluation"))
            for name in names:
                identity = {**generated_identity(issuer), "name": name}
                session.add(Device(id=UUID(identity["device_id"]), name=name, owner_user_id=account, approved=True,
                                   identity_public_key_b64=identity["identity_public_key_b64"],
                                   transport_public_key_b64=identity["transport"]["public_key_b64"]))
                devices.append(identity)
            await session.commit()
    finally:
        await maker.kw["bind"].dispose()
    return account, devices


def prepare(repo, run_dir, issuer, names):
    create_certificates(run_dir)
    account, devices = asyncio.run(seed(run_dir, issuer, names))
    private_write(run_dir / "account.json", json.dumps({
        "issuer": issuer, "email": EMAIL, "accessToken": seeded_tokens(account, EMAIL, ACCESS_SECONDS)["access_token"],
        "devices": [{"name": device["name"], "id": device["device_id"], "identity": device} for device in devices],
    }))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["prepare", "serve"])
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--run-dir", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--device", action="append", default=[])
    args = parser.parse_args()
    run_dir = args.run_dir.resolve()
    os.environ.update(SKRIFT_ENV="dev", HOME=str(run_dir / "home"), TMPDIR=str(run_dir / "tmp"))
    sys.path.insert(0, str(args.repo.resolve() / "skriftapp"))
    issuer = f"https://localhost:{args.port}"
    configure(args.repo.resolve(), run_dir, issuer)
    os.chdir(run_dir)
    from skrift.asgi import create_app
    app = create_app()
    if args.command == "prepare":
        prepare(args.repo, run_dir, issuer, args.device)
    else:
        asyncio.run(serve(app, run_dir, args.port))


if __name__ == "__main__":
    main()
