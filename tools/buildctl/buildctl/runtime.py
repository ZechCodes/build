"""Process execution and the public-output boundary."""

import hashlib
from collections import deque
from heapq import merge
from itertools import accumulate
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryFile


class BuildctlError(Exception):
    """An operational error whose message is safe to show."""


SENSITIVE_NAME = re.compile(r"TOKEN|SECRET|PASSWORD|PRIVATE_KEY|IDENTITY")
CREDENTIAL_NAME_PART = r"token|secret|password|private[_-]?key|authorization|identity"
CREDENTIAL_NAME = rf"[\w-]*(?:{CREDENTIAL_NAME_PART})[\w-]*"
CREDENTIAL_FIELD = rf'''["']?{CREDENTIAL_NAME}["']?\s*[:=]\s*'''
BEARER_PATTERN = r"Bearer\s+\S+"
BEARER_VALUE = re.compile(BEARER_PATTERN, re.IGNORECASE)
JWT_VALUE = re.compile(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b")
STRUCTURED_CREDENTIAL = re.compile(rf'''(?ix)({CREDENTIAL_FIELD})("[^"\n]*"|'[^'\n]*'|[^\s,;}}]+)''')
PENDING_CREDENTIAL = re.compile(rf"(?i)\s*{CREDENTIAL_NAME}\s*[:=]\s*")
DIAGNOSTIC_LINES = 40
DIAGNOSTIC_LINE_LIMIT = 4096
OVERSIZED_DIAGNOSTIC_LINE = "[oversized diagnostic line omitted]"
RUNTIME_LAUNCHER_WARNING = "runtime launcher destination is occupied; skipping"

# Keep splitlines() separators when masking a span that covers multiple lines.
LINE_BREAKS = r"\r\n\v\f\x1c-\x1e\x85\u2028\u2029"
DIAGNOSTIC_LINE_BREAK = re.compile(rf"[{LINE_BREAKS}]")
DIAGNOSTIC_LINE_CONTENT = re.compile(rf"[^{LINE_BREAKS}]+")
PRIVATE_KEY_LINE = re.compile(r"[^\r\n]+")
# The first segment can contain multiple word boundaries. Scan each run once.
JWT_SEGMENT = r"[A-Za-z0-9_-]"
DIAGNOSTIC_JWT_SEGMENT = re.compile(rf"(?<!{JWT_SEGMENT}){JWT_SEGMENT}++(?=\.)")
DIAGNOSTIC_JWT_PREFIX = re.compile(rf"\beyJ(?={JWT_SEGMENT})")
DIAGNOSTIC_JWT_REST = re.compile(rf"\.{JWT_SEGMENT}++\.{JWT_SEGMENT}+\b")

# Match field headers without consuming their values so fields can overlap.
DIAGNOSTIC_FIELD = re.compile(r'''(?<![\w-])["']?([\w-]++)["']?\s*+[:=]''')
DIAGNOSTIC_FIELD_NAME = re.compile(CREDENTIAL_NAME_PART, re.IGNORECASE)
DIAGNOSTIC_VALUE_START = re.compile(r"\S")
DIAGNOSTIC_QUOTES = {quote: re.compile(rf"\\[\s\S]|{quote}") for quote in ('"', "'")}
DIAGNOSTIC_BEARER_VALUE = re.compile(rf"(?i)(?=({BEARER_PATTERN}))")


# Match each maximal candidate run once, even if it contains word boundaries.
URL_SCHEME_CHAR = r"[a-z0-9+.-]"
LOCATION_URL_SCHEME = re.compile(rf"(?i)(?<!{URL_SCHEME_CHAR})({URL_SCHEME_CHAR}++)://")
LOCATION_URL_START = re.compile(r"(?i)\b[a-z]")
LOCATION_URL_BODY = re.compile(r'''[^\s<>"]++''')
LOCATION_QUOTED_PATH_START = re.compile(r'''["'‘“](?=(?:~?/|\.\.?/))''')
LOCATION_PATH_QUOTES = {
    '"': re.compile(r'\\[\s\S]|(")'),
    "'": re.compile("(')"),
    "‘": re.compile("(’)"),
    "“": re.compile("(”)"),
}
LOCATION_UNQUOTED_PATH_PREFIX = re.compile(
    r"(?<![\w/])(?:~?/|\.\.?/)|(?<![\w.-])([\w.-]++)(?=/)"
)
LOCATION_HIDDEN_PATH_START = re.compile(r"(?<![\w/])\.")
CARGO_BUILD_PATH = re.compile(r"/\.buildctl-build-[^/\s]+/(?:source|target)(?=/)")
PATH_START_BOUNDARY = r"""(?<![^\s"'‘’“”\x60\[\](){}<>:=])"""
ANSI_COLOR = r"\x1b\[[0-9;:]*m"
# A joined compiler flag must also start at a token boundary.
HEAVY_ROOT_PATH_START = (
    rf"(?:{PATH_START_BOUNDARY}|(?:{PATH_START_BOUNDARY}|{ANSI_COLOR})-[A-Za-z]|{ANSI_COLOR})"
)
HEAVY_BUILD_DIAGNOSTIC_LINE = re.compile(
    r"(?m)^(?:heavy-build|[^:\n]*heavy-build\.sh|"
    r"cp|df|dirname|findmnt|flock|mkdir|nice|realpath|sed|sh):[^\n]*"
)


def diagnostic_root_pattern(roots, *, path_start_only=False):
    """Match configured paths, optionally at a path boundary."""
    home = Path.home()
    paths = {str(root) for root in roots if str(root).strip("/")}
    for root in map(Path, tuple(paths)):
        if root.is_relative_to(home):
            paths.add(f"~/{root.relative_to(home)}")
    if not paths:
        return re.compile(r"(?!)")
    alternatives = "|".join(map(re.escape, sorted(paths, key=len, reverse=True)))
    prefix = HEAVY_ROOT_PATH_START if path_start_only else ""
    return re.compile(rf"{prefix}(?P<path>{alternatives})(?![\w.-])")


def diagnostic_path_span(text, start, end, root):
    # Keep the source or generated file suffix in a Cargo compiler location.
    build_path = CARGO_BUILD_PATH.match(text, root.end(), end) if root else None
    return (root.start("path"), build_path.end()) if build_path else (start, end)


def diagnostic_url_spans(text):
    """Mask the authority, path, query and fragment of each complete URL."""
    end = 0
    for scheme in LOCATION_URL_SCHEME.finditer(text):
        if scheme.start() < end:
            continue
        start = LOCATION_URL_START.search(text, scheme.start(), scheme.end(1))
        if start is None:
            continue
        body = LOCATION_URL_BODY.match(text, scheme.end())
        if body is not None:
            end = body.end()
            yield start.start(), end


def diagnostic_path_quote_boundaries(text, quote):
    # Double-quoted paths support escapes, except an escaped newline.
    for match in LOCATION_PATH_QUOTES[quote].finditer(text):
        if match[1] or match[0] == "\\\n":
            yield match.start(), bool(match[1])


def diagnostic_quoted_path_spans(text, root_patterns=()):
    quotes = {quote: diagnostic_path_quote_boundaries(text, quote) for quote in LOCATION_PATH_QUOTES}
    boundaries = dict.fromkeys(quotes, (-1, False))
    for opener in LOCATION_QUOTED_PATH_START.finditer(text):
        quote, start = opener[0], opener.start()
        root = next(
            (match for pattern in root_patterns if (match := pattern.match(text, start + 1))),
            None,
        )
        if root_patterns and root is None:
            continue
        while boundaries[quote][0] <= start:
            boundaries[quote] = next(quotes[quote], (len(text), False))
        close, valid = boundaries[quote]
        if valid:
            yield diagnostic_path_span(text, start, close + 1, root)


def diagnostic_unquoted_path_spans(text):
    """A path containing spaces has no reliable end before its line break."""
    line_end = 0
    for prefix in LOCATION_UNQUOTED_PATH_PREFIX.finditer(text):
        start, end = prefix.span()
        if prefix.start(1) != -1:
            hidden_path = LOCATION_HIDDEN_PATH_START.search(text, start, end)
            if hidden_path is None:
                continue
            start, end = hidden_path.start(), end + 1  # Include the slash.
        if line_end <= start:
            newline = text.find("\n", start)
            line_end = len(text) if newline == -1 else newline
        if end < line_end:
            yield start, line_end


def diagnostic_root_path_spans(text, pattern, *, cargo):
    line_end = 0
    for root in pattern.finditer(text):
        start = root.start("path")
        if line_end <= start:
            newline = text.find("\n", root.end())
            line_end = len(text) if newline == -1 else newline
        yield diagnostic_path_span(text, start, line_end, root if cargo else None)


def heavy_build_path_spans(text):
    """Apply broad path masking to the gate and its staging commands."""
    lines = HEAVY_BUILD_DIAGNOSTIC_LINE.finditer(text)
    line = next(lines, None)
    if line is None:
        return
    for start, stop in merge(
        diagnostic_quoted_path_spans(text), diagnostic_unquoted_path_spans(text),
    ):
        while line is not None and start >= line.end():
            line = next(lines, None)
        if line is None:
            return
        if start >= line.start():
            yield start, stop


def diagnostic_location_spans(text, *, state_roots=(), heavy_roots=(), cargo=False):
    # Prefer the earliest location. For example, a slash inside a quoted path
    # starts no separate unquoted path that would consume the diagnostic suffix.
    end = 0
    root_patterns = [diagnostic_root_pattern(state_roots)]
    if heavy_roots:
        root_patterns.append(diagnostic_root_pattern(heavy_roots, path_start_only=True))
    for start, stop in merge(
        diagnostic_url_spans(text),
        diagnostic_quoted_path_spans(text, root_patterns if cargo else ()),
        heavy_build_path_spans(text) if cargo else diagnostic_unquoted_path_spans(text),
        *(diagnostic_root_path_spans(text, pattern, cargo=cargo) for pattern in root_patterns),
    ):
        if start >= end:
            end = stop
            yield start, stop


def sensitive_environment_values():
    for name, value in os.environ.items():
        # Only the bridge's recognized launch channel names are public metadata.
        if name == "BRIDGE_SECRET_CHANNEL" and value in {"dev", "prod"}:
            continue
        if value and SENSITIVE_NAME.search(name):
            yield value


def redact(text: str) -> str:
    """Do not echo inherited credentials, bearer tokens or structured secrets."""
    literal_matches = (
        literal_spans(text, value, join_adjacent=False)
        for value in dict.fromkeys(sensitive_environment_values())
    )
    text = redact_spans(text, merge(*literal_matches))
    text = BEARER_VALUE.sub("Bearer [redacted]", text)
    text = JWT_VALUE.sub("[redacted]", text)
    return STRUCTURED_CREDENTIAL.sub(r"\1[redacted]", text)


def next_literal_prefix(value, prefixes, matched, char):
    while matched and char != value[matched]:
        matched = prefixes[matched - 1]
    return matched + (char == value[matched])


def literal_spans(text, value, *, join_adjacent=True):
    """Find the union of exact matches, including overlapping occurrences."""
    start = text.find(value)
    if start < 0:
        return
    # Keep the longest reusable prefix at a mismatch instead of starting over.
    prefixes = [0] * len(value)
    for index in range(1, len(value)):
        prefixes[index] = next_literal_prefix(value, prefixes, prefixes[index - 1], value[index])
    end = start + len(value)
    matched = prefixes[-1]
    for index in range(end, len(text)):
        matched = next_literal_prefix(value, prefixes, matched, text[index])
        if matched == len(value):
            next_start = index + 1 - len(value)
            if next_start > end or (next_start == end and not join_adjacent):
                yield start, end
                start = next_start
            end = index + 1
            matched = prefixes[-1]
    yield start, end


def merged_spans(spans, *, join_adjacent):
    """Merge sorted spans, optionally keeping adjacent spans separate."""
    covered_start = covered_end = 0
    for start, end in spans:
        if start >= end:
            continue
        if start > covered_end or (start == covered_end and not join_adjacent):
            if covered_start < covered_end:
                yield covered_start, covered_end
            covered_start = start
        covered_end = max(covered_end, end)
    if covered_start < covered_end:
        yield covered_start, covered_end


def redact_spans(text, spans, *, preserve_lines=False):
    """Mask sorted spans, preserving separators and joining adjacent diagnostic masks."""
    parts = []
    previous_end = 0
    for start, end in merged_spans(spans, join_adjacent=preserve_lines):
        parts.append(text[previous_end:start])
        parts.append(
            DIAGNOSTIC_LINE_CONTENT.sub("[redacted]", text[start:end])
            if preserve_lines else "[redacted]"
        )
        previous_end = end
    parts.append(text[previous_end:])
    return "".join(parts)


def diagnostic_jwt_spans(text):
    for segment in DIAGNOSTIC_JWT_SEGMENT.finditer(text):
        prefix = DIAGNOSTIC_JWT_PREFIX.search(text, segment.start(), segment.end())
        if prefix is not None:
            rest = DIAGNOSTIC_JWT_REST.match(text, segment.end())
            if rest is not None:
                yield prefix.start(), rest.end()


def diagnostic_private_key_spans(text):
    start = None
    suffix = "PRIVATE KEY-----"
    for line in PRIVATE_KEY_LINE.finditer(text):
        label = "-----BEGIN " if start is None else "-----END "
        end = text.rfind(suffix, line.start(), line.end())
        if end < 0:
            continue
        marker = text.find(label, line.start(), end)
        if marker >= 0:
            if start is None:
                start = marker
            else:
                yield start, end + len(suffix)
                start = None
    if start is not None:
        yield start, len(text)


def unescaped_quote_positions(text, quote):
    for match in DIAGNOSTIC_QUOTES[quote].finditer(text):
        if match[0] == quote:
            yield match.start()


def diagnostic_field_spans(text, recoverable_reason):
    """Mask unquoted values to the end of their value line.

    A quoted value can span lines. If no unescaped closing quote exists, mask
    through EOF except for known, fixed failure text on the terminal line if
    that text follows the opener. Other detectors still cover that text.
    """
    quote_positions = {quote: unescaped_quote_positions(text, quote) for quote in DIAGNOSTIC_QUOTES}
    next_quotes = dict.fromkeys(quote_positions, -1)
    reason_start, reason_end = recoverable_reason
    line_end = 0
    for field in DIAGNOSTIC_FIELD.finditer(text):
        if not DIAGNOSTIC_FIELD_NAME.search(field[1]):
            continue
        value = DIAGNOSTIC_VALUE_START.search(text, field.end())
        if value is None:
            break
        start, quote = value.start(), value[0]
        if quote in next_quotes:
            while next_quotes[quote] <= start:
                next_quotes[quote] = next(quote_positions[quote], len(text))
            closing = next_quotes[quote]
            if closing < len(text):
                yield start, closing + 1
            elif start < reason_start:
                yield start, reason_start
                yield reason_end, len(text)
            else:
                yield start, len(text)
            continue
        if line_end <= start:
            line_break = DIAGNOSTIC_LINE_BREAK.search(text, start)
            line_end = line_break.start() if line_break else len(text)
            yield start, line_end


def redact_diagnostic_spans(text, location_spans, inherited_spans, *, recoverable_reason=None):
    """Replace the union of sensitive spans without changing line boundaries."""
    spans = list(location_spans)
    spans.extend(inherited_spans)
    spans.extend(match.span(1) for match in DIAGNOSTIC_BEARER_VALUE.finditer(text))
    spans.extend(diagnostic_jwt_spans(text))
    spans.extend(diagnostic_private_key_spans(text))
    spans.extend(diagnostic_field_spans(text, recoverable_reason or (len(text), len(text))))
    return redact_spans(text, sorted(spans), preserve_lines=True)


def normalize_diagnostic_newlines(data: bytes) -> bytes:
    return data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def decoded_spans(text, byte_spans):
    """Map sorted byte spans to character ranges, covering any split character."""
    widths = (len(char.encode("utf-8", "surrogateescape")) for char in text)
    character_ends = enumerate(accumulate(widths), start=1)
    index = offset = 0
    for start, end in byte_spans:
        while offset <= start:
            index, offset = next(character_ends)
        first = index - 1
        while offset < end:
            index, offset = next(character_ends)
        yield first, index


def decode_diagnostic_stderr(stderr: bytes):
    """Match inherited credentials before UTF-8 decoding can join adjacent bytes."""
    # Keep universal-newline matching for multiline credentials from text capture.
    stderr = normalize_diagnostic_newlines(stderr)
    credentials = {
        normalize_diagnostic_newlines(os.fsencode(value))
        for value in sensitive_environment_values()
    }
    matches = merge(*(literal_spans(stderr, value) for value in credentials))
    byte_spans = list(merged_spans(matches, join_adjacent=True))
    text = stderr.decode("utf-8", errors="surrogateescape")
    spans = byte_spans if len(text) == len(stderr) else decoded_spans(text, byte_spans)
    return text, spans


def replace_undecodable(text):
    return re.sub(r"[\udc80-\udcff]", "\ufffd", text)


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


class Runner:
    def capture(self, args, *, cwd=None, env=None, input_data=None, text=True):
        try:
            return subprocess.run(
                args, cwd=cwd, env=env, text=text, capture_output=True, input=input_data
            )
        except OSError as error:
            raise BuildctlError(f"cannot execute {Path(args[0]).name}") from error

    def run(
        self, args, *, cwd=None, env=None, check=True, diagnostics=False, diagnostic_roots=(),
        diagnostic_heavy_roots=(), input_text=None,
    ):
        input_data = input_text.encode() if diagnostics and input_text is not None else input_text
        result = self.capture(args, cwd=cwd, env=env, input_data=input_data, text=not diagnostics)
        if check and result.returncode:
            message = f"{Path(args[0]).name} failed (exit {result.returncode})"
            detail = (
                diagnostic_tail(
                    result.stderr, state_roots=diagnostic_roots,
                    heavy_roots=diagnostic_heavy_roots, cargo=True,
                )
                if diagnostics
                else "diagnostics suppressed"
            )
            raise BuildctlError(message + "\n" + detail)
        if diagnostics:
            result.stdout = result.stdout.decode("utf-8", errors="replace")
            result.stderr = result.stderr.decode("utf-8", errors="replace")
        return result

    def run_service(self, args):
        # systemd-run --pipe passes these descriptors to the unit. Anonymous
        # files have no reader to lose on shutdown and leave no paths behind.
        with TemporaryFile() as output, TemporaryFile() as errors:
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

    def __init__(self):
        self.private_block = False
        self.pending_value = False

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
        if PENDING_CREDENTIAL.fullmatch(text):
            self.pending_value = True
        return redact(text.rstrip())


def diagnostic_tail(stderr: bytes, *, state_roots=(), heavy_roots=(), cargo=False):
    text, inherited_spans = decode_diagnostic_stderr(stderr)
    locations = diagnostic_location_spans(
        text, state_roots=state_roots, heavy_roots=heavy_roots, cargo=cargo,
    )
    redacted = redact_diagnostic_spans(
        text, locations, inherited_spans,
    )
    return replace_undecodable(display_redacted_tail(text, redacted))


def display_redacted_tail(original, redacted):
    """Bound display only after detection on the complete capture."""
    original_tail = deque(original.splitlines(), maxlen=DIAGNOSTIC_LINES)
    redacted_tail = deque(redacted.splitlines(), maxlen=DIAGNOSTIC_LINES)
    return "\n".join(
        line.rstrip() if max(len(raw), len(line)) <= DIAGNOSTIC_LINE_LIMIT else OVERSIZED_DIAGNOSTIC_LINE
        for raw, line in zip(original_tail, redacted_tail, strict=True)
    )
