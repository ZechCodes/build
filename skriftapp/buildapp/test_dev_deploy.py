"""Hosted deploy isolation contracts; no cluster access or workflow dispatch."""
from copy import deepcopy
from html import escape
import importlib.util
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys

import pytest
import yaml

from buildapp.cloudflare_tunnels import ID as CLOUDFLARE_RESOURCE_ID

ROOT = Path(__file__).resolve().parents[2]
PROD = ROOT / "deploy/k8s"
DEV = PROD / "dev"
APP_IMAGE = "ghcr.io/zechcodes/build-app-dev@sha256:" + "a" * 64
RELAY_IMAGE = "ghcr.io/zechcodes/build-relay-dev@sha256:" + "b" * 64
PROVISIONER = "build-hosted-tunnel"


def config(name):
    return yaml.safe_load((ROOT / "skriftapp" / name).read_text())


def test_channel_config_is_production_with_dev_endpoints_and_database_isolation():
    prod = config("app.yaml")
    dev = config("app.channel-dev.yaml")
    assert prod["build_channel"] == "prod"
    assert dev["build_channel"] == "dev"
    assert dev["auth"]["redirect_base_url"] == "https://dev.getbuild.ing"
    assert dev["email"]["public_base_url"] == "https://dev.getbuild.ing"
    assert dev["internal_api"]["allow_localhost"] is False
    assert dev["auth"]["methods"] == {"passkey": {"type": "passkey", "label": "Passkey"}}
    policy = dev["security_headers"]["content_security_policy"]
    assert "connect-src 'self' data: wss://relay-dev.getbuild.ing;" in policy
    assert "wss://relay.getbuild.ing" not in policy
    expected = deepcopy(prod)
    expected["build_channel"] = "dev"
    expected["auth"]["redirect_base_url"] = "https://dev.getbuild.ing"
    expected["email"]["public_base_url"] = "https://dev.getbuild.ing"
    expected["security_headers"]["content_security_policy"] = prod["security_headers"]["content_security_policy"].replace(
        "wss://relay.getbuild.ing", "wss://relay-dev.getbuild.ing"
    ).replace(
        "https://getbuild.ing/app/static/html-preview-shell-v2.html",
        "https://dev.getbuild.ing/app/static/html-preview-shell-v2.html",
    )
    expected["db"].update(pool_size=4, pool_overflow=0)
    assert dev == expected
    assert prod["auth"]["redirect_base_url"] == "https://getbuild.ing"


def test_image_defaults_preserve_prod_and_accept_explicit_dev_inputs():
    source = (ROOT / "skriftapp/Containerfile").read_text()
    assert source.count("ARG APP_CONFIG=app.yaml") == 1
    assert "COPY skriftapp/${APP_CONFIG} ./app.yaml" in source
    assert "ARG VITE_BUILD_CHANNEL" not in source
    assert "FROM app-config AS spa-channel" in source
    assert "python -B -m buildapp.build_channel > /build-channel" in source
    assert "COPY --from=spa-channel /build-channel ./build-channel" in source
    assert 'build_channel="$(cat build-channel)"' in source
    assert 'VITE_BUILD_CHANNEL="$build_channel"' in source
    assert "FROM app-config AS app" in source
    assert "ARG VITE_RELAY_URL=wss://relay.getbuild.ing" in source
    assert "ARG VITE_BUILD_VERSION=dev" in source


