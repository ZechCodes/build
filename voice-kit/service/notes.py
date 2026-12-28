"""What a conversation writes down: times, tool names and outcomes. Never sound, words, names or arguments."""
import json, os, re, time
from contextlib import suppress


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


class CappedLog(Log):
    """The same, in at most two files: when this one is full, it takes the place of the one before."""

    def __init__(self, path, most=5_000_000):
        super().__init__(path)
        self.path, self.most = path, most

    def __call__(self, event, **facts):
        """What can't be written is left out: a full disk neither ends a conversation nor keeps it from ending."""
        with suppress(OSError):
            if self.file.tell() >= self.most: self.begin_again()
            super().__call__(event, **facts)

    def begin_again(self):
        """The old file goes on until there is a new one."""
        with suppress(FileNotFoundError): os.replace(self.path, f"{self.path}.1")
        old = self.file
        super().__init__(self.path)
        with suppress(OSError): old.close()

    def close(self):
        with suppress(OSError): super().close()


def words_of(note):
    """Where a mode writes words down, if they are kept."""
    return getattr(note, "words", lambda event, **facts: None)
