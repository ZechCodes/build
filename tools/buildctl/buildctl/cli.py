"""The explicit-environment command line boundary."""

import argparse
import json
import os
from pathlib import Path
import re
import sys
from uuid import UUID

from .app import App, default_fetch
from .bridge import Bridge
from .migrate import Migrator
from .service import service_manager
from .registry import load_registry
from .runtime import BuildctlError, Runner, public_data, redact
from .workspace_location import set_workspace_location

MUTATIONS = {"deploy", "rollback", "pair", "prune", "workspace-location"}
PROD_KUBE_CONTEXT = "do-nyc1-production-hosting"
APP_POD = ["deployment/build-app", "--container", "app", "--"]


class CommandParser(argparse.ArgumentParser):
    def error(self, message):
        if self.prog.startswith("buildctl secrets") or getattr(self, "secret_context", False):
            self.exit(2, "invalid_arguments\n")
        super().error(message)

    def parse_args(self, args=None, namespace=None):
        parsed = super().parse_args(args, namespace)
        if parsed.group != "migrate" and not parsed.env:
            self.error("--env is required")
        if parsed.group == "migrate":
            if parsed.env:
                self.error("migrate uses explicit --from/--to; omit --env")
            if parsed.rollback and (
                parsed.dry_run or parsed.force or parsed.prod_stopped
            ):
                self.error("--rollback cannot be combined with migration flags")
        if parsed.group == "account":
            self.validate_account_args(parsed)
        return parsed

    def validate_account_args(self, args):
        if args.command != "set":
            return
        if not account_changes(args):
            self.error("account set requires an account type, access change, plan or limit")
        if args.env != "prod" and (args.authorize_prod or args.confirm_user_id is not None):
            self.error("production confirmation flags require --env prod")


def parser():
    root = CommandParser(prog="buildctl")
    root.add_argument("--env", help="explicit environment from environments.toml")
    groups = root.add_subparsers(dest="group", required=True)
    groups.add_parser("status", help="local bridge and hosted app status")
    bridge = groups.add_parser("bridge").add_subparsers(dest="command", required=True)
    bridge.add_parser("deploy").add_argument("ref", nargs="?")
    bridge.add_parser("status")
    bridge.add_parser("rollback")
    bridge.add_parser("pair")
    bridge.add_parser("prune").add_argument("--keep", type=nonnegative, default=3)
    bridge.add_parser("logs").add_argument("-f", "--follow", action="store_true")
    location = bridge.add_parser(
        "workspace-location", help="choose where a project's new workspaces are stored"
    )
    location.add_argument("project_id")
    target = location.add_mutually_exclusive_group(required=True)
    target.add_argument("path", nargs="?", type=Path)
    target.add_argument("--default", action="store_true", help="use the standard directory")
    app = groups.add_parser("app").add_subparsers(dest="command", required=True)
    deploy = app.add_parser("deploy")
    deploy.add_argument("ref")
    deploy.add_argument(
        "--force",
        action="store_true",
        help="allow replacement with an exact force-with-lease",
    )
    app.add_parser("status")
    add_account_commands(groups.add_parser("account", help="manage hosted account policy"))
    turn = groups.add_parser("turn", help="inspect dev TURN usage")
    report = turn.add_subparsers(dest="command", required=True).add_parser("report", allow_abbrev=False)
    report.add_argument("--context", help="verified dev Kubernetes context (defaults to DEV_CONTEXT)")
    report.add_argument("--month", type=report_month, metavar="YYYY-MM", help="UTC month (default current)")
    add_secrets_commands(groups.add_parser("secrets"))
    migration = groups.add_parser("migrate", help="copy prod state into dev")
    migration.add_argument("--from", dest="source", choices=["prod"], required=True)
    migration.add_argument("--to", dest="target", choices=["dev"], required=True)
    migration.add_argument("--dry-run", action="store_true")
    migration.add_argument("--force", action="store_true")
    migration.add_argument("--prod-stopped", action="store_true")
    migration.add_argument("--rollback", type=Path, metavar="BACKUP")
    return root


def add_account_commands(parser):
    commands = parser.add_subparsers(dest="command", required=True)
    change = commands.add_parser("set", allow_abbrev=False)
    change.add_argument("--user-id", required=True, type=UUID)
    change.add_argument("--type", dest="account_type", choices=("member", "admin"))
    change.add_argument("--plan", help="plan ID or default")
    change.add_argument("--turn-limit-bytes", help="monthly TURN allowance in bytes or default")
    change.add_argument("--tunnel-limit", help="tunnel allowance or default")
    change.add_argument("--build-webrtc", choices=("on", "off"))
    tunnel = change.add_mutually_exclusive_group()
    tunnel.add_argument("--build-tunnel", choices=("on", "off"))
    tunnel.add_argument("--tunnel-access", choices=("on", "off"))
    change.add_argument("--dry-run", action="store_true")
    change.add_argument("--context", help="verified Kubernetes context (dev can use DEV_CONTEXT)")
    change.add_argument("--authorize-prod", action="store_true", help="confirm production authorization")
    change.add_argument("--confirm-user-id", type=UUID, help="repeat the target UUID for production")
    lookup = commands.add_parser("lookup", allow_abbrev=False, help="look up an exact production email on stdin")
    lookup.add_argument("--context", help="verified production Kubernetes context")