@pytest.mark.parametrize("source,environment,channel", [
    ("app.yaml", "production", "prod"),
    ("app.channel-dev.yaml", "renamed", "dev"),
    ("app.dev.yaml", "production", "dev"),
])
def test_image_channel_command_reads_the_selected_yaml_without_deployment_env(
    tmp_path, source, environment, channel
):
    target = "app.yaml" if environment == "production" else f"app.{environment}.yaml"
    (tmp_path / target).write_bytes((ROOT / "skriftapp" / source).read_bytes())
    result = subprocess.run(
        [sys.executable, "-B", "-m", "buildapp.build_channel"],
        cwd=tmp_path,
        env={"PYTHONPATH": str(ROOT / "skriftapp"), "SKRIFT_ENV": environment},
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.strip() == channel


def dev_resources():
    kustomization = yaml.safe_load((DEV / "kustomization.yaml").read_text())
    assert kustomization["namespace"] == "build-dev"
    docs = []
    for name in kustomization["resources"]:
        assert "/" not in name and name.endswith(".yaml")
        docs.extend(yaml.safe_load_all((DEV / name).read_text()))
    return docs


def test_manifests_are_namespace_local_with_no_cluster_bootstrap():
    docs = dev_resources()
    assert {d["kind"] for d in docs} == {"Deployment", "Service", "Ingress", "Job"}
    assert all(d["metadata"]["namespace"] == "build-dev" for d in docs)
    assert yaml.safe_load((DEV / "namespace.yaml").read_text())["metadata"]["name"] == "build-dev"
    serialized = yaml.safe_dump_all(docs)
    for forbidden in ("8ly", "getbuild.ing-tls", "build-app:latest", "build-relay:latest"):
        assert forbidden not in serialized
    by_name = {(d["kind"], d["metadata"]["name"]): d for d in docs}
    app = by_name["Deployment", "build-app"]
    relay = by_name["Deployment", "build-relay"]
    assert app["spec"]["replicas"] == 1
    assert app["spec"]["strategy"] == {"type": "Recreate"}
    assert relay["spec"]["strategy"]["type"] == "Recreate"
    env = {e["name"]: e for e in relay["spec"]["template"]["spec"]["containers"][0]["env"]}
    for key in ("API_INTERNAL_URL", "RELAY_API_URL"):
        assert env[key]["value"] == "http://build-app.build-dev.svc.cluster.local:8080"
    assert env["RELAY_INTERNAL_SECRET"]["valueFrom"]["secretKeyRef"]["name"] == "build-relay"
    app_env = {e["name"]: e for e in app["spec"]["template"]["spec"]["containers"][0]["env"]}
    assert app_env["DATABASE_URL"]["valueFrom"]["secretKeyRef"]["name"] == "build-app"
    assert not (DEV / "postgres.yaml").exists()
    assert all(d["metadata"]["name"] != "build-postgres" for d in docs)
    for name, host in (("build-app", "dev.getbuild.ing"), ("build-relay", "relay-dev.getbuild.ing")):
        ingress = by_name["Ingress", name]
        assert ingress["spec"]["rules"][0]["host"] == host
        assert ingress["spec"]["tls"][0]["hosts"] == [host]
        assert ingress["metadata"]["annotations"]["traefik.ingress.kubernetes.io/router.entrypoints"] == "websecure"


def test_only_dev_app_mounts_the_optional_webhook_fingerprint_key():
    phases = renderer().render(dev_resources(), APP_IMAGE, RELAY_IMAGE)
    secret = "build-webhook-fingerprint"
    for phase in ("migrate", "provisioner", "relay"):
        assert secret not in yaml.safe_dump_all(phases[phase])

    app = next(doc for doc in phases["app"] if doc["kind"] == "Deployment")
    pod = app["spec"]["template"]["spec"]
    container = pod["containers"][0]
    volumes = {v["name"]: v for v in pod["volumes"]}
    mounts = {m["name"]: m for m in container["volumeMounts"]}
    env = {e["name"]: e for e in container["env"]}
    assert volumes["webhook-fingerprint"]["secret"] == {
        "secretName": secret,
        "optional": True,
        "items": [{"key": "fingerprint-key", "path": "fingerprint-key"}],
    }
    mount = mounts["webhook-fingerprint"]
    assert mount["readOnly"] is True
    assert "subPath" not in mount and "subPathExpr" not in mount
    assert env["WEBHOOK_FINGERPRINT_KEY_FILE"]["value"] == mount["mountPath"] + "/fingerprint-key"


def test_dev_app_takes_the_other_app_secret_of_a_rotation_only_when_it_is_set():
    # The app wraps its webhook fingerprint key under SECRET_KEY. While SECRET_KEY
    # rotates, the secret on the other side of the change sits beside it in build-app.
    phases = renderer().render(dev_resources(), APP_IMAGE, RELAY_IMAGE)
    app = next(doc for doc in phases["app"] if doc["kind"] == "Deployment")
    env = {e["name"]: e for e in app["spec"]["template"]["spec"]["containers"][0]["env"]}
    assert env["WEBHOOK_ROTATION_SECRET_KEY"]["valueFrom"]["secretKeyRef"] == {
        "name": env["SECRET_KEY"]["valueFrom"]["secretKeyRef"]["name"],
        "key": "WEBHOOK_ROTATION_SECRET_KEY",
        "optional": True,  # absent outside a rotation; it must not block the app
    }


def test_prod_app_takes_the_other_app_secret_of_a_rotation_only_when_it_is_set():
    app = next(
        doc
        for doc in yaml.safe_load_all((PROD / "app.yaml").read_text())
        if doc["kind"] == "Deployment"
    )
    env = {e["name"]: e for e in app["spec"]["template"]["spec"]["containers"][0]["env"]}
    assert env["WEBHOOK_ROTATION_SECRET_KEY"]["valueFrom"]["secretKeyRef"] == {
        "name": env["SECRET_KEY"]["valueFrom"]["secretKeyRef"]["name"],
        "key": "WEBHOOK_ROTATION_SECRET_KEY",
        "optional": True,  # absent outside a rotation; it must not block the app
    }


@pytest.mark.parametrize("channel, prefix", [("dev", "bd"), ("prod", "b")])
def test_hosted_tunnel_workloads_isolate_mounted_credentials_and_operator_settings(channel, prefix):
    resources = dev_resources() if channel == "dev" else [
        *yaml.safe_load_all((PROD / "app.yaml").read_text()),
        yaml.safe_load((PROD / "provisioner.yaml").read_text()),
    ]
    workloads = {d["metadata"]["name"]: d for d in resources if d["kind"] == "Deployment"}
    assert workloads[PROVISIONER]["metadata"]["namespace"] == ("build-dev" if channel == "dev" else "8ly")
    provisioner = workloads[PROVISIONER]["spec"]
    assert provisioner["replicas"] == 1
    assert provisioner["strategy"] == {"type": "Recreate"}
    assert {(d["kind"], d["metadata"]["name"]) for d in resources
            if d["metadata"]["name"] == PROVISIONER} == {("Deployment", PROVISIONER)}
    app = workloads["build-app"]["spec"]["template"]["spec"]
    worker = provisioner["template"]["spec"]
    assert worker["automountServiceAccountToken"] is False
    assert worker["securityContext"] == app["securityContext"]
    app_container, worker_container = app["containers"][0], worker["containers"][0]
    assert worker_container["securityContext"] == app_container["securityContext"]
    assert worker_container["image"] == (
        app_container["image"] if channel == "dev" else "ghcr.io/zechcodes/build-app:unbuilt"
    )
    assert worker_container["command"] == ["python", "-m", "buildapp.hosted_tunnel_worker"]
    assert "ports" not in worker_container
    assert_tunnel_mount(app, app_container, prefix=prefix, optional=True, keys={"wrapping-key"})
    assert_tunnel_mount(worker, worker_container, prefix=prefix, optional=False, keys={"wrapping-key", "api-token"})
    assert_worker_settings(worker_container)
    issuer = {entry["name"]: entry for entry in app_container["env"]}
    assert issuer["HOSTED_TUNNEL_ZONE_NAME"]["value"] == "builduser.net"
    assert issuer["BUILD_TUNNEL_LIMITS"]["value"] == "1"
    assert issuer["TURN_PREVIEW_LIMITS"]["value"] == "1"
    assert "BUILD_INVITE_TUNNELS" not in issuer


def test_production_tunnel_operator_config_has_only_placeholders_and_limit_defaults():
    configmap = yaml.safe_load((PROD / "provisioner-config.yaml").read_text())
    for key in ("HOSTED_TUNNEL_ACCOUNT_ID", "HOSTED_TUNNEL_ZONE_ID"):
        assert CLOUDFLARE_RESOURCE_ID.fullmatch(configmap["data"][key]) is None
    assert configmap == {
        "apiVersion": "v1",
        "kind": "ConfigMap",
        "metadata": {"namespace": "8ly", "name": PROVISIONER},
        "data": {
            "HOSTED_TUNNEL_ACCOUNT_ID": "<REPLACE_WITH_CLOUDFLARE_ACCOUNT_ID>",
            "HOSTED_TUNNEL_ZONE_ID": "<REPLACE_WITH_CLOUDFLARE_ZONE_ID>",
            "HOSTED_TUNNEL_CAPACITY": "10",
            "HOSTED_TUNNEL_ACCOUNT_LIMIT": "50",
        },
    }
    kustomization = yaml.safe_load((PROD / "kustomization.yaml").read_text())
    assert {"provisioner.yaml", "provisioner-config.yaml"}.isdisjoint(kustomization["resources"])


def assert_tunnel_mount(pod, container, *, prefix, optional, keys):
    volume = next(volume for volume in pod["volumes"] if volume.get("secret", {}).get("secretName") == PROVISIONER)
    mount = next(mount for mount in container["volumeMounts"] if mount["name"] == volume["name"])
    assert mount["readOnly"] is True
    assert volume["secret"].get("optional", False) == optional
    assert volume["secret"]["items"] == [{"key": key, "path": key} for key in sorted(keys)]
    env = {entry["name"]: entry for entry in container["env"]}
    assert env["HOSTED_TUNNEL_HOST_PREFIX"]["value"] == prefix
    assert_tunnel_account_id(env, prefix=prefix, optional=optional)
    assert env["HOSTED_TUNNEL_WRAPPING_KEY_FILE"]["value"] == mount["mountPath"] + "/wrapping-key"
    if "api-token" in keys:
        assert env["HOSTED_TUNNEL_API_TOKEN_FILE"]["value"] == mount["mountPath"] + "/api-token"
    else:
        assert "HOSTED_TUNNEL_API_TOKEN_FILE" not in env


def assert_tunnel_account_id(env, *, prefix, optional):
    if prefix == "b":
        assert_config_map_setting(env, "HOSTED_TUNNEL_ACCOUNT_ID", optional=optional)
        return
    assert env["HOSTED_TUNNEL_ACCOUNT_ID"]["value"] == "ea69a9a44466c7690e2637a692a178af"


def assert_config_map_setting(env, setting, *, optional=False):
    ref = {"name": PROVISIONER, "key": setting}
    if optional:
        ref["optional"] = True
    assert env[setting]["valueFrom"] == {"configMapKeyRef": ref}


def assert_worker_settings(container):
    env = {entry["name"]: entry for entry in container["env"]}
    assert env["BUILD_TUNNEL_LIMITS"]["value"] == "1"
    assert env["HOSTED_TUNNEL_API_BASE_URL"]["value"] == "https://api.cloudflare.com/client/v4"
    assert env["HOSTED_TUNNEL_ZONE_NAME"]["value"] == "builduser.net"
    assert env["HOSTED_TUNNEL_MODE_SOURCE"]["value"] == "buildapp.hosted_tunnel_source:hosted_mode_source"
    assert env["DATABASE_URL"]["valueFrom"] == {"secretKeyRef": {"name": "build-app", "key": "DATABASE_URL"}}
    for key in ("ZONE_ID", "CAPACITY", "ACCOUNT_LIMIT"):
        setting = "HOSTED_TUNNEL_" + key
        assert_config_map_setting(env, setting)


def test_operator_ci_rbac_has_only_required_namespace_permissions():
    """Pin direct API grants, not indirect secret reads or Ingress host claims."""
    resources = list(yaml.safe_load_all((DEV / "ci-rbac.yaml").read_text()))
    assert len(resources) == 3
    by_kind = {document["kind"]: document for document in resources}
    assert set(by_kind) == {"ServiceAccount", "Role", "RoleBinding"}
    for document in resources:
        assert document["metadata"] == {"namespace": "build-dev", "name": "dev-deploy"}
        assert document["apiVersion"] == ("v1" if document["kind"] == "ServiceAccount"
                                          else "rbac.authorization.k8s.io/v1")
    account = by_kind["ServiceAccount"]
    assert set(account) == {"apiVersion", "kind", "metadata", "automountServiceAccountToken"}
    assert account["automountServiceAccountToken"] is False
    role = by_kind["Role"]
    assert set(role) == {"apiVersion", "kind", "metadata", "rules"}
    actual = set()
    for rule in role["rules"]:
        assert set(rule) == {"apiGroups", "resources", "verbs"}
        actual.update((group, resource, verb) for group in rule["apiGroups"]
                      for resource in rule["resources"] for verb in rule["verbs"])
    read = {"get", "list", "watch"}
    write = read | {"create", "update", "patch"}
    expected = {
        (group, resource, verb)
        for group, resource, verbs in [
            ("", "services", write), ("apps", "deployments", write),
            ("apps", "replicasets", read), ("batch", "jobs", write | {"delete"}),
            ("networking.k8s.io", "ingresses", write), ("", "pods", read),
            ("", "pods/log", {"get"}),
        ] for verb in verbs
    }
    assert actual == expected
    binding = by_kind["RoleBinding"]
    assert set(binding) == {"apiVersion", "kind", "metadata", "roleRef", "subjects"}
    assert binding["roleRef"] == {"apiGroup": "rbac.authorization.k8s.io",
                                  "kind": "Role", "name": "dev-deploy"}
    assert binding["subjects"] == [{"kind": "ServiceAccount", "name": "dev-deploy",
                                    "namespace": "build-dev"}]
    kustomization = yaml.safe_load((DEV / "kustomization.yaml").read_text())
    assert "ci-rbac.yaml" not in kustomization["resources"]
    for document in resources:
        with pytest.raises(ValueError, match="unexpected resource or namespace"):
            renderer().render(dev_resources() + [document], APP_IMAGE, RELAY_IMAGE)


def workflow():
    return yaml.safe_load((ROOT / ".github/workflows/dev-deploy.yml").read_text())


def test_dev_workflow_only_resolves_builds_and_deploys():
    flow = workflow()
    assert set(flow["jobs"]) == {"resolve", "build-app", "build-relay", "deploy-app", "deploy-relay"}
    assert not (ROOT / ".github/workflows/dev-deploy-request.yml").exists()
    for job in flow["jobs"].values():
        for step in job["steps"]:
            command = step.get("run", "")
            for forbidden in ("pytest", "ruff", "npm test", "npm run lint", "cargo test", "cargo clippy"):
                assert forbidden not in command
            if "uses" in step:
                assert len(step["uses"].rsplit("@", 1)[1].split()[0]) == 40
    assert flow["jobs"]["resolve"].get("permissions", flow["permissions"]) == {"contents": "read"}
    for name in ("build-app", "build-relay"):
        assert flow["jobs"][name]["permissions"] == {"contents": "read", "packages": "write"}


def production_workflow():
    return yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())


