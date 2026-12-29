"""Probe a native server with synthetic messages. The result never reaches Build."""
import http.client
import json
from contextlib import closing

from chat_protocol import (
    LIMIT,
    MODELS,
    PATH,
    InvalidReply,
    Response,
    has_model,
    request,
)
from chat_socket import UnsafeSocket, check_peer, private_socket

from .http import OnSocket, Refused
from .trouble import CHAT, Trouble

TOOL = {"type": "function", "name": "test_lookup", "description": "Look up the name of a sample color.",
        "parameters": {"type": "object", "properties": {}, "required": [], "additionalProperties": False}}


def connection(address):
    if "socket" in address:
        path = address["socket"]
        private_socket(path)
        return OnSocket(path, 60, peer_check=check_peer)
    return http.client.HTTPConnection("127.0.0.1", address["port"], timeout=60)


def complete(settings, messages, tools):
    body = request(settings.model, messages, tools, longest=128)
    with closing(connection(settings.chat)) as http:
        http.request("POST", PATH, json.dumps(body), {"Content-Type": "application/json"})
        reply = http.getresponse()
        if reply.status != 200:
            raise Refused(reply.status)
        response = Response(reply.getheader("Content-Type", ""), tools)
        while data := reply.read1(8192):
            for _ in response.feed(data):
                pass
            if response.done:
                break
        return response.finish()


def check_model(settings):
    with closing(connection(settings.chat)) as http:
        http.request("GET", MODELS)
        reply = http.getresponse()
        if reply.status != 200:
            raise Refused(reply.status)
        data = reply.read(LIMIT + 1)
        if len(data) > LIMIT or not has_model(data, settings.model):
            raise Trouble("The chat server does not list the configured model.", CHAT)


def probe(settings):
    messages = [{"role": "system", "content": "Follow the request. Answer briefly."}]
    if settings.chat_tools:
        messages.append({"role": "user", "content": "Call test_lookup with no arguments to get the sample color."})
        text, calls = complete(settings, messages, [TOOL])
        if len(calls) != 1 or calls[0][1] != {}:
            raise Trouble('The model did not return a native tool call. Check the server template or use tools = false.', CHAT)
        _, _, call, _ = calls[0]
        messages += [{"role": "assistant", "content": text or None, "tool_calls": [call.message()]},
                     {"role": "tool", "tool_call_id": call.id, "content": '{"color":"blue"}'}]
    else:
        messages.append({"role": "user", "content": "Say hello."})
    text, calls = complete(settings, messages, [])
    if not text.strip() or calls:
        raise Trouble("The model did not return a text reply.", CHAT)


def check(settings):
    try:
        check_model(settings)
        probe(settings)
    except UnsafeSocket as error:
        raise Trouble(str(error), CHAT) from None
    except TimeoutError:
        raise Trouble("The chat server did not answer in time.", CHAT) from None
    except OSError:
        raise Trouble("The chat server refused the connection. Is it running?", CHAT) from None
    except (InvalidReply, Refused, http.client.HTTPException):
        raise Trouble("The server did not complete a Chat Completions request. Check the model ID and server template.", CHAT) from None
