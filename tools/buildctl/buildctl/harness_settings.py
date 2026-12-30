"""Load an explicitly selected native harness executable for a dev device."""

import os
from pathlib import Path
import stat
import tomllib

from .runtime import BuildctlError


def load_harness_settings(env, *, filename, name, variable, allow_auto=False):
    if env.channel != "dev":
        return {}
    path = env.state_root / filename
    try:
        binary = read_harness_binary(env.path(path), allow_auto=allow_auto)
        return {variable: binary} if binary is not None else {}
    except BuildctlError as error:
        reason = str(error)
    except tomllib.TOMLDecodeError:
        reason = "invalid TOML syntax"
    except UnicodeError:
        reason = "configuration must be UTF-8"
    except (OSError, RuntimeError):
        reason = "cannot read configuration or inspect executable"
    raise BuildctlError(
        f"invalid {name} configuration in {path}: {reason}; "
        f"fix it or move it aside to run without {name}"
    ) from None


def read_harness_binary(path, *, allow_auto=False):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(metadata.st_mode)
            or stat.S_IMODE(metadata.st_mode) != 0o600
            or metadata.st_uid != os.getuid()
        ):
            raise BuildctlError("configuration must be a regular mode 0600 file you own")
        raw = tomllib.load(stream)
    return executable_path(raw, allow_auto=allow_auto)


def executable_path(raw, *, allow_auto=False):
    if set(raw) != {"binary"}:
        raise BuildctlError("configuration must contain exactly one binary key")
    binary = raw["binary"]
    if allow_auto and binary == "auto":
        return binary
    if (
        not isinstance(binary, str)
        or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in binary)
        or not Path(binary).is_absolute()
    ):
        raise BuildctlError("binary must be an absolute path without control characters")
    if not Path(binary).is_file() or not os.access(binary, os.X_OK):
        raise BuildctlError("binary must name an executable file")
    return binary
