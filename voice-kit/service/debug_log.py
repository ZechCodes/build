"""Write opted-in, already-filtered diagnostics without blocking the conversation."""
import json
import threading
import time
from collections import deque
from datetime import UTC, datetime

import debug_files
from debug_filter import TOOLS, arguments, outcome, safe_text

QUEUE_LIMIT = 32
MAX_RECORD_BYTES = 32 * 1024
ERROR_INTERVAL = 60


class Writer:
    """A service-owned queue with at most one disk worker."""
    def __init__(self, state, note=lambda _: None):
        self.state, self.note = state, note
        self.ready = threading.Condition()
        self.pending = deque()
        self.worker = None
        self.closed = False

    def session(self, session_id):
        if self.worker is None and not self.closed:
            try:
                worker = threading.Thread(target=self.write, name="voice-debug", daemon=True)
                worker.start()
                self.worker = worker
            except RuntimeError:
                self.note("voice_debug_worker_unavailable")
        return Session(self, session_id)

    def offer(self, session, data):
        if self.worker is None:
            return
        # This lock only guards the bounded queue. The worker releases it
        # before touching storage, so a blocked writer does not stall voice.
        with self.ready:
            if not session.closed and not self.closed and len(self.pending) < QUEUE_LIMIT:
                self.pending.append((session, data))
                self.ready.notify()

    def cancel(self, session):
        with self.ready:
            self.pending = deque(pair for pair in self.pending if pair[0] is not session)

    def close(self):
        self.closed = True
        with self.ready:
            self.pending.clear()
            self.ready.notify()

    def write(self):
        last_error = -ERROR_INTERVAL
        while True:
            with self.ready:
                self.ready.wait_for(lambda: self.pending or self.closed)
                if self.closed:
                    return
                session, data = self.pending.popleft()
            try:
                debug_files.append(self.state, data, session.active)
            except OSError:
                now = time.monotonic()
                if not self.closed and now - last_error >= ERROR_INTERVAL:
                    try:
                        self.note("voice_debug_storage_unavailable")
                    except RuntimeError:
                        pass  # The service's event loop may already have exited.
                    last_error = now
            del session, data


class Session:
    def __init__(self, writer, session_id):
        self.writer, self.id = writer, session_id
        self.closed = False

    def active(self):
        return not (self.closed or self.writer.closed)

    def close(self):
        self.closed = True
        self.writer.cancel(self)

    def record(self, event, **fields):
        at = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        row = {"v": 1, "at": at, "session_id": self.id, "event": event, **fields}
        data = (json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        if len(data) <= MAX_RECORD_BYTES:
            self.writer.offer(self, data)

    def heard(self, text):
        if safe := safe_text(text):
            self.record("heard", **text_fields(safe))

    def proposed(self, turn, name, fields, call_id):
        name = tool_name(name)
        row = {"turn": turn, "name": name}
        if call_id is not None:
            row["call_id"] = call_id
        if kept := arguments(name, fields):
            row["arguments"] = kept
        self.record("tool_call", **row)

    def settled(self, call, call_id, output):
        elapsed = max(0, int((time.monotonic() - call.started) * 1000))
        row = {"turn": call.turn, "name": tool_name(call.name),
               "outcome": outcome(output) if output is not None else "unknown", "duration_ms": elapsed}
        if call_id is not None:
            row["call_id"] = call_id
        self.record("tool_result", **row)

    def speech(self, turn, entitled, *, played=None):
        sayings = [saying for reply in turn.replies for saying in reply.sayings]
        if played is None:
            if not sayings:
                return
            event = "speech_sent" if turn.samples else "speech_discarded"
            row = {"turn": turn.number, "sent_samples": turn.samples}
            text = speech_text(sayings, turn, turn.samples, complete_only=True)
        else:
            event = "speech_cut"
            row = {"turn": turn.number, "played_samples": played}
            text = speech_text(sayings, turn, played, complete_only=False)
        # Scan complete generated sentences before taking a prefix. A cut may
        # otherwise turn a credential into a seemingly harmless fragment.
        if entitled and text and safe_text(" ".join(saying.text for saying in sayings)):
            row.update(text_fields(safe_text(text)))
            if played is not None:
                row["alignment"] = "estimated"
        self.record(event, **row)


def tool_name(name):
    return name if name in TOOLS else "unrecognized"


def text_fields(safe):
    if safe is None:
        return {}
    text, truncated = safe
    return {"text": text, **({"truncated": True} if truncated else {})}


def speech_text(sayings, turn, samples, *, complete_only):
    pieces = []
    for saying in sayings:
        if saying.turn is not turn or saying.at >= samples:
            continue
        if saying.whole and saying.at + saying.sound.samples <= samples:
            pieces.append(saying.text)
        elif not complete_only:
            pieces.append(saying.heard(turn, samples))
    return " ".join(piece.strip() for piece in pieces if piece.strip())