def test_prod_latest_publishers_need_all_test_validation():
    jobs = production_workflow()["jobs"]
    # Match tagged images in action inputs or shell commands. The deploy jobs
    # substitute a bare :latest in manifest templates and never push it.
    publishers = {
        name for name, job in jobs.items()
        if re.search(r"[\w}/.-]+:latest(?![\w.-])", yaml.safe_dump(job.get("steps", [])))
    }
    assert publishers, "expected production :latest publishers"
    missing_gate = set()
    for name in publishers:
        needs = jobs[name].get("needs", [])
        if "validation" not in (needs if isinstance(needs, list) else [needs]):
            missing_gate.add(name)
    assert not missing_gate, f"production :latest publishers missing validation: {sorted(missing_gate)}"


@pytest.mark.parametrize("tier", ["app", "relay"])
def test_prod_publishes_commit_sha_then_promotes_the_built_digest(tier):
    jobs = production_workflow()["jobs"]
    build_name = f"build-{tier}"
    build = jobs[build_name]
    step = next(s for s in build["steps"] if "docker/build-push-action@" in s.get("uses", ""))
    assert step["with"]["push"] is True
    assert step["with"]["tags"] == f"${{{{ env.REGISTRY }}}}/{build_name}:${{{{ github.sha }}}}"
    assert build["outputs"]["digest"] == f"${{{{ steps.{step['id']}.outputs.digest }}}}"

    publisher = jobs[f"publish-{tier}-latest"]
    assert set(publisher["needs"]) == {build_name, "validation"}
    assert "!cancelled()" in publisher["if"]
    assert "needs.validation.result == 'success'" in publisher["if"]
    assert f"needs['{build_name}'].result == 'success'" in publisher["if"]
    assert publisher["permissions"] == {"packages": "write"}
    retag, = [step for step in publisher["steps"] if "run" in step]
    assert retag["env"]["IMAGE_DIGEST"] == f"${{{{ needs.{build_name}.outputs.digest }}}}"
    assert retag["run"] == (
        "docker buildx imagetools create --prefer-index=false "
        f'--tag "$REGISTRY/{build_name}:latest" "$REGISTRY/{build_name}@$IMAGE_DIGEST"'
    )


