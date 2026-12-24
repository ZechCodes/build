"""The app in a browser, moved by `drive.mjs`."""

import asyncio
import json
import os

from bridge_api import REPO
from speech import write_silence

LONGEST_ANSWER = 1 << 24


class AppError(RuntimeError):
    pass


class App:
    def __init__(self, servers, node):
        self.servers = servers
        self.node = node

    async def open(self):
        servers = self.servers
        settings = {"issuer": servers.issuer, "email": servers.account["email"], "caFile": str(servers.ca),
                    "runDir": str(servers.run_dir), "silence": str(write_silence(servers.run_dir / "silence.wav")),
                    "bridges": [{"id": bridge.id, "origin": bridge.origin} for bridge in servers.bridges]}
        self.browser = await asyncio.create_subprocess_exec(
            self.node, REPO / "scripts/voice-evaluation/drive.mjs", cwd=REPO, limit=LONGEST_ANSWER,
            env={**os.environ, "VOICE_EVALUATION": json.dumps(settings)},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)

    async def close(self):
        self.browser.stdin.close()
        await self.browser.wait()

    async def do(self, command, **details):
        self.browser.stdin.write(json.dumps({"do": command, **details}).encode() + b"\n")
        answer = await self.browser.stdout.readline()
        if not answer:
            raise AppError("the browser stopped")
        answer = json.loads(answer)
        if "error" in answer:
            raise AppError(f"{command}: {answer['error']}")
        return answer["ok"]
