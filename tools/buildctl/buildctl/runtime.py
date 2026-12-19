"""Process execution and the public-output boundary."""

import hashlib
from collections import deque
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryFile


class BuildctlError(Exception):
    """An operational error whose message is safe to show."""


SENSITIVE_NAME = re.compile(r"TOKEN|SECRET|PASSWORD|PRIVATE_KEY|IDENTITY")
CREDENTIAL_NAME = r"[\w-]*(?:token|secret|password|private[_-]?key|authorization|identity)[\w-]*"
CREDENTIAL_FIELD = rf'''["']?{CREDENTIAL_NAME}["']?\s*[:=]\s*'''
BEARER_VALUE = re.compile(r"(?i)Bearer\s+(\S+)")
JWT_VALUE = re.compile(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b")
STRUCTURED_CREDENTIAL = re.compile(rf'''(?ix)({CREDENTIAL_FIELD})("[^"\n]*"|'[^'\n]*'|[^\s,;}}]+)''')
PENDING_CREDENTIAL = re.compile(rf"(?i)\s*{CREDENTIAL_NAME}\s*[:=]\s*")
INLINE_PENDING_CREDENTIAL = re.compile(rf"(?i)(?<![\w-]){CREDENTIAL_FIELD}\Z")

# A quoted value has a closing delimiter. For an ambiguous unquoted value,
# suppress the rest of the line instead of guessing where the value ends.
DIAGNOSTIC_CREDENTIAL_VALUE = re.compile(
    rf'''(?ix)(?<![\w-]){CREDENTIAL_FIELD}("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|.+)'''
)


def sensitive_environment_values():
    for name, value in os.environ.items():
        if value and SENSITIVE_NAME.search(name):
            yield value


def redact(text: str) -> str:
    """Do not echo inherited credentials, bearer tokens or structured secrets."""
    for value in sensitive_environment_values():
        text = text.replace(value, "[redacted]")
    text = BEARER_VALUE.sub("Bearer [redacted]", text)
    text = JWT_VALUE.sub("[redacted]", text)
    return STRUCTURED_CREDENTIAL.sub(r"\1[redacted]", text)


def literal_spans(text, value):
    start = text.find(value)
    while start != -1:
        yield start, start + len(value)
        start = text.find(value, start + 1)


def redact_diagnostic_spans(text, location_spans):
    """Replace the union of sensitive spans measured on the original line."""
    spans = list(location_spans)
    spans.extend(match.span(1) for match in BEARER_VALUE.finditer(text))
    spans.extend(match.span() for match in JWT_VALUE.finditer(text))
    spans.extend(match.span(1) for match in DIAGNOSTIC_CREDENTIAL_VALUE.finditer(text))
    for value in sensitive_environment_values():
        spans.extend(literal_spans(text, value))

    parts = []
    covered_end = 0
    for start, end in sorted(spans):
        if not parts or start > covered_end:
            parts.extend((text[covered_end:start], "[redacted]"))
        covered_end = max(covered_end, end)
    parts.append(text[covered_end:])
    return "".join(parts)


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


class Runner:
    def run(self, args, *, cwd=None, env=None, check=True, diagnostics=False, input_text=None):
        try:
            result = subprocess.run(
                args, cwd=cwd, env=env, text=True, capture_output=True, input=input_text
            )
        except OSError as error:
            raise BuildctlError(f"cannot execute {Path(args[0]).name}") from error
        if check and result.returncode:
            message = f"{Path(args[0]).name} failed (exit {result.returncode})"
            detail = (
                diagnostic_tail(result.stderr)
                if diagnostics
                else "diagnostics suppressed"
            )
            raise BuildctlError(message + "\n" + detail)
        return result

    def run_service(self, args):
        # systemd-run --pipe passes these descriptors to the unit. Anonymous
        # files have no reader to lose on shutdown and leave no paths behind.
        with TemporaryFile("w+") as output, TemporaryFile("w+") as errors:
            try:
                result = subprocess.run(
                    args, stdin=subprocess.DEVNULL, stdout=output, stderr=errors
                )
            except OSError as error:
                raise BuildctlError("cannot execute systemd-run for bridge deployment") from error
            output.seek(0)
            errors.seek(0)
            return subprocess.CompletedProcess(args, result.returncode, output.read(), errors.read())

    def pair(self, binary, *, env, approve_url):
        """Stream only the expected public approve URL, never raw bridge output."""
        try:
            child = subprocess.Popen(
                [str(binary), "pair"],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
        except OSError as error:
            raise BuildctlError("cannot start pairing") from error
        link = None
        pattern = re.compile(re.escape(approve_url) + r"/[A-Za-z0-9_-]+")
        try:
            for line in child.stdout:
                match = pattern.search(line)
                if match:
                    link = match.group()
                    print(link, flush=True)
            if child.wait():
                raise BuildctlError(
                    "pairing failed; approve the link on the selected environment"
                )
        finally:
            child.stdout.close()
            if child.poll() is None:
                child.terminate()
                child.wait()
        return link or "pairing complete (identity already paired)"


def public_data(value):
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, dict):
        return {key: public_data(item) for key, item in value.items()}
    if isinstance(value, list):
        return [public_data(item) for item in value]
    return value


class LogRedactor:
    """Suppress multiline private keys as well as inline credential fields."""

    def __init__(self, *, redact_line=redact, pending_credential=PENDING_CREDENTIAL.fullmatch):
        self.private_block = False
        self.pending_value = False
        self.redact_line = redact_line
        self.pending_credential = pending_credential

    def line(self, text):
        if re.search(r"-----BEGIN .*PRIVATE KEY-----", text):
            self.private_block = True
            return "[redacted private key]"
        if self.private_block:
            if re.search(r"-----END .*PRIVATE KEY-----", text):
                self.private_block = False
            return None
        if self.pending_value:
            self.pending_value = not bool(text.strip())
            return "[redacted]"
        if self.pending_credential(text):
            self.pending_value = True
        return self.redact_line(text.rstrip())


def diagnostic_tail(stderr, lines=40, *, redactor=None):
    if redactor is None:
        redactor = LogRedactor()
    bounded_lines = (
        line if len(line) <= 4096 else "[oversized diagnostic line omitted]"
        for line in stderr.splitlines()
    )
    redacted_lines = map(redactor.line, bounded_lines)
    return "\n".join(deque((line for line in redacted_lines if line is not None), maxlen=lines))
