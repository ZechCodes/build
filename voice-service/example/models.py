# SPDX-License-Identifier: Apache-2.0
"""CPU speech and a caller-supplied, IPv4-loopback Chat Completions server."""

import asyncio
import json
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, suppress
from http.client import HTTPConnection

from session import MAX_AUDIO, RATE

CHAT_BYTES = 65_536


class Models:
    def __init__(self, args):
        # Requiring the tokenizer avoids Faster Whisper's remote fallback.
        for name in ("config.json", "model.bin", "tokenizer.json"):
            if not (args.whisper / name).is_file():
                raise ValueError("incomplete Whisper directory")
        if not args.piper_voice.is_file():
            raise ValueError("missing Piper voice")
        config = args.piper_voice.with_suffix(".onnx.json")
        self.piper_rate = json.loads(config.read_text())["audio"]["sample_rate"]
        if not 8_000 <= self.piper_rate <= 48_000:
            raise ValueError("Piper sample rate")
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["CUDA_VISIBLE_DEVICES"] = ""
        import numpy
        from faster_whisper import WhisperModel

        self.np = numpy
        self.whisper = WhisperModel(
            str(args.whisper),
            device="cpu",
            compute_type="int8",
            cpu_threads=4,
            local_files_only=True,
        )
        self.piper = [
            str(args.piper_python),
            "-B",
            "-m",
            "piper",
            "--model",
            str(args.piper_voice),
            "--config",
            str(config),
            "--output-raw",
        ]
        self.chat_port = args.chat_port
        self.chat_model = args.chat_model
        # A native inference or a local HTTP call can finish after cancellation.
        # Each pool stays bounded and an abandoned result is never sent.
        self.stt_worker = ThreadPoolExecutor(max_workers=1)
        self.chat_worker = ThreadPoolExecutor(max_workers=1)

    def close(self):
        for pool in (self.stt_worker, self.chat_worker):
            pool.shutdown(wait=True, cancel_futures=True)

    def resample(self, pcm, source_rate, target_rate):
        samples = self.np.frombuffer(pcm, dtype="<i2").astype(self.np.float32)
        if not len(samples) or source_rate == target_rate:
            return samples
        count = len(samples) * target_rate // source_rate
        positions = self.np.arange(count) * (source_rate / target_rate)
        return self.np.interp(positions, self.np.arange(len(samples)), samples)

    def transcribe(self, pcm):
        audio = self.resample(pcm, RATE, 16_000).astype(self.np.float32) / 32_768
        segments, _ = self.whisper.transcribe(
            audio,
            language="en",
            beam_size=1,
            vad_filter=True,
            condition_on_previous_text=False,
        )
        return " ".join(segment.text.strip() for segment in segments).strip()[:2_400]

    def endpoint(self, _samples):
        # The real example uses push-to-talk release or Mute as its endpoint.
        return False

    async def recognize(self, pcm):
        return await asyncio.get_running_loop().run_in_executor(
            self.stt_worker, self.transcribe, pcm
        )

    def completion(self, messages, tools):
        body = {
            "model": self.chat_model,
            "messages": messages,
            "stream": False,
            "max_tokens": 192,
            "temperature": 0,
        }
        if tools:
            body["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": tool["name"],
                        "description": tool["description"],
                        "parameters": tool["parameters"],
                    },
                }
                for tool in tools
            ]
        encoded = json.dumps(body).encode()
        if len(encoded) > CHAT_BYTES:
            raise ValueError("chat request size")
        # HTTPConnection has no proxy discovery, DNS here, or redirect handling.
        with closing(HTTPConnection("127.0.0.1", self.chat_port, timeout=45)) as http:
            http.request(
                "POST",
                "/v1/chat/completions",
                body=encoded,
                headers={"Content-Type": "application/json", "Connection": "close"},
            )
            response = http.getresponse()
            if response.status != 200:
                raise ValueError("chat HTTP status")
            data = response.read(CHAT_BYTES + 1)
        if len(data) > CHAT_BYTES:
            raise ValueError("chat response size")
        choice = json.loads(data)["choices"][0]
        if choice["finish_reason"] not in ("stop", "tool_calls"):
            raise ValueError("incomplete model reply")
        message = choice["message"]
        content = message.get("content")
        if content is not None and not isinstance(content, str):
            raise ValueError("unsupported model content")
        projected = {"role": "assistant", "content": content}
        if message.get("tool_calls"):
            projected["tool_calls"] = message["tool_calls"]
        return projected

    async def chat(self, messages, tools):
        return await asyncio.get_running_loop().run_in_executor(
            self.chat_worker, self.completion, messages, tools
        )

    async def speak(self, text):
        # Send the words through stdin. Neither arguments nor temporary files contain speech.
        input_text = " ".join(text.split()).encode()
        if not input_text:
            return b""
        if len(input_text) > 2_400:
            raise ValueError("synthesis text size")
        process = await asyncio.create_subprocess_exec(
            *self.piper,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            async with asyncio.timeout(20):
                process.stdin.write(input_text + b"\n")
                await process.stdin.drain()
                process.stdin.close()
                pcm = await read_pcm(
                    process.stdout, MAX_AUDIO * self.piper_rate // RATE
                )
                if await process.wait() != 0:
                    raise ValueError("Piper failed")
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.stdout.read()
                await process.wait()
        return self.resample(pcm, self.piper_rate, RATE).astype("<i2").tobytes()


async def read_pcm(source, limit):
    try:
        await source.readexactly(limit + 1)
    except asyncio.IncompleteReadError as end:
        if len(end.partial) % 2:
            raise ValueError("incomplete PCM")
        return end.partial
    raise ValueError("synthesis audio size")
