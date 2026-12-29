# SPDX-License-Identifier: Apache-2.0
"""Exercise the actual listener with a deterministic finish_pre_mute backend."""

import argparse
import asyncio
import os
from math import pi, sin
from struct import pack

from serve import absolute, run
from session import BLOCK, RATE


class Script:
    def __init__(self):
        self.finished = False

    def endpoint(self, samples):
        # The first utterance waits for the gate. The second ends after one block.
        return self.finished and samples >= BLOCK

    async def recognize(self, pcm):
        self.finished = True
        if pcm:
            return "Synthetic request."
        return ""

    async def chat(self, _messages, _tools):
        return {"content": "Synthetic reply."}

    async def speak(self, _text):
        return b"".join(
            pack("<h", int(4_000 * sin(2 * pi * 330 * i / RATE))) for i in range(BLOCK)
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", type=absolute, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        asyncio.run(run(args.socket, Script()))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