def test_prod_deploys_require_all_test_jobs_and_main_ref():
    flow = production_workflow()
    assert flow.get("on", flow.get(True)) == {"push": {"branches": ["main"]}, "workflow_dispatch": None}
    jobs = flow["jobs"]
    non_tests = {
        "changes", "validation", "build-app", "build-relay",
        "publish-app-latest", "publish-relay-latest", "deploy-app", "deploy-relay",
    }
    test_jobs = set(jobs) - non_tests
    assert {"web-e2e", "desktop", "spa", "bridge", "skriftapp"} <= test_jobs
    assert set(jobs["validation"]["needs"]) == test_jobs | {"changes"}
    assert jobs["validation"]["if"] == "${{ always() }}"
    for tier, manifests in (("app", ["migrate", "app"]), ("relay", ["relay"])):
        job = jobs[f"deploy-{tier}"]
        assert set(job["needs"]) == {"changes", f"build-{tier}", "validation"}
        assert "needs.validation.result == 'success'" in job["if"]
        assert "github.ref == 'refs/heads/main'" in job["if"]
        assert f"needs['build-{tier}'].result == 'success'" in job["if"]
        commands = "\n".join(step.get("run", "") for step in job["steps"])
        for manifest in manifests:
            assert f'sed "s|:latest|:${{{{ github.sha }}}}|" deploy/k8s/{manifest}.yaml' in commands


LINUX_SUITES = {
    "bridge", "bridge-http-runtime", "interop", "transport", "web", "web-e2e", "spa",
    "landing", "scripts", "skriftapp", "skriftapp-postgres", "shell", "buildctl",
}
PROD_CHECKS = LINUX_SUITES | {"local-tests", "changes", "secrets", "bridge-macos", "desktop"}


def test_prod_status_gate_uses_latest_exact_context_and_sha(tmp_path):
    job = production_workflow()["jobs"]["local-tests"]
    assert job["name"] == "Local full tests"
    assert job["permissions"] == {"statuses": "read"}
    assert job["timeout-minutes"] <= 5
    assert job["if"] == "${{ github.event_name == 'push' }}"
    assert job["outputs"] == {"mode": "${{ steps.status.outputs.mode }}"}
    step, = job["steps"]
    assert step["id"] == "status"
    assert step["env"] == {"GH_TOKEN": "${{ github.token }}"}
    sha = "a" * 40
    api = tmp_path / "gh"
    api.write_text(
        '#!/bin/sh\n'
        f'[ "$*" = "api --paginate repos/owner/repo/commits/{sha}/status?per_page=100" ] || exit 2\n'
        'printf "%s\\n" "$PAGES"\nexit "$API_EXIT"\n'
    )
    api.chmod(0o700)
    output = tmp_path / "output"

    def check(pages, mode=None, api_exit=0):
        output.unlink(missing_ok=True)
        run = subprocess.run(
            ["/bin/bash", "-e", "-c", step["run"]],
            env={"PATH": f"{tmp_path}:/usr/bin:/bin", "GITHUB_SHA": sha,
                 "GITHUB_REPOSITORY": "owner/repo", "GITHUB_OUTPUT": str(output),
                 "PAGES": pages, "API_EXIT": str(api_exit)},
            capture_output=True, text=True, check=False,
        )
        assert (run.returncode == 0) == bool(mode), (pages, run.stderr)
        assert (output.read_text() if output.exists() else "") == (f"mode={mode}\n" if mode else "")

    def page(*statuses):
        return json.dumps({"sha": sha, "statuses": statuses})

    linux = {"context": "build/local-tests", "state": "success", "description": "Linux passed"}
    both = dict(linux, description="Linux and macOS passed")
    other = dict(linux, context="build/local-tests-extra")
    check(page(linux), "linux")
    check(page(linux, both), "linux")
    check(page(dict(other, state="failure"), both), "linux-macos")
    check(page(other) + "\n" + page(both), "linux-macos")
    check(page())
    check(page(other, dict(linux, context="Build/local-tests")))
    check(page(linux).replace(sha, "b" * 40))
    check(page(linux).replace(sha, "b" * 40) + "\n" + page(linux))
    check(json.dumps({"statuses": [linux]}))
    check(page(dict(linux, sha="b" * 40)))
    check(page(linux), api_exit=1)
    check("not json")
    check("")
    for state in ("pending", "failure", "error", "unknown", None):
        check(page(dict(linux, state=state), both))
    for description in ("linux passed", "Linux passed\n", "Linux passed ", "Linux + macOS passed", None):
        check(page(dict(linux, description=description), both))


@pytest.mark.parametrize("event,mode,platforms", [
    ("push", "linux", {"windows-latest", "macos-15"}),
    ("push", "linux-macos", {"windows-latest"}),
    ("workflow_dispatch", "", {"windows-latest", "macos-15", "ubuntu-latest"}),
])
def test_prod_schedules_and_records_each_required_desktop(event, mode, platforms, tmp_path):
    jobs = production_workflow()["jobs"]
    evaluate = runpy.run_path(str(ROOT / ".github/test-transport-workflow.py"))["evaluate_condition"]
    context = {"github": {"event_name": event}, "needs": {"local-tests": {"outputs": {"mode": mode}}}}
    desktop = jobs["desktop"]
    for job in (desktop, jobs["bridge-macos"]):
        assert job["needs"] == ["local-tests"]
        assert "!cancelled()" in job["if"]  # The status job is skipped on dispatch.
        assert evaluate(job["if"][3:-2].strip(), context) == (job is desktop or "macos-15" in platforms)
    assert desktop["strategy"]["fail-fast"] is False
    assert desktop["runs-on"] == "${{ matrix.os }}"
    matrix = desktop["strategy"]["matrix"]
    assert set(matrix) == {"os"}
    assert set(evaluate(matrix["os"][3:-2].strip(), context)) == platforms
    build, test, record = desktop["steps"][-3:]
    assert build["run"] == "node scripts/build-desktop.mjs --dir"
    assert test["run"] == "npm test"
    assert record["name"] == "Record desktop success"
    assert record["shell"] == "bash"
    outcomes = {step["id"]: {"outcome": "success"} for step in (build, test)}
    condition = record["if"][3:-2].strip()
    assert evaluate(condition, {"steps": outcomes})
    for step_id in outcomes:
        for outcome in ("skipped", "failure", "cancelled"):
            steps = {**outcomes, step_id: {"outcome": outcome}}
            assert not evaluate(condition, {"steps": steps})
    for system in ("Windows", "macOS", "Linux"):
        output = tmp_path / system
        subprocess.run(["/bin/bash", "-e", "-c", record["run"]], check=True,
                       env={"RUNNER_OS": system, "GITHUB_OUTPUT": str(output)})
        assert output.read_text() == f"{system}=success\n"
        assert desktop["outputs"][system] == f"${{{{ steps.{record['id']}.outputs.{system} }}}}"


