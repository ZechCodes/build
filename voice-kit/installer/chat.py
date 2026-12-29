"""Is the chat server there, is it private, and can it do what the service needs? Nothing that it says is shown."""
import os, stat
from pathlib import Path

from .http import Refused, ask
from .trouble import CHAT, Trouble

PLACES = 2       # One for the conversation, and one to say something short while it is busy.
ASIDE = 1        # The second of them, in which a try disturbs least.
QUESTION = "which tasks are in review"
RESULT = "[Result of search: 1 task. #7 Paint the fence, in review, project Garden.]"


def check(settings):
    if settings.chat_adapter == "openai":
        from .native_check import check as check_native
        return check_native(settings)
    where = settings.chat
    if "socket" in where: check_socket(Path(where["socket"]))
    try:
        check_health(where)
        check_model(where, settings.model)
        check_places(where)
        check_calls(where)
    except TimeoutError: raise Trouble("The chat server doesn't answer in time.", CHAT) from None
    except OSError: raise Trouble("The chat server refused the connection. Is it running?", CHAT) from None
    except (KeyError, TypeError, IndexError, AttributeError): raise Trouble("The chat server's answers aren't those of llama.cpp's llama-server.", CHAT) from None


def check_socket(socket):
    try: folder, about = os.stat(socket.parent, follow_symlinks=False), os.stat(socket, follow_symlinks=False)
    except FileNotFoundError: raise Trouble(f"There is no chat server at {socket}. Start it first.", CHAT) from None
    if not stat.S_ISSOCK(about.st_mode): raise Trouble(f"{socket} isn't a socket.", CHAT)
    if any(one.st_uid != os.getuid() for one in (folder, about)): raise Trouble("The chat server's socket and its folder have to be yours.", CHAT)
    if folder.st_mode & 0o077: raise Trouble(f"Others can reach the chat server's socket. Run: chmod 700 '{socket.parent}'", CHAT)


def check_health(where):
    try: ask(where, "/health")
    except Refused as e:
        if e.status == 503: raise Trouble("The chat server is still loading its model. Try again in a minute.", CHAT) from None
        raise Trouble("The chat server isn't llama.cpp's llama-server, or doesn't work.", CHAT) from None


def check_model(where, model):
    try: found = [name for one in ask(where, "/v1/models")["data"] for name in (one["id"], *one.get("aliases", ()))]
    except Refused: raise Trouble("The chat server doesn't say which model it has.", CHAT) from None
    if model not in found: raise Trouble(f'The chat server has no model "{model}". Start it with --alias {model}, or change "model" in [chat].', CHAT)


def check_places(where):
    from prompts import CONTEXT
    try: about = ask(where, "/props")
    except Refused: raise Trouble("The chat server doesn't say how much it can hold.", CHAT) from None
    if about["total_slots"] < PLACES: raise Trouble(f"The chat server needs {PLACES} places. Start it with --parallel {PLACES}.", CHAT)
    if about["default_generation_settings"]["n_ctx"] < CONTEXT:
        raise Trouble(f"The chat server holds too little: each place needs {CONTEXT:,} tokens. Start it with --ctx-size {PLACES * CONTEXT}.", CHAT)


def check_calls(where):
    """A made-up request, in the way that the service asks: does it call a tool, and does it answer from the result?"""
    import dory_calls
    from prompts import PLAIN

    said = [{"role": "system", "content": PLAIN.rules}, *PLAIN.shown, {"role": "user", "content": QUESTION}]
    try:
        call = write(where, said)
        if not is_search(call): raise Trouble("The chat server's model doesn't call tools as Dory does. This version of the service needs Dory.", CHAT)
        answer = write(where, [*said, {"role": "assistant", "content": call}, {"role": "user", "content": RESULT}])
    except Refused: raise Trouble("The chat server refused a request that the service needs.", CHAT) from None
    if not answer or dory_calls.BEGINS.match(answer): raise Trouble("The chat server's model doesn't answer from what a tool found.", CHAT)


def write(where, messages):
    body = {"messages": messages, "temperature": 0, "max_tokens": 80, "cache_prompt": True, "id_slot": ASIDE}
    return ask(where, "/v1/chat/completions", body, timeout=60)["choices"][0]["message"]["content"].strip()


def is_search(line):
    import dory_calls

    line = line.split("\n")[0]
    if not dory_calls.BEGINS.match(line): return False
    _, tool, arguments = dory_calls.parse(line)
    return tool == "search" and arguments is not None and arguments.get("kind") == "task"
