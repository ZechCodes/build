"""Workspace locations use temporary homes; no bridge, unit or mount is touched."""

import json
import os
from pathlib import Path

import pytest

from buildctl.bridge import management_lock
from buildctl.cli import main
from buildctl.registry import load_registry

REGISTRY = Path(__file__).parents[1] / "environments.toml"
SETTINGS = ".workspace-locations.json"
MARKER = ".build-workspace-location"


@pytest.fixture
def env(tmp_path):
    env = load_registry(REGISTRY, tmp_path)["dev"]
    (env.state_root / "worktrees/workspaces").mkdir(parents=True)
    projects = [{"id": "proj-1"}, {"id": "proj-2"}]
    (env.state_root / "config.json").write_text(json.dumps({"projects": projects}))
    (tmp_path / "drive").mkdir()
    return env


def run(env, *args, name="dev"):
    return main(
        ["--env", name, "bridge", "workspace-location", *map(str, args)],
        home=env.home,
        registry_path=REGISTRY,
    )


def settings(env):
    return env.state_root / "worktrees/workspaces" / SETTINGS


def projects(env):
    return json.loads(settings(env).read_text())["projects"]


def test_set_creates_marks_and_records_the_location(env, capsys):
    path = env.home / "drive/workspaces"
    assert run(env, "proj-1", path) == 0
    marker = (path / MARKER).read_text().strip()
    assert json.loads(settings(env).read_text())["version"] == 1
    assert projects(env) == {
        "proj-1": {
            "active": str(path),
            "locations": [{"path": str(path), "id": marker}],
        }
    }
    assert settings(env).stat().st_mode & 0o777 == 0o600
    report = json.loads(capsys.readouterr().out)
    assert report["applies"] == "next bridge start"
    assert not list(settings(env).parent.glob(".*tmp*"))


def test_repeating_it_changes_nothing(env):
    path = env.home / "drive/workspaces"
    assert run(env, "proj-1", path) == 0
    before = settings(env).read_text()
    assert run(env, "proj-1", path) == 0
    assert settings(env).read_text() == before


def test_changing_or_clearing_it_keeps_every_earlier_location(env):
    first, second = env.home / "drive/first", env.home / "drive/second"
    assert run(env, "proj-1", first) == 0
    assert run(env, "proj-1", second) == 0
    assert run(env, "proj-1", "--default") == 0
    entry = projects(env)["proj-1"]
    assert entry["active"] is None
    assert [item["path"] for item in entry["locations"]] == [str(first), str(second)]


def test_projects_share_a_location_without_replacing_its_marker(env):
    path = env.home / "drive/workspaces"
    assert run(env, "proj-1", path) == 0
    assert run(env, "proj-2", path) == 0
    entries = projects(env)
    assert entries["proj-1"]["locations"] == entries["proj-2"]["locations"]


def test_default_without_a_setting_writes_nothing(env):
    assert run(env, "proj-1", "--default") == 0
    assert not settings(env).exists()


def test_a_known_location_with_its_drive_missing_is_not_recreated(env, capsys):
    path = env.home / "drive/workspaces"
    assert run(env, "proj-1", path) == 0
    before = settings(env).read_text()
    (path / MARKER).unlink()
    path.rmdir()
    assert run(env, "proj-1", path) == 1
    assert "drive" in capsys.readouterr().err
    assert not path.exists()
    assert settings(env).read_text() == before


def test_unsafe_paths_are_refused(env):
    drive = env.home / "drive"
    (env.home / "link").symlink_to(drive)
    (drive / "used").mkdir()
    (drive / "used/file").touch()
    (drive / "open").mkdir()
    (drive / "open").chmod(0o777)
    assert run(env, "proj-1", drive / "ok") == 0
    before = settings(env).read_text()
    for path in (
        "relative",
        env.home / "link/workspaces",
        env.home / "missing/workspaces",
        env.state_root / "elsewhere",
        env.state_root.parent,
        env.home / ".build/workspaces",
        drive / "used",
        drive / "open",
        drive / "ok/nested",
        drive,
    ):
        assert run(env, "proj-1", path) == 1, path
    assert settings(env).read_text() == before
    assert not (env.home / "missing").exists()


def test_every_bridge_state_directory_is_refused_as_an_overlap(env, capsys):
    roots = (env.state_root, env.home / ".build", *env.other_roots)
    for root in roots:
        root.mkdir(parents=True, exist_ok=True)
        for path in (root, root / "workspaces"):
            assert run(env, "proj-1", path) == 1, path
            assert "overlaps a bridge state directory" in capsys.readouterr().err
        assert not (root / "workspaces").exists()
    assert not settings(env).exists()


def test_a_directory_owned_by_someone_else_is_refused(env, monkeypatch, capsys):
    path = env.home / "drive/workspaces"
    path.mkdir(mode=0o700)
    monkeypatch.setattr(
        "buildctl.workspace_location.os.getuid", lambda uid=os.getuid(): uid + 1
    )
    assert run(env, "proj-1", path) == 1
    assert "must be yours" in capsys.readouterr().err
    assert not list(path.iterdir())
    assert not settings(env).exists()


def test_a_new_location_is_private_whatever_the_umask(env):
    path = env.home / "drive/workspaces"
    before = os.umask(0)
    try:
        assert run(env, "proj-1", path) == 0
    finally:
        os.umask(before)
    assert path.stat().st_mode & 0o777 == 0o700


def test_nothing_changes_while_another_operation_holds_the_lock(env, capsys):
    first, second = env.home / "drive/first", env.home / "drive/second"
    assert run(env, "proj-1", first) == 0
    before = settings(env).read_text()
    with management_lock(env):
        assert run(env, "proj-1", second) == 1
        assert run(env, "proj-1", "--default") == 1
    assert capsys.readouterr().err.count("buildctl: another ") == 2
    assert not second.exists()
    assert settings(env).read_text() == before


def test_unknown_projects_and_damaged_settings_are_refused(env):
    path = env.home / "drive/workspaces"
    assert run(env, "proj-9", path) == 1
    assert not path.exists()
    settings(env).write_text("not json")
    assert run(env, "proj-1", path) == 1
    assert settings(env).read_text() == "not json"


def test_prod_and_shared_worktrees_are_refused(env):
    path = env.home / "drive/workspaces"
    assert run(env, "proj-1", path, name="prod") == 1
    shared = env.home / "shared"
    shared.mkdir()
    (env.state_root / "migration-roots.json").write_text(
        json.dumps({"projects_dir": str(shared), "worktrees": str(shared)})
    )
    assert run(env, "proj-1", path) == 1
    assert not path.exists()


@pytest.mark.parametrize("args", [["proj-1"], ["proj-1", "/x", "--default"]])
def test_exactly_one_of_path_and_default_is_required(env, args):
    with pytest.raises(SystemExit):
        run(env, *args)