def test_prod_scripts_runs_runner_contracts_with_pinned_uv():
    jobs = production_workflow()["jobs"]
    steps = jobs["scripts"]["steps"]
    uv = next(step for step in jobs["buildctl"]["steps"] if "setup-uv@" in step.get("uses", ""))
    contract = {"name": "Local runner contracts", "run": "scripts/test-full-tests.sh"}
    assert steps.index(uv) < steps.index(contract)


def validation_needs(mode):
    skipped = {"local-tests"} if not mode else set(LINUX_SUITES)
    platforms = {"Windows", "macOS", "Linux"} if not mode else {"Windows", "macOS"}
    if mode == "linux-macos":
        skipped.add("bridge-macos")
        platforms.remove("macOS")
    jobs = {key: {"result": "skipped" if key in skipped else "success"} for key in PROD_CHECKS}
    jobs["local-tests"]["outputs"] = {"mode": mode}
    jobs["desktop"]["outputs"] = dict.fromkeys(platforms, "success")
    return jobs


def assert_validation(step, event, outcomes, allowed):
    run = subprocess.run(
        ["/bin/bash", "-eo", "pipefail", "-c", step["run"]],
        env={"PATH": "/usr/bin:/bin", "GITHUB_EVENT_NAME": event, "JOB_RESULTS": json.dumps(outcomes)},
        capture_output=True, text=True, check=False,
    )
    assert (run.returncode == 0) == allowed, (event, outcomes, run.stderr)


@pytest.mark.parametrize("mode", ["linux", "linux-macos", ""])
def test_prod_validation_requires_all_expected_jobs_and_platforms(mode):
    jobs = production_workflow()["jobs"]
    job = jobs["validation"]
    assert set(job["needs"]) == PROD_CHECKS
    for name in ("changes", "secrets"):
        assert "if" not in jobs[name] and "needs" not in jobs[name]
    step, = job["steps"]
    assert step["env"] == {"JOB_RESULTS": "${{ toJSON(needs) }}"}
    event = "push" if mode else "workflow_dispatch"
    outcomes = validation_needs(mode)
    assert_validation(step, event, outcomes, True)
    for name, data in outcomes.items():
        for result in ("failure", "cancelled", "error", "", None, "skipped"):
            changed = {**outcomes, name: dict(data, result=result)}
            assert_validation(step, event, changed, result == data["result"])
        missing_result = deepcopy(outcomes)
        del missing_result[name]["result"]
        assert_validation(step, event, missing_result, False)
        assert_validation(step, event, {k: v for k, v in outcomes.items() if k != name}, False)
    assert_validation(step, event, dict(outcomes, extra={"result": "success"}), False)
    for system in outcomes["desktop"]["outputs"]:
        changed = deepcopy(outcomes)
        del changed["desktop"]["outputs"][system]
        assert_validation(step, event, changed, False)
        changed["desktop"]["outputs"][system] = "skipped"
        assert_validation(step, event, changed, False)


def test_prod_validation_rejects_missing_or_unrecognized_mode():
    step, = production_workflow()["jobs"]["validation"]["steps"]
    jobs = validation_needs("linux-macos")
    for mode in ("", "unknown", "linux", None):
        jobs["local-tests"]["outputs"]["mode"] = mode
        assert_validation(step, "push", jobs, False)
    assert_validation(step, "pull_request", validation_needs(""), False)


def test_relay_image_still_compiles_both_binaries_before_publishing():
    job = workflow()["jobs"]["build-relay"]
    build = next(s for s in job["steps"] if "docker/build-push-action@" in s.get("uses", ""))
    assert build["with"]["context"] == "bridge"
    assert build["with"]["file"] == "bridge/Containerfile"
    assert build["with"]["target"] == "relay"
    # bridge/src includes fixtures/api/http at build time (bridge/tests/image_context.rs).
    assert build["with"]["build-contexts"].split() == ["fixtures=fixtures"]
    source = (ROOT / "bridge/Containerfile").read_text()
    assert "RUN cargo build --release --bin relay --bin build-bridge" in source
    assert "COPY --from=build /src/target/release/relay /usr/local/bin/relay" in source


def test_automatic_and_manual_workflow_pin_dev_sha_and_only_dev_images():
    flow = workflow()
    triggers = flow.get("on", flow.get(True))
    assert set(triggers) == {"workflow_dispatch", "push"}
    assert triggers["push"] == {"branches": ["dev"]}
    assert flow["permissions"] == {"contents": "read"}
    jobs = flow["jobs"]
    resolver = jobs["resolve"]
    assert resolver["steps"][0]["with"]["ref"] == "${{ github.sha }}"
    assert "git rev-parse HEAD" in resolver["steps"][1]["run"]
    assert "sha" in resolver["outputs"]
    for name, job in jobs.items():
        if name != "resolve":
            checkout = next(s for s in job["steps"] if "actions/checkout@" in s.get("uses", ""))
            assert checkout["with"]["ref"] == "${{ needs.resolve.outputs.sha }}"
        if not name.startswith("deploy-"):
            assert "environment" not in job
            assert "KUBECONFIG" not in yaml.safe_dump(job)
    for name, image in (("build-app", "build-app-dev"), ("build-relay", "build-relay-dev")):
        job = jobs[name]
        assert job["needs"] == ["resolve"]
        assert "if" not in job
        build = next(s for s in job["steps"] if "docker/build-push-action@" in s.get("uses", ""))
        assert build["with"]["tags"] == f"ghcr.io/zechcodes/{image}:${{{{ needs.resolve.outputs.sha }}}}"
        assert "digest" in job["outputs"]
    args = next(s for s in jobs["build-app"]["steps"] if "docker/build-push-action@" in s.get("uses", ""))["with"]["build-args"]
    for arg in ("APP_CONFIG=app.channel-dev.yaml", "VITE_RELAY_URL=wss://relay-dev.getbuild.ing", "VITE_BUILD_VERSION=${{ needs.resolve.outputs.sha }}"):
        assert arg in args
    assert "VITE_BUILD_CHANNEL" not in args


