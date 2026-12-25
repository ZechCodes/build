#!/usr/bin/python3
"""Stands in for the `claude` command, so an agent exists but never does anything.

It keeps what Build started it with in `$VOICE_EVALUATION_AGENTS`, so the suite
can speak for the agent. A workspace's agent then only turns its spinner, which
is how Build tells that it is working. A project agent, which Build starts with
JSON streams, ends each turn at once, so it stays idle.
"""

from itertools import cycle
import json
import os
from pathlib import Path
import select
import sys
from uuid import uuid4

BRACKETED_PASTE = "\033[?2004h"
# Build calls an agent idle after 30 seconds without a change on its screen.
SPINNER_SECONDS = 5
SESSION = str(uuid4())
STARTED = {"type": "system", "subtype": "init", "session_id": SESSION, "model": "claude-opus-5-6",
           "capabilities": ["msg_lifecycle_v1", "interrupt_receipt_v1", "interrupt_cancel_queued_v1"]}
FINISHED = {"type": "result", "subtype": "success", "is_error": False, "result": "", "session_id": SESSION}


def record():
    path = Path(os.environ["VOICE_EVALUATION_AGENTS"]) / f"{uuid4()}.json"
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        json.dump({"argv": sys.argv[1:], "env": dict(os.environ), "cwd": os.getcwd(), "pid": os.getpid()}, stream)


def work_in_a_terminal():
    sys.stdout.write(BRACKETED_PASTE + "ready\r\n")
    for frame in cycle("-\\|/"):
        sys.stdout.write(f"\r{frame} Working")
        sys.stdout.flush()
        typed, _, _ = select.select([0], [], [], SPINNER_SECONDS)
        if typed and not os.read(0, 65536):
            return


def end_every_turn():
    for line in sys.stdin:
        for answer in answers(json.loads(line)):
            print(json.dumps(answer), flush=True)


def answers(message):
    if message["type"] == "control_request":
        return [{"type": "control_response",
                 "response": {"subtype": "success", "request_id": message["request_id"], "response": {}}}]
    return [STARTED, FINISHED] if message["type"] == "user" else []


def main():
    if "--version" in sys.argv:
        print("2.1.400 (Claude Code)")
        return
    record()
    (end_every_turn if "stream-json" in sys.argv else work_in_a_terminal)()


if __name__ == "__main__":
    main()
