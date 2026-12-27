"""The user's devices, as Dory was told them in the last conversation, so that it has read them before the next one begins after a restart.

`devices.txt` in the state folder is only for its owner. Nothing depends on it: without it, the first answer comes later.
"""
import os, stat

LONGEST = 40_000   # Bytes. More wouldn't fit with a conversation.
NEW = ".new"


class Remembered:
    def __init__(self, folder, note):
        self.file, self.note = folder / "devices.txt" if folder else None, note
        self.text = self.read()

    def read(self):
        if not self.file: return ""
        try:
            with open(os.open(self.file, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC), "rb") as file:
                found = file.read(LONGEST + 1) if stat.S_ISREG(os.fstat(file.fileno()).st_mode) else b""
            return found.decode() if len(found) <= LONGEST else ""
        except (OSError, ValueError): return ""

    def keep(self, text):
        if text == self.text: return
        self.text = text if len(text.encode()) <= LONGEST else ""
        try:
            if self.file and self.text: self.write(self.text)
        except OSError as e: self.note("devices_not_kept", kind=type(e).__name__)

    def write(self, text):
        new = self.file.with_name(self.file.name + NEW)
        new.unlink(missing_ok=True)
        try:
            with open(os.open(new, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600), "wb") as file: file.write(text.encode())
            os.replace(new, self.file)
        finally: new.unlink(missing_ok=True)
