"""Speaks for a placeholder agent, through the same tools a real one would use."""

import json
import subprocess
import time

START_SECONDS = 20


def comment(folder, agent, task, body):
    """Asks the user a question on a task, as `agent`."""
    launch = started(folder, agent)
    tool = next(each for each in request(launch, "tools/list", {})["tools"] if each["name"] == "comment_task")
    # Before Build had alerts, asking was a flag.
    ask = {"alert": {"kind": "ask"}} if "alert" in tool["inputSchema"]["properties"] else {"mention_user": True}
    call(launch, "comment_task", {"task_id": task, "body": body, **ask})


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
    result = request(launch, "tools/call", {"name": tool, "arguments": arguments})
    if result.get("isError"):
        raise RuntimeError(f"{tool}: {json.dumps(result)[:400]}")
    return result


def request(launch, method, params):
    config = launch["argv"][launch["argv"].index("--mcp-config") + 1]
    with open(f"{launch['cwd']}/{config}" if not config.startswith("/") else config) as stream:
        server = json.load(stream)["mcpServers"]["build"]
    requests = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "voice-evaluation", "version": "1"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": method, "params": params}]
    with subprocess.Popen([server["command"], *server["args"]], cwd=launch["cwd"],
                          env={**launch["env"], **server.get("env", {})}, text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            for each in requests:
                process.stdin.write(json.dumps(each) + "\n")
                process.stdin.flush()
                if "id" in each:
                    answer = json.loads(process.stdout.readline())
        finally:
            process.stdin.close()
            process.terminate()
    if answer.get("error"):
        raise RuntimeError(f"{method}: {json.dumps(answer)[:400]}")
    return answer["result"]
