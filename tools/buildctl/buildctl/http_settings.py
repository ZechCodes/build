"""Validate host-local HTTPS settings without opening certificate or key files."""

import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import tomllib
from urllib.parse import urlsplit
from uuid import UUID

from .runtime import BuildctlError

REQUIRED = {"bind", "origin", "tls_cert", "tls_key"}
ASCII_ORIGIN_ERROR = (
    "HTTP origin host must be an ASCII DNS name, IPv4 or bracketed IPv6 address"
)


def saved_http_status(env):
    """Report configured HTTPS from bridge state, or None if uninitialized."""
    path = env.state_root / "connections.json"
    try:
        path = env.path(path)
        try:
            descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return None
        with os.fdopen(descriptor, "rb") as stream:
            metadata = os.fstat(stream.fileno())
            if (
                not stat.S_ISREG(metadata.st_mode)
                or metadata.st_nlink != 1
                or metadata.st_uid != os.geteuid()
                or metadata.st_mode & 0o077
            ):
                raise ValueError("non-private connection settings")
            limit = 65536
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError("connection settings exceed size limit")
        return parse_saved_http_status(
            json.loads(data.decode("utf-8"), object_pairs_hook=unique_keys)
        )
    except (BuildctlError, OSError, ValueError, RuntimeError):
        return {"configured": False, "error": "invalid or unreadable connections.json"}


def unique_keys(pairs):
    fields = {}
    for key, value in pairs:
        if key in fields:
            raise ValueError("duplicate connection settings key")
        fields[key] = value
    return fields


def parse_saved_http_status(document):
    required = {"version", "revision", "mode", "direct"}
    if (
        not isinstance(document, dict)
        or not required <= document.keys()
        or document.keys() - (required | {"imported_environment", "profiles"})
    ):
        raise ValueError("invalid connection settings")
    version, revision, direct = (
        document["version"],
        document["revision"],
        document["direct"],
    )
    if (
        type(version) is not int
        or version != 1
        or not (type(revision) is int and 0 < revision < 2**64)
    ):
        raise ValueError("unsupported connection settings version or revision")
    validate_imported_environment(document.get("imported_environment"))
    mode = document["mode"]
    if (
        mode not in ("personal", "hosted")
        or not isinstance(direct, list)
        or len(direct) > 16
        or not isinstance(document.get("profiles", []), list)
        or len(document.get("profiles", [])) > 16
    ):
        raise ValueError("invalid direct connection list")
    statuses = [saved_route_status(route) for route in direct]
    legacy = sum(not route.get("named", False) for route in direct)
    if legacy > int(mode == "personal"):
        raise ValueError("invalid legacy HTTPS slot")
    if len({route["id"] for route in direct}) != len(direct):
        raise ValueError("duplicate direct connection")
    active = [status for status in statuses if status["configured"]]
    if not active:
        return {"configured": False}
    if len(active) == 1:
        return active[0]
    return {"configured": True, "addresses": active}


def validate_imported_environment(value):
    if value is not None and (
        not isinstance(value, list)
        or len(value) != 32
        or any(type(byte) is not int or not 0 <= byte <= 255 for byte in value)
    ):
        raise ValueError("invalid imported environment fingerprint")


def saved_route_status(route):
    if (
        not isinstance(route, dict)
        or not {"id", "enabled", "settings"} <= route.keys()
        or route.keys()
        - {"id", "enabled", "settings", "ca", "imported", "named", "direct_termination"}
        or not isinstance(route.get("imported", False), bool)
        or not isinstance(route.get("named", False), bool)
        or not isinstance(route.get("direct_termination", False), bool)
        or not isinstance(route["id"], str)
        or not isinstance(route["enabled"], bool)
    ):
        raise ValueError("invalid direct connection")
    UUID(route["id"])
    settings = route["settings"]
    if (
        not isinstance(settings, dict)
        or not REQUIRED <= settings.keys()
        or settings.keys() - (REQUIRED | {"allowed_origins"})
    ):
        raise ValueError("invalid direct HTTPS settings")
    validate_saved_tls_paths(settings, route.get("ca"))
    validate_saved_bind(settings["bind"])
    validate_origin(settings["origin"], allow_trailing_slash=True, allow_idna=True)
    if settings.get("allowed_origins") is not None:
        validate_allowlist(settings["allowed_origins"], allow_idna=True)
    if not route["enabled"]:
        return {"configured": False}
    return {"configured": True, "origin": settings["origin"], "bind": settings["bind"]}


