"""The local Build voice service v1 envelope and WebSocket limits."""
import asyncio
import base64
import json
import math
import re
import time

from aiohttp import WSMsgType

from line import BLOCK

PROTOCOL = "build.voice.service.v1"
FORMAT = "pcm_s16le_24000_mono"
FEATURES = ("tools", "context", "announcements")
LOCAL_DEBUG = "local_debug"
LIMIT = 32_768
MAX_INTEGER = (1 << 53) - 1
NAME = re.compile(r"[a-z][a-z0-9_]{0,47}")
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
TERMINAL = {"protocol": 1002, "backend_unavailable": 1011, "slow_connection": 1011}


def features_for(helpers, debug=None):
    """The same capabilities are advertised in readiness and session setup."""
    features = tuple(getattr(helpers, "session_features", FEATURES))
    return (*features, LOCAL_DEBUG) if debug is not None else features


class Fault(Exception):
    def __init__(self, code="protocol", close=None):
        self.code, self.close = code, close or TERMINAL[code]
        super().__init__(code)


def require(condition):
    if not condition:
        raise Fault()


def compact(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def unique(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs))
    return fields


def finite(number):
    value = float(number)
    require(math.isfinite(value))
    return value


def decode(raw):
    def invalid(_):
        raise Fault()

    try:
        value = json.loads(raw, object_pairs_hook=unique, parse_float=finite, parse_constant=invalid)
        compact(value).encode()  # JSON escapes can express unpaired UTF-16 surrogates.
        return value
    except (ValueError, RecursionError) as error:
        raise Fault() from error


def integer(fields, key, least=0):
    value = fields.get(key)
    require(type(value) is int and least <= value <= MAX_INTEGER)
    return value


def boolean(fields, key):
    value = fields.get(key)
    require(type(value) is bool)
    return value


def pcm(encoded):
    require(isinstance(encoded, str) and len(encoded) == BLOCK * 8 // 3)
    try:
        sound = base64.b64decode(encoded, validate=True)
    except ValueError as error:
        raise Fault() from error
    require(len(sound) == BLOCK * 2 and base64.b64encode(sound).decode() == encoded)
    return sound


def strict_object(value, fields, extra=()):
    require(isinstance(value, dict) and set(fields) <= value.keys() <= set(fields) | set(extra))


def valid_text(value, size, *, nonblank=False):
    require(isinstance(value, str) and len(value.encode()) <= size and not CONTROL.search(value))
    if nonblank:
        require(bool(value.strip()))


def valid_parameter(name, rule):
    require(NAME.fullmatch(name) is not None)
    strict_object(rule, ("type",), ("description",))
    require(rule["type"] in ("string", "integer", "boolean"))
    if "description" in rule:
        valid_text(rule["description"], 256, nonblank=True)


def valid_tool(tool):
    strict_object(tool, ("type", "name", "description", "parameters"))
    require(tool["type"] == "function" and isinstance(tool["name"], str) and NAME.fullmatch(tool["name"]))
    valid_text(tool["description"], 256, nonblank=True)
    args = tool["parameters"]
    strict_object(args, ("type", "properties", "required", "additionalProperties"))
    require(args["type"] == "object" and args["additionalProperties"] is False)
    properties, needed = args["properties"], args["required"]
    require(isinstance(properties, dict) and len(properties) <= 12 and isinstance(needed, list))
    require(all(isinstance(name, str) and name in properties for name in needed) and len(needed) == len(set(needed)))
    for name, rule in properties.items():
        valid_parameter(name, rule)


def setup(message, offered=FEATURES):
    require(message.get("type") == "session.update" and integer(message, "version") == 1)
    features, tools = message.get("features"), message.get("tools")
    require(isinstance(features, list) and len(features) <= len(offered))
    require(all(feature in offered for feature in features) and len(set(features)) == len(features))
    require("context" not in features or "tools" in features)
    debug_id = message.get("debug_id")
    if LOCAL_DEBUG in features:
        require(isinstance(debug_id, str) and ID.fullmatch(debug_id))
    else:
        require("debug_id" not in message)
    require(isinstance(tools, list) and len(tools) <= 32)
    require(not tools or "tools" in features)
    for tool in tools:
        valid_tool(tool)
    require(len({tool["name"] for tool in tools}) == len(tools))
    catalogue = [{key: value for key, value in tool.items() if key != "type"} for tool in tools]
    require(len(compact(catalogue).encode()) <= 12 * 1024)
    return features, tools, debug_id


def context(message):
    valid = {"devices": message.get("devices"), "complete": boolean(message, "complete")}
    require(len(compact(valid).replace("<", r"\u003c").encode()) <= 2048)
    devices = valid["devices"]
    require(isinstance(devices, list))
    for device in devices:
        strict_object(device, ("name", "environments"), ("projects",))
        valid_text(device["name"], 64)
        names(device.get("projects", []))
        require(isinstance(device["environments"], list))
        for env in device["environments"]:
            strict_object(env, ("name", "projects"))
            valid_text(env["name"], 64)
            names(env["projects"])
    return valid


def names(value):
    require(isinstance(value, list))
    for name in value:
        valid_text(name, 64)


def result(message):
    item = message.get("item")
    strict_object(item, ("type", "call_id", "output"))
    require(item["type"] == "function_call_output")
    call_id, output = item["call_id"], item["output"]
    require(isinstance(call_id, str) and ID.fullmatch(call_id))
    require(isinstance(output, str) and 0 < len(output.encode()) <= 4096 and "<" not in output)
    decode(output)
    return call_id, output


class Rate:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.at, self.tokens = clock(), 1024.0

    def take(self):
        now = self.clock()
        self.tokens = min(1024, self.tokens + (now - self.at) * 128)
        self.at = now
        require(self.tokens >= 1)
        self.tokens -= 1


class Wire:
    def __init__(self, socket):
        self.socket, self.rate, self.writer = socket, Rate(), asyncio.Lock()

    async def receive(self):
        frame = await self.socket.receive()
        if frame.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED):
            return None
        if frame.type == WSMsgType.ERROR:
            code = getattr(frame.data, "code", self.socket.close_code)
            if code in (1002, 1003, 1007, 1009):
                raise Fault(close=code)
            raise ConnectionError()
        if frame.type == WSMsgType.BINARY:
            raise Fault(close=1003)
        require(frame.type == WSMsgType.TEXT)
        if len(frame.data.encode()) > LIMIT:
            raise Fault(close=1009)
        self.rate.take()
        message = decode(frame.data)
        require(isinstance(message, dict) and isinstance(message.get("type"), str))
        return message

    async def send(self, kind, **fields):
        text = compact({"type": kind, **fields})
        require(len(text.encode()) <= LIMIT)
        try:
            async with asyncio.timeout(1):
                async with self.writer:
                    await self.socket.send_str(text)
        except TimeoutError as error:
            raise Fault("slow_connection") from error

    async def end(self, fault):
        if not self.socket.closed:
            try:
                await self.send("error", code=fault.code)
            except (Fault, ConnectionError):
                pass
        await self.socket.close(code=fault.close, drain=False)
