"""Field allowlists and credential controls for the local voice log."""
import json
import re

FIELD_BYTES = 4000
SOURCE_BYTES = 32_768
TOOLS = frozenset((
    "get_context", "list_devices", "list_environments", "list_projects", "list_workspaces",
    "list_agents", "find_tasks", "status", "read_task", "recent_messages", "read_review",
    "list_requests", "navigate", "open_request", "send_instruction", "answer_request",
    "create_task", "change_task_status", "submit_verdict",
))
DICTATED = {
    "create_task": ("title", "body"),
    "send_instruction": ("text",),
    "submit_verdict": ("summary",),
}
OUTCOMES = frozenset((
    "filed", "delivered", "answered", "opened", "looked_up", "verdict_sent", "changed",
    "already_done", "declined", "denied", "failed", "interrupted", "invalid_arguments",
    "stale", "cancelled", "expired", "part_not_heard", "user_must_ask", "unavailable",
    "unknown", "no_such_function",
))

# Keep these controls aligned with Build's debug_log/filter and credential_redaction.
UNSAFE = re.compile(
    r'[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]'
    r'|secret|credential|private[ _-]key|\{\s*"|```|://[^/\s]*@'
    r'|</?(?:think|analysis|reasoning)\b|\[(?:result of |not sure about:)'
    r'|sk-|ghp_|github_pat_|glpat-|xox[bp]-|akia|\beyj[^.\s]*\.[^.\s]+\.[^\s]+',
    re.IGNORECASE,
)
FRAGMENTS = re.compile(r"""[^\s'":=,;{}\[\]()&?]+""")
LABELS = frozenset((
    "authorization", "proxy_authorization", "bearer", "password", "passphrase",
    "passwd", "secret", "token", "key", "api_key", "apikey", "access_token",
    "refresh_token", "client_secret", "cookie", "set_cookie",
))
VALUE_START = re.compile(r"""['"]?[\s:=]*""")
OPAQUE = re.compile(r"(?=[!-~]*[0-9])(?=[!-~]*[a-zA-Z])[!-~]{32,}")


def credential(text):
    for fragment in FRAGMENTS.finditer(text):
        label = fragment.group().lower().replace("-", "_")
        if label not in LABELS and not label.endswith(("token", "_key", "_cookie")):
            continue
        tail = text[fragment.end():]
        if label in ("cookie", "set_cookie") and not tail.lstrip().startswith((":", "=")):
            continue
        value = tail[VALUE_START.match(tail).end():]
        if value and (FRAGMENTS.match(value) or value.startswith(("'", '"'))):
            return True
    return False


def safe_text(text):
    """Return a safe field with a UTF-8 byte bound, or drop it in full."""
    if not isinstance(text, str) or len(text) > SOURCE_BYTES or not text.strip():
        return None
    try:
        data = text.encode()
    except UnicodeError:
        return None
    if len(data) > SOURCE_BYTES or UNSAFE.search(text) or credential(text) or OPAQUE.search(text):
        return None
    return data[:FIELD_BYTES].decode(errors="ignore"), len(data) > FIELD_BYTES


def arguments(name, proposed):
    if not isinstance(proposed, dict):
        return {}
    kept, truncated = {}, []
    for key in DICTATED.get(name, ()):
        safe = safe_text(proposed.get(key))
        if safe is not None:
            kept[key], shortened = safe
            if shortened:
                truncated.append(key)
    if truncated:
        kept["truncated"] = truncated
    return kept


def outcome(output):
    result = json.loads(output)
    if isinstance(result, dict):
        for key in ("error", "code", "status"):
            candidate = result.get(key)
            if isinstance(candidate, str):
                if candidate in OUTCOMES:
                    return candidate
                break
        if "error" in result:
            return "refused"
    return "returned"