def validate_saved_tls_paths(settings, ca):
    paths = [settings["tls_cert"], settings["tls_key"]]
    if ca is not None:
        paths.append(ca)
    if any(not isinstance(path, str) or not path.startswith("/") for path in paths):
        raise ValueError("invalid TLS paths")


def validate_saved_bind(value):
    if not isinstance(value, str):
        raise ValueError("invalid HTTPS socket address")
    address, _, port = value.rpartition(":")
    if not re.fullmatch(r"[0-9]+", port) or not 1 <= int(port) <= 65535:
        raise ValueError("invalid HTTPS socket port")
    if address.startswith("[") and address.endswith("]"):
        address, separator, scope = address[1:-1].partition("%")
        if separator and (not re.fullmatch(r"[0-9]+", scope) or int(scope) >= 2**32):
            raise ValueError("invalid HTTPS socket scope")
        ipaddress.IPv6Address(address)
    else:
        ipaddress.IPv4Address(address)


def load_http_settings(env):
    path = env.state_root / "http.toml"
    try:
        return read_http_settings(env, env.path(path))
    except BuildctlError as error:
        reason = str(error)
    except tomllib.TOMLDecodeError:
        reason = "invalid TOML syntax"
    except OSError:
        reason = "cannot read configuration or inspect TLS files"
    except (ValueError, TypeError):
        reason = "invalid address, port or configuration encoding"
    raise BuildctlError(
        f"invalid HTTP configuration in {path}: {reason}; "
        "fix it or move it aside to omit the legacy HTTPS environment. "
        "Use build-bridge connections to change saved HTTPS settings."
    ) from None


def read_http_settings(env, path):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {}
    except OSError as error:
        raise BuildctlError("cannot open HTTP configuration") from error
    with os.fdopen(descriptor, "rb") as stream:
        require_private_file(os.fstat(stream.fileno()))
        raw = tomllib.load(stream)
    return validate_http_settings(env, raw)


def require_private_file(metadata):
    if (
        not stat.S_ISREG(metadata.st_mode)
        or stat.S_IMODE(metadata.st_mode) != 0o600
        or metadata.st_uid != os.getuid()
    ):
        raise BuildctlError(
            "HTTP configuration and TLS key must be owner-owned mode 0600 files"
        )


def validate_http_settings(env, raw):
    if not REQUIRED <= raw.keys() or raw.keys() - (REQUIRED | {"allowed_origins"}):
        raise BuildctlError("HTTP configuration has missing or unknown keys")
    validate_bind(raw["bind"])
    validate_origin(raw["origin"])
    result = {
        "BRIDGE_HTTP_ENABLED": "true",
        "BRIDGE_HTTP_BIND": raw["bind"],
        "BRIDGE_HTTP_ORIGIN": raw["origin"],
    }
    for name in ("tls_cert", "tls_key"):
        path = tls_path(env, raw[name])
        metadata = path.stat()
        if not stat.S_ISREG(metadata.st_mode):
            raise BuildctlError("HTTP TLS paths must be regular files")
        if name == "tls_key":
            require_private_file(metadata)
        result[f"BRIDGE_HTTP_{name.upper()}"] = str(path)
    if "allowed_origins" in raw:
        result["BRIDGE_HTTP_ALLOWED_ORIGINS"] = validate_allowlist(
            raw["allowed_origins"]
        )
    return result