def add_secrets_commands(parser):
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("get").add_argument("--id", required=True)
    stage = commands.add_parser("stage-task", allow_abbrev=False)
    stage.add_argument("--stdin", action="store_true", required=True)
    stage.add_argument("--target", choices=("new_body", "body", "comment"), required=True)
    stage.add_argument("--draft-id", required=True)
    stage.add_argument("--request-id", required=True)
    stage.add_argument("--name", required=True)
    stage.add_argument("--task-id")
    stage.add_argument("--ttl-seconds")
    status = commands.add_parser("stage-status", allow_abbrev=False)
    status.add_argument("--request-id", required=True)


def report_month(value):
    if not re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", value) or not "0001-01" <= value < "9999-12":
        raise argparse.ArgumentTypeError("expected a UTC month in YYYY-MM format")
    return value


def nonnegative(value):
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("must be non-negative")
    return number


def registry_file():
    # Editable uv invocation reads the one checked-in file; wheels include it.
    packaged = Path(__file__).with_name("environments.toml")
    return (
        packaged
        if packaged.exists()
        else Path(__file__).parents[1] / "environments.toml"
    )


def bridge_command(args, bridge):
    actions = {
        "deploy": lambda: bridge.deploy(args.ref),
        "status": bridge.status,
        "rollback": bridge.rollback,
        "pair": bridge.pair,
        "prune": lambda: bridge.prune(args.keep),
        "logs": lambda: bridge.logs(args.follow),
        "workspace-location": lambda: set_workspace_location(
            bridge.env, args.project_id, args.path
        ),
    }
    return actions[args.command]()


def combined_status(bridge, app):
    result = {"app": app.status()}
    try:
        result["bridge"] = bridge.status()
    except (BuildctlError, OSError):
        result["bridge_error"] = "could not read local bridge status"
    return result


def dispatch(args, env, runner, repo, fetch):
    if args.group == "turn":
        return turn_report(args, env, runner)
    if args.group == "account":
        return account_command(args, env, runner)
    if getattr(args, "command", None) in MUTATIONS:
        env.require_mutation()
    if args.group == "app":
        app = App(env, runner, repo, fetch=fetch)
        return (
            app.deploy(args.ref, force=args.force)
            if args.command == "deploy"
            else app.status()
        )
    bridge = Bridge(env, runner, repo)
    if args.group == "status":
        return combined_status(bridge, App(env, runner, repo, fetch=fetch))
    return bridge_command(args, bridge)


def kubernetes_actor(runner, kubectl):
    result = runner.run([*kubectl, "auth", "whoami", "-o", "json"])
    try:
        username = json.loads(result.stdout)["status"]["userInfo"]["username"]
    except (ValueError, KeyError, TypeError):
        raise BuildctlError("could not read the Kubernetes operator identity") from None
    if not isinstance(username, str) or not username.strip():
        raise BuildctlError("could not read the Kubernetes operator identity")
    return f"kubernetes:{username}"


def account_kubectl(args, env):
    if env.name == "prod":
        if args.context != PROD_KUBE_CONTEXT:
            raise BuildctlError(f"production account command refused without --context {PROD_KUBE_CONTEXT}")
        return ["kubectl", "--context", args.context, "--namespace", "8ly"]
    if args.command != "set":
        raise BuildctlError("account lookup requires --env prod")
    env.require_mutation()
    return dev_kubectl(args)


def dev_kubectl(args):
    context = args.context or os.environ.get("DEV_CONTEXT")
    if not context or not context.strip():
        raise BuildctlError(f"{args.group} {args.command} requires an explicit dev Kubernetes context")
    return ["kubectl", "--context", context, "--namespace", "build-dev"]


def turn_report(args, env, runner):
    if env.name != "dev":
        raise BuildctlError("turn report requires --env dev")
    module = ["python", "-m", "buildapp.turn_usage", "report"]
    if args.month:
        module.extend(["--month", args.month])
    result = runner.run([*dev_kubectl(args), "exec", *APP_POD, *module])
    return operator_report(result.stdout, "TURN usage")


def prod_account_confirmation(args):
    if not args.authorize_prod:
        raise BuildctlError("production account set refused without --authorize-prod")
    if args.confirm_user_id != args.user_id:
        raise BuildctlError("production account set requires --confirm-user-id matching --user-id")
    return ["--authorize-prod", "--confirm-user-id", str(args.confirm_user_id)]


