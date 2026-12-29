"""Load the dev device's explicit native OpenCode executable setting."""

import os
from pathlib import Path
import stat
import tomllib

from .runtime import BuildctlError


def load_opencode_settings(env):
    if env.channel != "dev":
        return {}
    path = env.state_root / "opencode.toml"
    try:
        return read_opencode_settings(env.path(path))
    except BuildctlError as error:
        reason = str(error)
    except tomllib.TOMLDecodeError:
        reason = "invalid TOML syntax"
    except UnicodeError:
        reason = "configuration must be UTF-8"
    except (OSError, RuntimeError):
        reason = "cannot read configuration or inspect executable"
    raise BuildctlError(
        f"invalid OpenCode configuration in {path}: {reason}; "
        "fix it or move it aside to run without OpenCode"
    ) from None


def read_opencode_settings(path):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {}
    with os.fdopen(descriptor, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(metadata.st_mode)
            or stat.S_IMODE(metadata.st_mode) != 0o600
            or metadata.st_uid != os.getuid()
        ):
            raise BuildctlError("configuration must be a regular mode 0600 file you own")
        raw = tomllib.load(stream)
    return {"BRIDGE_OPENCODE_BIN": opencode_binary(raw)}


def opencode_binary(raw):
    if set(raw) != {"binary"}:
        raise BuildctlError("configuration must contain exactly one binary key")
    binary = raw["binary"]
    if (
        not isinstance(binary, str)
        or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in binary)
        or not Path(binary).is_absolute()
    ):
        raise BuildctlError("binary must be an absolute path without control characters")
    if not Path(binary).is_file() or not os.access(binary, os.X_OK):
        raise BuildctlError("binary must name an executable file")
    return binary
