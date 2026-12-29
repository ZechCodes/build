"""Owner-only reads, exports and erasure of the two debug file families."""
import json
import os
import sys
from contextlib import ExitStack, suppress
from pathlib import Path

import debug_files as files

from .place import BRIDGES, LONGEST, MARKER, Place

BRIDGE_DIRECTORY = "voice-logs"


def add_arguments(commands, service_id):
    parser = commands.add_parser("logs", help="read, export or erase private voice debug logs")
    actions = parser.add_subparsers(dest="log_action", required=True)
    for name in ("show", "export", "delete"):
        action = actions.add_parser(name)
        action.add_argument("id", nargs="?", type=service_id, help="installed kit ID, omit for bridge logs alone")
        action.add_argument("--folder", help="custom installation root for the named kit")
        bridge = action.add_mutually_exclusive_group()
        bridge.add_argument("--channel", choices=BRIDGES, help="which local Build bridge's logs to use")
        bridge.add_argument("--bridge-folder", help="custom state root for the local Build bridge")
        if name == "export":
            action.add_argument("--output", type=Path, required=True, help="absolute path to a new file in a private directory")


class LogSelection(ValueError):
    """The requested kit or destination is outside the command's scope."""


def _registered_bridge(place):
    try:
        with files.open_directory(place.folder) as directory:
            marker = files.inspect(directory, MARKER, limit=LONGEST)
            if marker is None:
                raise FileNotFoundError()
            with files.open_file(directory, MARKER, marker, limit=LONGEST) as file:
                settings = json.loads(os.read(file, LONGEST))
        bridge = Path(settings["bridge"])
        if not bridge.is_absolute():
            raise ValueError()
        return bridge
    except FileNotFoundError:
        raise LogSelection("The named kit was not found. Omit its ID for bridge logs alone.") from None
    except (ValueError, TypeError, KeyError, RecursionError):
        raise LogSelection("The kit's saved bridge setting is invalid.") from None


def _targets(options):
    if not options.id and options.folder:
        raise LogSelection("Name the installed kit when using --folder.")
    kit = Place(options.id, options.folder, resolve_root=False) if options.id else None
    registered = _registered_bridge(kit) if kit else BRIDGES["production"]
    if options.bridge_folder:
        bridge = Path(options.bridge_folder).absolute()
    else:
        bridge = BRIDGES[options.channel] if options.channel else registered
    yield "All voice debug logs for the selected bridge", bridge, BRIDGE_DIRECTORY
    if kit:
        yield "Voice debug logs for the named kit", kit.state, files.LOG_DIRECTORY


def _locked_entries(stack, targets, *, delete):
    """Preflight both families before yielding any text or removing any names."""
    entries = []
    for _, root, name in targets:
        directory = stack.enter_context(files.lock_family(root, name, exclusive=delete))
        if directory is None:
            continue
        for filename in reversed(files.NAMES):
            info = files.inspect(directory, filename)
            if info is None:
                continue
            file = stack.enter_context(files.open_file(directory, filename, info))
            if not delete:
                files.check_line_boundary(file, info.st_size)
            entries.append((directory, filename, info, file))
    return entries


def _copy(entries, output):
    for _, _, info, file in entries:
        left = info.st_size
        while left:
            data = os.read(file, min(left, 64 * 1024))
            if not data:
                raise files.UnsafeLog()
            output.write(data)
            left -= len(data)
    output.flush()


def _delete(entries):
    for directory, filename, before, _ in entries:
        current = files.inspect(directory, filename)
        if current is None or files.identity(current) != files.identity(before):
            raise files.UnsafeLog()
        os.unlink(filename, dir_fd=directory)


def _export(entries, target, targets):
    if not target.is_absolute() or any(target.is_relative_to(root / name) for _, root, name in targets):
        raise LogSelection("Use an absolute export path outside both log directories.")
    with files.open_directory(target.parent, private=True) as directory:
        flags = files.SAFE_OPEN | os.O_WRONLY | os.O_CREAT | os.O_EXCL
        file = os.open(target.name, flags, mode=0o600, dir_fd=directory)
        before = os.fstat(file)
        try:
            with os.fdopen(file, "wb") as output:
                _copy(entries, output)
                os.fsync(output.fileno())
        except BaseException:
            with suppress(OSError):
                current = os.stat(target.name, dir_fd=directory, follow_symlinks=False)
                if files.identity(current) == files.identity(before):
                    os.unlink(target.name, dir_fd=directory)
            raise


def run(options):
    try:
        targets = list(_targets(options))
        for scope, root, name in targets:
            print(f"{scope} in {str(root / name)!r}", file=sys.stderr, flush=True)
        delete = options.log_action == "delete"
        with ExitStack() as stack:
            entries = _locked_entries(stack, targets, delete=delete)
            if delete:
                _delete(entries)
            elif options.log_action == "export":
                _export(entries, options.output, targets)
            else:
                _copy(entries, sys.stdout.buffer)
        return 0
    except LogSelection as error:
        print(f"voice-kit: {error}", file=sys.stderr)
    except BlockingIOError:
        print("voice-kit: Voice log storage is busy. Try again.", file=sys.stderr)
    except FileExistsError:
        print("voice-kit: The export path already exists.", file=sys.stderr)
    except OSError:
        print("voice-kit: Voice log storage or the export path is unavailable or unsafe.", file=sys.stderr)
    return 1