@pytest.mark.parametrize("name", ["deploy-app", "deploy-relay"])
def test_deploy_requires_success_protection_digest_and_dev_only_apply(name):
    job = workflow()["jobs"][name]
    assert job["environment"] == "development"
    assert job["concurrency"] == {"group": name + "-dev", "cancel-in-progress": False}
    image_job = name.replace("deploy", "build")
    assert job["needs"] == ["resolve", image_job]
    assert job["if"] == f"${{{{ needs['{image_job}'].result == 'success' }}}}"
    source = yaml.safe_dump(job)
    assert "DEV_KUBECONFIG" in source
    assert f"needs['{image_job}'].outputs.digest" in source
    assert "--namespace=build-dev" in source
    assert "8ly" not in source and "doctl" not in source
    assert "deploy/k8s/dev" in source
    commands = "\n".join(s.get("run", "") for s in job["steps"])
    assert "infrastructure.yaml" not in commands
    assert "statefulset" not in commands.lower()
    assert "kubectl exec" not in commands
    assert "create secret" not in commands
    assert "create namespace" not in commands
    applied = [line.split("apply -f ", 1)[1] for line in commands.splitlines() if "apply -f " in line]
    assert applied == (["/tmp/dev-deploy/migrate.yaml", "/tmp/dev-deploy/app.yaml", "/tmp/dev-deploy/provisioner.yaml"]
                       if name == "deploy-app" else ["/tmp/dev-deploy/relay.yaml"])
    if name == "deploy-app":
        assert commands.index("apply -f /tmp/dev-deploy/migrate.yaml") < commands.index("apply -f /tmp/dev-deploy/app.yaml")
        assert "wait --for=condition=complete job/build-app-migrate" in commands
        assert commands.index("rollout status deployment/build-app") < commands.index("apply -f /tmp/dev-deploy/provisioner.yaml")
        assert f"rollout status deployment/{PROVISIONER}" in commands


def test_new_push_cancels_builds_but_never_migration_or_rollout():
    flow = workflow()
    # Workflow-level cancellation overrides job-level protection, so forbid it.
    assert "concurrency" not in flow
    for name in ("build-app", "build-relay"):
        assert flow["jobs"][name]["concurrency"] == {
            "group": "dev-deploy-" + name, "cancel-in-progress": True,
        }
    for name in ("deploy-app", "deploy-relay"):
        assert flow["jobs"][name]["concurrency"] == {
            "group": name + "-dev", "cancel-in-progress": False,
        }
    migration = next(step for step in flow["jobs"]["deploy-app"]["steps"]
                     if step.get("name") == "Migrate dev database before app rollout")
    assert "wait --for=condition=complete" in migration["run"]


def test_dev_source_is_pinned_without_external_workflow_data():
    flow = workflow()
    assert flow["jobs"]["resolve"]["steps"][0]["with"]["ref"] == "${{ github.sha }}"
    for job in flow["jobs"].values():
        # Only the entry condition may inspect the event's origin/status.
        body = yaml.safe_dump({key: value for key, value in job.items() if key != "if"})
        for forbidden in ("github.event", "inputs.", "download-artifact", "actions/cache", "workflow_run"):
            assert forbidden not in body
        for step in job["steps"]:
            if "actions/checkout@" in step.get("uses", ""):
                assert step["with"]["persist-credentials"] is False


@pytest.mark.parametrize("event,ref,allowed", [
    ("push", "dev", True), ("workflow_dispatch", "dev", True),
    ("push", "main", False), ("workflow_dispatch", "main", False),
    ("workflow_run", "dev", False), ("pull_request", "dev", False),
])
def test_deploy_entry_accepts_only_dev_push_or_dev_dispatch(event, ref, allowed):
    condition = workflow()["jobs"]["resolve"]["if"][3:-2].strip()
    evaluate = runpy.run_path(str(ROOT / ".github/test-transport-workflow.py"))["evaluate_condition"]
    context = {"github": {"event_name": event, "ref": f"refs/heads/{ref}"}}
    assert evaluate(condition, context) == allowed


@pytest.mark.parametrize("name", ["deploy-app", "deploy-relay"])
@pytest.mark.parametrize("tip,api_exit,current", [
    ("a" * 40, "0", True), ("b" * 40, "0", False),
    ("invalid", "0", None), ("", "1", None),
])
def test_rollout_rechecks_dev_inside_lock_and_skips_superseded_source(
    tmp_path, name, tip, api_exit, current,
):
    job = workflow()["jobs"][name]
    assert job["concurrency"]["cancel-in-progress"] is False
    guard = job["steps"][0]
    assert guard["id"] == "freshness"
    assert guard["env"] == {
        "GH_TOKEN": "${{ secrets.GITHUB_TOKEN }}",
        "GH_REPO": "${{ github.repository }}",
        "SOURCE_SHA": "${{ needs.resolve.outputs.sha }}",
    }
    assert 'gh api "repos/$GH_REPO/git/ref/heads/dev"' in guard["run"]
    for step in job["steps"][1:]:
        expected = "steps.freshness.outputs.current == 'true'"
        if step.get("name") == "Remove temporary kube credential":
            expected = "always() && " + expected
        assert step["if"] == "${{ " + expected + " }}"
    # Execute the actual inline guard, replacing only the GitHub API transport.
    api = tmp_path / "gh"
    api.write_text('#!/bin/sh\nprintf "%s\\n" "$TEST_DEV_TIP"\nexit "$TEST_GH_EXIT"\n')
    api.chmod(0o700)
    output, summary = tmp_path / "output", tmp_path / "summary"
    result = subprocess.run(
        ["/bin/bash", "-eo", "pipefail", "-c", guard["run"]],
        env={"PATH": f"{tmp_path}:/usr/bin:/bin", "SOURCE_SHA": "a" * 40,
             "GH_REPO": "owner/repo", "TEST_DEV_TIP": tip, "TEST_GH_EXIT": api_exit,
             "GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": str(summary)},
        capture_output=True, text=True, check=False,
    )
    if current is None:
        assert result.returncode != 0
        assert not output.exists()
    else:
        assert result.returncode == 0, result.stderr
        assert output.read_text().strip() == f"current={str(current).lower()}"
        if not current:
            assert summary.read_text().strip() == f"superseded by {tip}"


def bridge_release_job(name):
    return yaml.safe_load((ROOT / ".github/workflows/release.yml").read_text())["jobs"][name]


