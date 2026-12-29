"""Chat requests to a private Unix socket or a fixed IPv4 loopback endpoint."""

import aiohttp
from chat_protocol import (
    LIMIT,
    MODELS,
    PATH,
    InvalidReply,
    Response,
    has_model,
    request,
)
from chat_socket import check_peer, private_socket

REPLY_TIMEOUT = 60


class PrivateConnector(aiohttp.UnixConnector):
    async def _create_connection(self, req, traces, timeout):
        # Check before aiohttp can write headers or a body on the new transport.
        private_socket(self.path)
        protocol = await super()._create_connection(req, traces, timeout)
        try:
            check_peer(protocol.transport.get_extra_info("socket"))
        except OSError:
            protocol.close()
            raise
        return protocol


class Client:
    def __init__(self, address, model):
        self.address, self.model = address, model
        self.http = None

    def connect(self):
        if self.http is not None:
            return
        if "socket" in self.address:
            connector = PrivateConnector(self.address["socket"], force_close=True)
            base = "http://127.0.0.1"
        else:
            connector = aiohttp.TCPConnector(force_close=True)
            base = f"http://127.0.0.1:{self.address['port']}"
        self.http = aiohttp.ClientSession(base, connector=connector, trust_env=False,
                                          cookie_jar=aiohttp.DummyCookieJar())

    async def close(self):
        if self.http is not None:
            await self.http.close()
            self.http = None

    async def available(self):
        self.connect()
        try:
            async with self.http.get(MODELS, allow_redirects=False, timeout=aiohttp.ClientTimeout(total=5)) as reply:
                if reply.status != 200:
                    return False
                data = bytearray()
                async for chunk in reply.content.iter_chunked(8192):
                    data.extend(chunk)
                    if len(data) > LIMIT:
                        return False
                return has_model(data, self.model)
        except (OSError, InvalidReply, aiohttp.ClientError, TimeoutError):
            return False

    async def stream(self, messages, tools):
        self.connect()
        body = request(self.model, messages, tools)
        async with self.http.post(PATH, json=body, allow_redirects=False, timeout=aiohttp.ClientTimeout(total=REPLY_TIMEOUT)) as reply:
            if reply.status != 200:
                raise InvalidReply()
            response = Response(reply.headers.get("Content-Type", ""), tools)
            async for chunk in reply.content.iter_chunked(8192):
                for text in response.feed(chunk):
                    yield "text", text
                if response.done:
                    break
            text, calls = response.finish()
            if text and not response.streamed:
                yield "text", text
            yield "finished", (text, calls)
