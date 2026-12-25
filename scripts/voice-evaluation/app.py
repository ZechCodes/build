"""The app in a browser, moved by `drive.mjs`."""

import asyncio
import json
import os

from bridge_api import REPO
from servers import ENDS_WITH_THE_SUITE
from speech import write_silence

LONGEST_ANSWER = 1 << 24
# One command may wait for several things on the page, each for up to 15 seconds.
LONGEST_SECONDS = 120
CLOSING_SECONDS = 20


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
            *ENDS_WITH_THE_SUITE, self.node, REPO / "scripts/voice-evaluation/drive.mjs", cwd=REPO, limit=LONGEST_ANSWER,
            env={**os.environ, "VOICE_EVALUATION": json.dumps(settings)},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)

    async def close(self):
        self.browser.stdin.close()
        try:
            await asyncio.wait_for(self.browser.wait(), CLOSING_SECONDS)
        except TimeoutError:
            self.browser.kill()
            await self.browser.wait()

    async def do(self, command, **details):
        self.browser.stdin.write(json.dumps({"do": command, **details}).encode() + b"\n")
        try:
            answer = await asyncio.wait_for(self.browser.stdout.readline(), LONGEST_SECONDS)
        except TimeoutError:
            # Its answer would otherwise be taken for the next command's.
            self.browser.kill()
            raise AppError(f"{command}: no answer in {LONGEST_SECONDS} seconds") from None
        if not answer:
            raise AppError("the browser stopped")
        answer = json.loads(answer)
        if "error" in answer:
            raise AppError(f"{command}: {answer['error']}")
        return answer["ok"]
