"""Hold a native Pi MCP handshake until the scoped Build call has answered."""

import json
import select
import sys
import time
from pathlib import Path


root = Path(sys.argv[1])
release = root / "release-unrelated"
stdin_closed = select.poll()
stdin_closed.register(sys.stdin, select.POLLHUP | select.POLLERR)


def wait_for_build():
    (root / "unrelated-initialize").touch()
    deadline = time.monotonic() + 20
    while not release.exists():
        if time.monotonic() >= deadline or stdin_closed.poll(25):
            sys.exit(1)


for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    if method == "initialize":
        wait_for_build()
        result = {
            "protocolVersion": request["params"]["protocolVersion"],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "fixture", "version": "1.0.0"},
        }
    elif method == "tools/list":
        result = {"tools": []}
    else:
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
    if method == "tools/list":
        (root / "unrelated-listed").touch()