def account_command(args, env, runner):
    kubectl = account_kubectl(args, env)
    module = ["python", "-m", "buildapp.account_policy", args.command, "--env", env.name]
    if args.command == "lookup":
        result = runner.run([*kubectl, "exec", "-i", *APP_POD, *module], input_text=sys.stdin.read(257))
    else:
        flags = prod_account_confirmation(args) if env.name == "prod" else []
        actor = kubernetes_actor(runner, kubectl)
        changes = account_change_flags(args)
        result = runner.run([
            *kubectl, "exec", *APP_POD, *module, "--user-id", str(args.user_id), "--actor", actor,
            *flags, *changes,
        ])
    return operator_report(result.stdout, "account policy")


def account_changes(args):
    # Only the hosted operator module knows the deployed plan catalog and limits.
    options = {
        "--type": args.account_type,
        "--tunnel-access": args.tunnel_access,
        "--build-webrtc": args.build_webrtc,
        "--build-tunnel": args.build_tunnel,
        "--plan": args.plan,
        "--turn-limit-bytes": args.turn_limit_bytes,
        "--tunnel-limit": args.tunnel_limit,
    }
    return [item for flag, value in options.items() if value is not None for item in (flag, value)]


def account_change_flags(args):
    command = account_changes(args)
    if args.dry_run:
        command.append("--dry-run")
    return command


def operator_report(stdout, name):
    try:
        report = json.loads(stdout)
    except ValueError:
        raise BuildctlError(f"could not read the {name} result") from None
    if not isinstance(report, dict):
        raise BuildctlError(f"could not read the {name} result")
    return report


def migrate_command(args, envs, runner):
    source, target = envs[args.source], envs[args.target]
    if not args.dry_run:
        target.require_mutation()
    migrator = Migrator(
        source.state_root,
        target.state_root,
        source_prefix=source.state_root,
        projects_dir=source.home / "Projects",
        worktrees=source.home / "Projects/.build-worktrees",
        states=lambda: {
            name: service_manager(envs[name], runner).state()
            for name in ("prod", "dev")
        },
    )
    if args.rollback:
        return migrator.rollback(args.rollback)
    return migrator.run(
        dry_run=args.dry_run, force=args.force, prod_stopped=args.prod_stopped
    )


def environment_command(args, envs, runner, repo, fetch, *, in_service):
    if args.env not in envs:
        raise BuildctlError(
            "unknown environment; add a registry entry and bridge channel support first"
        )
    env = envs[args.env]
    runner = runner or Runner()
    repo = repo or Path(__file__).resolve().parents[3]
    if not in_service and args.group == "bridge" and args.command in {"deploy", "rollback"}:
        env.require_mutation()
        service = service_manager(env, runner)
        return service.run_deployment(args.command, getattr(args, "ref", None))
    return dispatch(args, env, runner, repo, fetch)


def secrets_command(args):
    binary = os.environ.get("BRIDGE_SECRET_BRIDGE", "")
    if not Path(binary).is_absolute():
        print("unauthorized", file=sys.stderr)
        return 1
    try:
        os.execv(binary, [binary, "secrets", args.command, "--env", args.env, *secret_flags(args)])
        return 0
    except OSError:
        print("secret_unavailable", file=sys.stderr)
        return 1


def secret_flags(args):
    if args.command == "get":
        return ["--id", args.id]
    if args.command == "stage-status":
        return ["--request-id", args.request_id]
    flags = [
        "--stdin", "--target", args.target, "--draft-id", args.draft_id,
        "--request-id", args.request_id, "--name", args.name,
    ]
    for flag, value in [("--task-id", args.task_id), ("--ttl-seconds", args.ttl_seconds)]:
        if value is not None:
            flags.extend([flag, value])
    return flags


def main(
    argv=None,
    *,
    runner=None,
    home=None,
    repo=None,
    registry_path=None,
    fetch=default_fetch,
    _in_service=False,
):
    command_parser = parser()
    raw_args = list(sys.argv[1:] if argv is None else argv)
    command_parser.secret_context = "secrets" in raw_args[:3]
    args = command_parser.parse_args(raw_args)
    if args.group == "secrets":
        return secrets_command(args)
    try:
        envs = load_registry(registry_path or registry_file(), home or Path.home())
        if args.group == "migrate":
            result = migrate_command(args, envs, runner or Runner())
        else:
            result = environment_command(
                args, envs, runner, repo, fetch, in_service=_in_service
            )
        if result is not None:
            mutation = getattr(args, "command", None) in MUTATIONS
            print(json.dumps(public_data(result), indent=None if mutation else 2))
        return 0
    except (BuildctlError, OSError) as error:
        message = (
            str(error)
            if isinstance(error, BuildctlError)
            else "local operation failed; check paths and access"
        )
        message = redact(message)
        if _in_service:
            print(json.dumps(message))
        else:
            print("buildctl: " + message, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