def tls_path(env, value):
    if not isinstance(value, str) or not value or any(ord(char) < 32 for char in value):
        raise BuildctlError("HTTP TLS paths must be absolute paths")
    path = Path(value)
    if not path.is_absolute():
        raise BuildctlError("HTTP TLS paths must be absolute paths")
    return env.path(path)


def validate_bind(value):
    if not isinstance(value, str):
        raise BuildctlError("HTTP bind must be an explicit IP:port with a nonzero port")
    match = re.fullmatch(r"(?:\[([0-9a-fA-F:]+)\]|([0-9.]+)):([0-9]+)", value)
    if not match or not 1 <= int(match[3]) <= 65535:
        raise BuildctlError("HTTP bind must be an explicit IP:port with a nonzero port")
    address = ipaddress.ip_address(match[1] or match[2])
    if bool(match[1]) != (address.version == 6):
        raise BuildctlError("HTTP IPv6 bind addresses must use brackets")


def validate_origin(value, *, allow_trailing_slash=False, allow_idna=False):
    if not isinstance(value, str) or len(value.encode("utf-8")) > 2048:
        raise BuildctlError("HTTP origins must be strings of at most 2048 bytes")
    if not allow_idna and not value.isascii():
        raise BuildctlError(ASCII_ORIGIN_ERROR)
    if any(char in value for char in "*@\\%,"):
        raise BuildctlError("HTTP origins must be exact HTTPS origins without a path")
    if any(
        char.isspace() or ord(char) < 32 or 127 <= ord(char) <= 159 for char in value
    ):
        raise BuildctlError("HTTP origins must be exact HTTPS origins without a path")
    url = urlsplit(value)
    allowed_paths = ("", "/") if allow_trailing_slash else ("",)
    if (
        url.scheme != "https"
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or url.path not in allowed_paths
        or "?" in value
        or "#" in value
        or url.port == 0
        or url.netloc.endswith(":")
    ):
        raise BuildctlError(
            "HTTP origins must be exact HTTPS origins without a path or port 0"
        )

    validate_origin_host(url, allow_idna=allow_idna)


def validate_origin_host(url, *, allow_idna=False):
    """Validate ASCII hosts while rejecting WHATWG IPv4 aliases."""
    host = url.hostname
    if url.netloc.startswith("["):
        if not re.fullmatch(r"\[[0-9a-fA-F:.]+\](?::[0-9]+)?", url.netloc):
            raise BuildctlError("HTTP origin host must be a bracketed IPv6 address")
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            raise BuildctlError(
                "HTTP origin host must be a valid IPv6 address"
            ) from None
        return
    dns_host = host.encode("idna").decode("ascii") if allow_idna else host
    validate_dns_host(dns_host, allow_idna=allow_idna)
    # URL's IPv4 parser treats numeric and hexadecimal final labels as IPs.
    last_label = dns_host.rsplit(".", 1)[-1]
    if re.fullmatch(r"[0-9]+|0[xX][0-9a-fA-F]*", last_label):
        try:
            canonical = str(ipaddress.IPv4Address(host))
        except ValueError:
            raise BuildctlError(
                "HTTP origin host must use canonical IPv4 notation"
            ) from None
        if url.hostname != canonical:
            raise BuildctlError("HTTP origin host must use canonical IPv4 notation")


def validate_dns_host(host, *, allow_idna=False):
    if not allow_idna and any(
        part.lower().startswith("xn--") for part in host.split(".")
    ):
        raise BuildctlError(ASCII_ORIGIN_ERROR)
    label = r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?"
    if len(host) > 253 or not all(
        re.fullmatch(label, part) for part in host.split(".")
    ):
        raise BuildctlError(
            "HTTP origin host must have DNS labels of 1..63 alphanumerics or hyphens and no trailing dot"
        )


def validate_allowlist(values, *, allow_idna=False):
    if not isinstance(values, list) or not 1 <= len(values) <= 16:
        raise BuildctlError(
            "HTTP allowed_origins must contain 1..16 exact HTTPS origins"
        )
    for value in values:
        validate_origin(value, allow_trailing_slash=True, allow_idna=allow_idna)
    return ",".join(values)
