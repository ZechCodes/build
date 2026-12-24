"""Speaks for a placeholder agent, through the same tools a real one would use."""

import json
import subprocess
import time

START_SECONDS = 20


def comment(folder, agent, task, body):
    """Asks the user a question on a task, as `agent`."""
    call(started(folder, agent), "comment_task", {"task_id": task, "body": body, "mention_user": True})


def started(folder, agent):
    """What Build started this agent with, once it has."""
    deadline = time.monotonic() + START_SECONDS
    while time.monotonic() < deadline:
        for path in folder.glob("*.json"):
            launch = json.loads(path.read_text() or "null")
            if launch and any(agent in argument for argument in launch["argv"]):
                return launch
        time.sleep(0.1)
    raise TimeoutError(f"Build did not start {agent}")


def call(launch, tool, arguments):
    config = launch["argv"][launch["argv"].index("--mcp-config") + 1]
    with open(f"{launch['cwd']}/{config}" if not config.startswith("/") else config) as stream:
        server = json.load(stream)["mcpServers"]["build"]
    requests = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "voice-evaluation", "version": "1"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}]
    with subprocess.Popen([server["command"], *server["args"]], cwd=launch["cwd"],
                          env={**launch["env"], **server.get("env", {})}, text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            for request in requests:
                process.stdin.write(json.dumps(request) + "\n")
                process.stdin.flush()
                if "id" in request:
                    answer = json.loads(process.stdout.readline())
        finally:
            process.stdin.close()
            process.terminate()
    if answer.get("error") or answer["result"].get("isError"):
        raise RuntimeError(f"{tool}: {json.dumps(answer)[:400]}")
    return answer["result"]
