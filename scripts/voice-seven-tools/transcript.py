"""Keeps the text of each conversation in `transcripts.jsonl`: what was heard, done and said. Sound is never kept.

A thread of its own writes, so a slow or full disk never holds up a conversation; a line that can't be written is left out.
"""
import json, logging, os, queue, threading, time

FULL = 20_000_000   # Bytes after which a new file is begun.
FILES = 3           # So many are kept, the newest included.
LONGEST = 4000      # Characters of one text.
WAITING = 5000      # Lines that may wait to be written.


def cut(value):
    if not isinstance(value, str) or len(value) <= LONGEST: return value
    return f"{value[:LONGEST]}… (cut; {len(value)} characters in all)"


def files(folder):
    """Newest first."""
    return [folder / "transcripts.jsonl", *(folder / f"transcripts.{n}.jsonl" for n in range(1, FILES))]


class Transcript:
    """`transcripts` in the state folder turns it off when it says "off"."""

    def __init__(self, folder):
        self.setting, self.files = folder / "transcripts", files(folder)
        self.lines, self.writer, self.failed = queue.Queue(WAITING), None, False

    def on(self):
        try: return self.setting.read_text().strip().lower() != "off"
        except FileNotFoundError: return True
        except (OSError, ValueError): return False

    def write(self, entry):
        try:
            self.lines.put_nowait(json.dumps({key: cut(value) for key, value in entry.items()}, ensure_ascii=False, default=str))
            if not self.writer:
                self.writer = threading.Thread(target=self.run, name="transcript", daemon=True)
                self.writer.start()
        except Exception as e: self.trouble(e)

    def run(self):
        while (line := self.lines.get()) is not None:
            try:
                self.add(line)
                self.failed = False
            except Exception as e: self.trouble(e)

    def add(self, line):
        """The file is opened each time, so it may be deleted at any moment."""
        if self.files[0].exists() and self.files[0].stat().st_size >= FULL: self.begin_another()
        with os.fdopen(os.open(self.files[0], os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600), "ab") as file:
            os.fchmod(file.fileno(), 0o600)
            file.write(line.encode("utf-8", "backslashreplace") + b"\n")

    def begin_another(self):
        for newer, older in reversed(list(zip(self.files, self.files[1:]))):
            if newer.exists(): os.replace(newer, older)

    def trouble(self, e):
        """Says so once, without any words of the conversation."""
        if not self.failed: logging.warning("the transcript could not be written: %s", type(e).__name__)
        self.failed = True

    def close(self):
        if not self.writer: return
        try: self.lines.put(None, timeout=1)
        except queue.Full: return
        self.writer.join(2)


class Notes:
    """What one conversation writes down. Called, it notes something in the log, without words; the transcript gets that too, so it can be read by itself."""

    def __init__(self, log, transcript, number):
        self.log, self.number = log, number
        self.transcript = transcript if transcript.on() else None

    def __call__(self, event, **facts):
        self.log(event, conversation=self.number, **facts)
        self.words(event, **facts)

    def words(self, event, **facts):
        """Only for the transcript."""
        if self.transcript: self.transcript.write({"at": round(time.time(), 3), "conversation": self.number, "event": event, **facts})


def words_of(note):
    """Where a mode writes words down, if they are kept."""
    return getattr(note, "words", lambda event, **facts: None)
