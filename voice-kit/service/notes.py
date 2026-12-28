"""What a conversation writes down: times, tool names and outcomes. Never sound, words, names or arguments."""
import json, os, re, time


class Log:
    """One JSON line per event. Only numbers, yes/no and short plain words are let through."""

    PLAIN = re.compile(r"[A-Za-z0-9_.:-]{0,64}")

    def __init__(self, path):
        self.file = os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", buffering=1)

    def __call__(self, event, **facts):
        kept = {"at": round(time.time(), 3), "event": event}
        for key, value in facts.items():
            if isinstance(value, float): value = round(value, 3)
            if value is None or isinstance(value, (bool, int, float)) or isinstance(value, str) and self.PLAIN.fullmatch(value):
                kept[key] = value
            else: kept[key] = "(left out)"
        self.file.write(json.dumps(kept) + "\n")

    def close(self): self.file.close()


def words_of(note):
    """Where a mode writes words down, if they are kept."""
    return getattr(note, "words", lambda event, **facts: None)
