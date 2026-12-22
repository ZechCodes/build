"""Choose where one project's new workspaces are stored.

The bridge reads the settings when it starts. A workspace never moves, so every
location a project has used stays listed. The marker file is how the bridge
tells the right drive from an empty directory left where it was mounted.
"""

import json
import os
from pathlib import Path
import stat
import tempfile
import uuid

from .bridge import management_lock
from .runtime import BuildctlError

SETTINGS_FILE = ".workspace-locations.json"
MARKER_FILE = ".build-workspace-location"
VERSION = 1


def set_workspace_location(env, project_id, path):
    """Record `path` for new workspaces; `None` returns to the default."""
    with management_lock(env):
        registry = registry_root(env)
        require_project(env, project_id)
        settings_path = env.path(registry / SETTINGS_FILE)
        projects = read_projects(settings_path)
        entry = projects.get(project_id, {"active": None, "locations": []})
        if path is not None:
            validate_path(env, path, projects)
            remember_location(entry, path, known_marker(projects, path))
        entry["active"] = None if path is None else str(path)
        if path is not None or project_id in projects:
            projects[project_id] = entry
            replace_file(
                settings_path,
                json.dumps({"version": VERSION, "projects": projects}, indent=2) + "\n",
            )
    return {
        "project": project_id,
        "location": entry["active"] or "default",
        "applies": "next bridge start",
    }


def registry_root(env):
    if env.migration_roots():
        raise BuildctlError(
            "workspace locations need worktrees inside this environment's state root"
        )
    root = env.path(env.state_root / "worktrees" / "workspaces")
    if not root.is_dir():
        raise BuildctlError("this bridge has no workspace directory yet")
    return root


def require_project(env, project_id):
    try:
        config = json.loads(env.path(env.state_root / "config.json").read_text())
        known = {project["id"] for project in config["projects"]}
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise BuildctlError("could not read the bridge's projects") from error
    if project_id not in known:
        raise BuildctlError("unknown project; use its id, such as proj-1")


def read_projects(path):
    try:
        raw = json.loads(path.read_text())
        if raw["version"] != VERSION:
            raise ValueError("unsupported version")
        for entry in raw["projects"].values():
            if set(entry) != {"active", "locations"}:
                raise ValueError("invalid entry")
            for location in entry["locations"]:
                location["path"], location["id"]
        return raw["projects"]
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        raise BuildctlError(f"invalid workspace location settings in {path}") from error


def validate_path(env, path, projects):
    if not path.is_absolute() or path.resolve() != path:
        raise BuildctlError("workspace location must be absolute without symlinks")
    reserved = (env.state_root, env.home / ".build", *env.other_roots)
    if any(overlaps(path, root.resolve()) for root in reserved):
        raise BuildctlError("workspace location overlaps a bridge state directory")
    known = {Path(item["path"]) for item in all_locations(projects)}
    if any(path != other and overlaps(path, other) for other in known):
        raise BuildctlError("workspace location overlaps another location")


def overlaps(left, right):
    return left.is_relative_to(right) or right.is_relative_to(left)


def all_locations(projects):
    return [item for entry in projects.values() for item in entry["locations"]]


def known_marker(projects, path):
    return next(
        (item["id"] for item in all_locations(projects) if item["path"] == str(path)),
        None,
    )


def remember_location(entry, path, marker):
    if marker is None:
        marker = prepare_location(path)
    elif read_marker(path) != marker:
        raise BuildctlError(
            "workspace location does not hold its marker; reconnect its drive first"
        )
    if all(item["path"] != str(path) for item in entry["locations"]):
        entry["locations"].append({"path": str(path), "id": marker})


def read_marker(path):
    try:
        return (path / MARKER_FILE).read_text().strip()
    except OSError:
        return None


def prepare_location(path):
    """Create only the last component: a missing parent may be a missing drive."""
    if not path.parent.is_dir():
        raise BuildctlError("workspace location's parent directory does not exist")
    path.mkdir(mode=0o700, exist_ok=True)
    metadata = path.stat()
    if metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) & 0o022:
        raise BuildctlError("workspace location must be yours and not writable by others")
    marker = read_marker(path)
    if marker:
        return marker  # An earlier attempt marked it before saving the setting.
    if any(path.iterdir()):
        raise BuildctlError("workspace location must be a new or empty directory")
    marker = str(uuid.uuid4())
    replace_file(path / MARKER_FILE, marker + "\n")
    return marker


def replace_file(path, text):
    with tempfile.NamedTemporaryFile(
        mode="w", dir=path.parent, prefix=".buildctl-tmp-", delete=False
    ) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)