def run_release_step(job, step_id, directory, **env):
    step = next(step for step in job["steps"] if step.get("id") == step_id)
    if step_id == "notes":
        notes_script = Path("scripts/bridge-release-install-notes.py")
        (directory / notes_script.parent).mkdir(exist_ok=True)
        shutil.copyfile(ROOT / notes_script, directory / notes_script)
    return subprocess.run(
        ["/bin/bash", "-eo", "pipefail", "-c", step["run"]],
        cwd=directory, env={"PATH": "/usr/bin:/bin", **env},
        capture_output=True, text=True, check=False,
    )


@pytest.mark.parametrize("tag_position,prerelease", [
    ("on-main", "false"), ("ahead-of-main", "true"), ("missing-main", None),
])
def test_bridge_release_classifies_the_tagged_commit(tmp_path, tag_position, prerelease):
    job = bridge_release_job("version")
    git_env = {
        "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_AUTHOR_NAME": "Release fixture", "GIT_AUTHOR_EMAIL": "fixture@example.test",
        "GIT_COMMITTER_NAME": "Release fixture", "GIT_COMMITTER_EMAIL": "fixture@example.test",
    }

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=tmp_path, env=git_env, text=True).strip()

    git("init", "--quiet")
    (tmp_path / "bridge").mkdir()
    (tmp_path / "bridge/Cargo.toml").write_text('version = "9.8.7"\n')
    git("add", "bridge/Cargo.toml")
    git("commit", "--quiet", "-m", "Versioned bridge")
    older = git("rev-parse", "HEAD")
    git("commit", "--quiet", "--allow-empty", "-m", "Later change")
    if tag_position == "on-main":
        git("update-ref", "refs/remotes/origin/main", "HEAD")
        git("checkout", "--quiet", "--detach", older)
    elif tag_position == "ahead-of-main":
        git("update-ref", "refs/remotes/origin/main", older)

    output = tmp_path / "output"
    result = run_release_step(
        job, "derive", tmp_path, TAG="bridge-v9.8.7", GITHUB_REF="refs/tags/bridge-v9.8.7",
        RELEASES_REPO="owner/releases", GITHUB_OUTPUT=str(output),
    )
    if prerelease is None:
        assert result.returncode != 0
        assert not output.exists()
    else:
        assert result.returncode == 0, result.stderr
        assert f"prerelease={prerelease}" in output.read_text().splitlines()

    checkout = job["steps"][0]
    assert checkout["uses"].startswith("actions/checkout@")
    assert checkout["with"]["fetch-depth"] == 0
    assert job["outputs"]["prerelease"] == "${{ steps.derive.outputs.prerelease }}"


@pytest.mark.parametrize("prerelease,draft,flags", [
    ("false", "true", ["--latest"]),
    ("true", "true", ["--prerelease", "--latest=false"]),
    ("true", "false", []),
    ("false", "false", []),
])
def test_bridge_release_flags_and_notes(tmp_path, prerelease, draft, flags):
    job = bridge_release_job("publish")
    steps = {step.get("id"): step for step in job["steps"]}
    for step_id in ("notes", "publish"):
        assert steps[step_id]["env"]["PRERELEASE"] == "${{ needs.version.outputs.prerelease }}"
    changelog = tmp_path / "changelog-entry.md"
    changelog.write_text("## [9.8.7] - 2026-11-25\n\nA fixture release.\n")
    notes = run_release_step(
        job, "notes", tmp_path, PRERELEASE=prerelease, VERSION="9.8.7",
        SIGNED="true", COMMIT="a" * 40, SOURCE_REPO="owner/source",
        CHANGELOG_ENTRY=str(changelog), COSIGN_IDENTITY_REGEXP="fixture", COSIGN_ISSUER="fixture",
    )
    assert notes.returncode == 0, notes.stderr
    body = (tmp_path / "notes.md").read_text()
    assert body.startswith(changelog.read_text())
    assert ("pre-release cut from `dev`" in body) == (prerelease == "true")
    assert ("https://getbuild.ing/install.sh | sh" in body) == (prerelease == "false")

    gh = tmp_path / "gh"
    gh.write_text(
        '#!/bin/sh\n'
        'printf "%s\\n" "$*" >> "$CALLS"\n'
        'if [ "$2" = view ]; then printf "%s\\n" "$DRAFT"; fi\n'
    )
    gh.chmod(0o700)
    calls = tmp_path / "calls"
    result = run_release_step(
        job, "publish", tmp_path, PATH=f"{tmp_path}:/usr/bin:/bin",
        TAG="bridge-v9.8.7", REPO="owner/releases", PRERELEASE=prerelease,
        CALLS=str(calls), DRAFT=draft,
    )
    assert result.returncode == 0, result.stderr
    expected = ["release view bridge-v9.8.7 --repo owner/releases --json isDraft --jq .isDraft"]
    if draft == "true":
        expected.append(" ".join([
            "release edit bridge-v9.8.7 --repo owner/releases --draft=false",
            *flags, "--notes-file notes.md",
        ]))
    assert calls.read_text().splitlines() == expected


