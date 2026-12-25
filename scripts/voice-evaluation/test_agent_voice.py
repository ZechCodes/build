"""python -m unittest test_agent_voice"""

import json
from pathlib import Path
import sys
import tempfile
import unittest

import agent_voice

SERVER = """
import json, sys
takes, log = sys.argv[1], sys.argv[2]
for line in sys.stdin:
    request = json.loads(line)
    if request["method"] == "tools/list":
        result = {"tools": [{"name": "comment_task", "inputSchema": {"properties": {"task_id": {}, "body": {}, takes: {}}}}]}
    elif request["method"] == "tools/call":
        given = request["params"]["arguments"]
        refused = set(given) - {"task_id", "body", takes}
        result = {"isError": bool(refused), "content": [{"type": "text", "text": f"{refused} is not a caller field"}]}
        if not refused:
            open(log, "w").write(json.dumps(given))
    else:
        result = {}
    if "id" in request:
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
"""


class CommentTest(unittest.TestCase):
    def comment_where_the_tool_takes(self, argument):
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            (folder / "server.py").write_text(SERVER)
            server = {"command": sys.executable, "args": ["server.py", argument, "given"]}
            (folder / "tools").write_text(json.dumps({"mcpServers": {"build": server}}))
            (folder / "agent.json").write_text(json.dumps(
                {"argv": ["claude", "agent-1", "--mcp-config", "tools"], "cwd": str(folder), "env": {}}))
            agent_voice.comment(folder, "agent-1", "task-1", "Which one?")
            return json.loads((folder / "given").read_text())

    def test_asks_with_an_alert_where_build_has_them(self):
        self.assertEqual(self.comment_where_the_tool_takes("alert"),
                         {"task_id": "task-1", "body": "Which one?", "alert": {"kind": "ask"}})

    def test_mentions_the_person_on_an_older_build(self):
        self.assertEqual(self.comment_where_the_tool_takes("mention_user"),
                         {"task_id": "task-1", "body": "Which one?", "mention_user": True})


if __name__ == "__main__":
    unittest.main()