def renderer():
    spec = importlib.util.spec_from_file_location("dev_render", ROOT / "deploy/render_dev.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_renderer_pins_every_image_and_splits_migration_before_rollout():
    phases = renderer().render(dev_resources(), APP_IMAGE, RELAY_IMAGE)
    assert set(phases) == {"migrate", "app", "provisioner", "relay"}
    assert [d["kind"] for d in phases["migrate"]] == ["Job"]
    assert [(d["kind"], d["metadata"]["name"]) for d in phases["provisioner"]] == [("Deployment", PROVISIONER)]
    for phase in ("app", "migrate", "provisioner", "relay"):
        pods = [d for d in phases[phase] if d["kind"] in ("Deployment", "Job")]
        assert len(pods) == 1
        container = pods[0]["spec"]["template"]["spec"]["containers"][0]
        assert container["image"] == (RELAY_IMAGE if phase == "relay" else APP_IMAGE)


@pytest.mark.parametrize("image", ["ghcr.io/zechcodes/build-app:latest", "ghcr.io/zechcodes/build-app-dev:abc", APP_IMAGE[:-1]])
def test_renderer_refuses_non_dev_or_unpinned_images(image):
    with pytest.raises(ValueError):
        renderer().render(dev_resources(), image, RELAY_IMAGE)


@pytest.mark.parametrize("mutation", [
    "namespace", "cluster-resource", "secret", "config-map", "worker-service", "unknown-image",
])
def test_renderer_refuses_out_of_scope_resources(mutation):
    docs = dev_resources()
    if mutation == "namespace":
        docs[0]["metadata"]["namespace"] = "8ly"
    elif mutation == "cluster-resource":
        docs.append({"kind": "Namespace", "metadata": {"name": "build-dev"}})
    elif mutation == "secret":
        docs.append({"kind": "Secret", "metadata": {"namespace": "build-dev", "name": "unexpected"}})
    elif mutation == "config-map":
        docs.append({"kind": "ConfigMap", "metadata": {"namespace": "build-dev", "name": PROVISIONER}})
    elif mutation == "worker-service":
        docs.append({"kind": "Service", "metadata": {"namespace": "build-dev", "name": PROVISIONER}})
    else:
        deployment = next(d for d in docs if d["kind"] == "Deployment")
        deployment["spec"]["template"]["spec"]["containers"][0]["image"] = "ghcr.io/zechcodes/build-app:latest"
    with pytest.raises(ValueError):
        renderer().render(docs, APP_IMAGE, RELAY_IMAGE)


@pytest.mark.parametrize("resources", [
    [{"kind": "StatefulSet", "metadata": {"namespace": "build-dev", "name": "build-postgres"}}],
    [{"kind": "Service", "metadata": {"namespace": "build-dev", "name": "build-postgres"}}],
    [{"kind": "PersistentVolumeClaim", "metadata": {"namespace": "build-dev", "name": "data-build-postgres-0"}}],
])
def test_renderer_refuses_dev_database_resources(resources):
    docs = [d for d in dev_resources() if d["metadata"]["name"] != "build-postgres"]
    with pytest.raises(ValueError, match="unexpected resource or namespace"):
        renderer().render(docs + resources, APP_IMAGE, RELAY_IMAGE)


def test_failed_cancelled_or_skipped_images_never_deploy():
    contract = runpy.run_path(str(ROOT / ".github/test-transport-workflow.py"))
    evaluate = contract["evaluate_condition"]
    for name in ("deploy-app", "deploy-relay"):
        condition = workflow()["jobs"][name]["if"][3:-2].strip()
        for result in ("failure", "cancelled", "skipped", "success"):
            context = {"needs": {"build-app": {"result": result}, "build-relay": {"result": result}}}
            assert evaluate(condition, context) == (result == "success")


@pytest.mark.parametrize("result", ["failure", "cancelled", "skipped", "success"])
def test_prod_deploy_requires_successful_aggregate(result):
    evaluate = runpy.run_path(str(ROOT / ".github/test-transport-workflow.py"))["evaluate_condition"]
    for name in ("deploy-app", "deploy-relay"):
        condition = production_workflow()["jobs"][name]["if"][3:-2].strip()
        context = {"github": {"event_name": "push", "ref": "refs/heads/main"},
                   "needs": {"build-app": {"result": "success"}, "build-relay": {"result": "success"},
                             "validation": {"result": result}}}
        assert evaluate(condition, context) == (result == "success")


@pytest.mark.parametrize("target", ["app", "relay"])
def test_independent_rollout_requires_only_its_own_digest(target):
    phases = renderer().render(dev_resources(), APP_IMAGE if target == "app" else None,
                               RELAY_IMAGE if target == "relay" else None, target=target)
    assert set(phases) == ({"migrate", "app", "provisioner"} if target == "app" else {"relay"})
    with pytest.raises(ValueError):
        renderer().render(dev_resources(), None, None, target=target)


@pytest.mark.parametrize("config_name,host,relay", [
    ("app.yaml", "getbuild.ing", "relay.getbuild.ing"),
    ("app.channel-dev.yaml", "dev.getbuild.ing", "relay-dev.getbuild.ing"),
])
def test_actual_hosted_cookie_headers_csrf_and_passkey_rp(tmp_path, monkeypatch, config_name, host, relay):
    import asyncio
    from types import SimpleNamespace

    from litestar.testing import TestClient
    from skrift.asgi import create_app
    from skrift.auth.second_factors.passkey_service import _resolve_origin, _resolve_rp_id
    from skrift.config import get_settings

    from buildapp.db_test_support import create_skrift_schema_in

    database = tmp_path / "hosted.db"
    asyncio.run(create_skrift_schema_in(database))
    hosted_config = config(config_name)
    (tmp_path / "app.yaml").write_text(yaml.safe_dump(hosted_config))
    (tmp_path / "templates").symlink_to(ROOT / "skriftapp/templates")
    monkeypatch.chdir(tmp_path)
    for key, value in {"SKRIFT_ENV": "production", "SECRET_KEY": "disposable-unique-" + host,
                       "DATABASE_URL": f"sqlite+aiosqlite:///{database}",
                       "SMTP_USERNAME": "test@example.com", "SMTP_PASSWORD": "disposable",
                       "SMTP_FROM_ADDRESS": "test@example.com"}.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    try:
        settings = get_settings()
        request = SimpleNamespace(base_url="https://spoofed.invalid", app=SimpleNamespace(state=SimpleNamespace()))
        assert _resolve_origin(request, settings) == f"https://{host}"
        assert _resolve_rp_id(request, settings) == host
        with TestClient(create_app(), base_url=f"https://{host}") as client:
            page = client.get("/auth/login")
            assert page.status_code == 200
            cookie = page.headers["set-cookie"].lower()
            assert "secure" in cookie and "httponly" in cookie and "samesite=lax" in cookie
            assert "domain=" not in cookie
            assert f"wss://{relay}" in page.headers["content-security-policy"]
            assert "access-control-allow-origin" not in page.headers
            # Exercise onboarding through the real config and dependency wiring.
            downloads = client.get("/app/downloads").json()
            if config_name == "app.channel-dev.yaml":
                assert downloads["install_command"] is None
                assert "source-built" in downloads["installation_notice"]
                assert client.get("/install.sh").status_code == 404
                assert client.get("/install-desktop.sh").status_code == 404
                assert client.get("/app/downloads/linux-x86_64").status_code == 404
                docs = client.get("/docs")
                assert docs.status_code == 200
                assert "source-built" in docs.text
                assert "curl" not in docs.text
            else:
                assert downloads["install_command"] == 'curl -fsSL "https://getbuild.ing/install.sh" | sh'
                assert downloads["desktop_install_command"] == 'curl -fsSL "https://getbuild.ing/install-desktop.sh" | sh'
                for path in ("/install.sh", "/install-desktop.sh"):
                    installer = client.get(path)
                    assert installer.status_code == 200
                    assert installer.text.startswith("#!/bin/sh")
                artifact = client.get("/app/downloads/linux-x86_64", follow_redirects=False)
                assert artifact.status_code == 302
                assert artifact.headers["location"].endswith("/build-bridge-linux-x86_64.tar.gz")
                docs = client.get("/docs")
                assert docs.status_code == 200
                assert escape(downloads["install_command"]) in docs.text
                assert escape(downloads["desktop_install_command"]) in docs.text
            refused = client.post("/auth/passkey/options", data={"email": "test@example.com"})
            assert refused.status_code == 400
            assert refused.json()["error"] == "invalid_csrf"
    finally:
        get_settings.cache_clear()
