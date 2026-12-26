"""EdgeIn with seven plain tools in place of Build's 18.

EdgeIn's calls stay here. Each becomes the calls of Build's own tools that `build_side` works out, inside the same reply, so Build's
app checks, asks and refuses as always. EdgeIn gets one short answer per call.

One call may need several of Build's, one after the other, and the bridge only takes calls of a reply that hasn't ended. The end of
a reply is therefore held back while a lookup may need another, for three seconds at most.
"""
import asyncio, json, time
from collections import deque

from build_side import CHANGES, NEEDS, SEVEN, Side

LONGEST_HOLD = 3.0  # Seconds. The bridge can't stop EdgeIn from waiting for results until it has seen the reply end.
ARGUMENT_BYTES = 4096  # The bridge ends a conversation over more than this, over a call beyond these, or one it didn't offer.
MOST_CALLS = 32
CANCEL_CALLS = 8


def plain(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def decoded(text):
    try: value = json.loads(text)
    except (TypeError, ValueError): return {}
    return value if isinstance(value, dict) else {}


class Reply:
    """One reply of EdgeIn, as the bridge knows it."""

    def __init__(self, created):
        self.ids = {"turn": created["turn"], "response_id": created["response"]["id"]}
        self.open = True      # The bridge still takes calls.
        self.settled = True   # EdgeIn expects no `response.create` for it that the bridge won't send.
        self.end = None       # The held back `response.done`.
        self.timer = None
        self.calls = []       # The IDs of the calls Build got.
        self.going = set()    # EdgeIn's calls that may still need another one of Build's.
        self.unanswered = set()  # EdgeIn's calls without a result yet.
        self.tasks = set()

    def drop(self):
        """Gives up EdgeIn's calls."""
        for task in self.tasks: task.cancel()
        self.going.clear()
        self.unanswered.clear()


class SevenTools:
    def __init__(self, to_app, to_model, note):
        self.to_app, self.to_model, self.note = to_app, to_model, note
        self.outbox, self.sending = deque(), asyncio.Lock()
        self.replies, self.latest = {}, None
        self.results = {}  # Build's answers still to come, by call ID.
        self.asked = {"tools": [], "tool_choice": "auto"}  # What the bridge set, which it expects to hear back.
        self.offered, self.count = set(), 0
        self.side = Side(None)  # Each call gets one that knows its reply.

    # From the bridge
    async def from_app(self, message):
        kind = message.get("type")
        if kind == "session.update": message = self.with_seven(message)
        elif kind == "conversation.item.create" and message["item"].get("type") == "function_call_output":
            waiting = self.results.pop(message["item"]["call_id"], None)
            if waiting and not waiting.done(): waiting.set_result(decoded(message["item"]["output"]))
            return
        await self.to_model(message)

    def with_seven(self, message):
        session = dict(message["session"])
        if "instructions" in session: self.side.learn(session["instructions"])
        if "tools" in session:
            self.asked = {key: session.get(key, self.asked[key]) for key in self.asked}
            self.offered = {tool["name"] for tool in session["tools"]}
            session["tools"] = [tool for tool in SEVEN if NEEDS[tool["name"]] <= self.offered]
            if not session["tools"]: session["tool_choice"] = "none"
        return {**message, "session": session}

    # From EdgeIn
    async def from_model(self, message):
        take = getattr(self, "on_" + message.get("type", "").replace(".", "_"), None)
        message = await take(message) if take else message
        if message: await self.tell_app(message)

    async def tell_app(self, *messages):
        """Sends messages to the bridge, next to each other. They go out even if the call that sent them is given up meanwhile."""
        self.outbox += messages
        await asyncio.shield(self.empty_outbox())

    async def empty_outbox(self):
        async with self.sending:
            while self.outbox: await self.to_app(self.outbox.popleft())

    async def on_session_updated(self, message):
        session = message["session"]
        return {**message, "session": {**session, **{key: value for key, value in self.asked.items() if key in session}}}

    async def on_response_created(self, message):
        if self.latest: await self.release(self.latest)
        self.latest = self.replies[message["response"]["id"]] = Reply(message)
        return message

    async def on_response_output_item_added(self, message):
        return None if message["item"].get("type") == "function_call" else message

    on_response_output_item_done = on_response_output_item_added

    async def on_response_function_call_arguments_done(self, message):
        reply = self.replies[message["response_id"]]
        reply.going.add(message["call_id"])
        reply.unanswered.add(message["call_id"])
        task = asyncio.create_task(self.act(reply, message))
        reply.tasks.add(task)
        task.add_done_callback(reply.tasks.discard)

    async def on_response_done(self, message):
        response = message["response"]
        reply = self.replies.get(response["id"])
        if not reply: return message  # One that was given up before it began.
        output = [item for item in response.get("output", []) if item.get("type") != "function_call"]
        reply.end = {**message, "response": {**response, "output": output}}
        completed = response["status"] == "completed"
        if not completed: reply.drop()
        reply.settled = not completed or len(output) == len(response.get("output", []))
        if reply.going: reply.timer = asyncio.create_task(self.release_later(reply))
        else: await self.release(reply)
        await self.settle(reply)

    async def on_edgeinstant_playback_stop_requested(self, message):
        reply = self.replies.get(message.get("response_id"))
        if reply:
            reply.drop()
            await self.release(reply)
        return message

    async def on_edgeinstant_function_calls_cancelled(self, message):
        reply = self.replies[message["response_id"]]
        reply.drop()
        reply.settled = True
        await self.release(reply)
        # A reply without a call for Build was an ordinary one to the bridge, so there is nothing to take back.
        return {**message, "call_ids": reply.calls[-CANCEL_CALLS:]} if reply.calls else None

    # The end of a reply
    async def release(self, reply):
        """Tells the bridge that the reply has ended, if EdgeIn has said so."""
        if not reply.end: return
        end, reply.end, reply.open = reply.end, None, False
        if reply.timer and reply.timer is not asyncio.current_task(): reply.timer.cancel()
        await self.tell_app(end)

    async def release_later(self, reply):
        await asyncio.sleep(LONGEST_HOLD)
        self.note("reply_held_too_long")
        await self.release(reply)

    async def settle(self, reply):
        """EdgeIn expects one `response.create` for each reply with calls, and passes over it. The bridge sends those for the calls it
        saw. When there were none, because every one was refused here, it has to come from here."""
        if reply.settled or reply.unanswered or reply.calls: return
        reply.settled = True
        await self.to_model({"type": "response.create"})

    # A call of EdgeIn
    async def act(self, reply, message):
        name, call, begun = message["name"], message["call_id"], time.monotonic()
        side = self.side.with_use(lambda tool, arguments: self.use(reply, call, tool, arguments))
        try: result = await side.do(name, decoded(message["arguments"]))
        except Exception as e:
            self.note("call_failed", tool=name if name in NEEDS else "unknown", kind=type(e).__name__)
            result = {"error": "failed", "hint": "Something went wrong. Say so, and do not say that it is done."}
        self.note("call", tool=name if name in NEEDS else "unknown", outcome=result.get("error") or result.get("status"),
                  seconds=time.monotonic() - begun)
        await self.finished(reply, call)
        await self.to_model({"type": "conversation.item.create",
                             "item": {"type": "function_call_output", "call_id": call, "output": plain(result)}})
        reply.unanswered.discard(call)
        await self.settle(reply)

    async def finished(self, reply, call):
        """After a call's last question to Build."""
        reply.going.discard(call)
        if not reply.going: await self.release(reply)

    async def use(self, reply, call, tool, arguments):
        """Has Build do one of its own tools, as part of the reply, and returns its answer."""
        text = plain(arguments)
        if tool not in self.offered: return {"error": "unavailable", "hint": "Build's settings do not allow this. Nothing was done."}
        if len(text.encode()) > ARGUMENT_BYTES: return {"error": "invalid_arguments", "hint": "That is too long. Nothing was done."}
        if not reply.open or len(reply.calls) >= MOST_CALLS:
            return {"error": "unavailable", "hint": "Build took too long, so nothing was done. Say so and offer to try again."}
        self.count += 1
        made, item = f"seven-{self.count}", f"seven-item-{self.count}"
        reply.calls.append(made)
        ids = {**reply.ids, "output_index": len(reply.calls)}
        whole = {"id": item, "type": "function_call", "call_id": made, "name": tool, "arguments": text, "status": "completed"}
        answer = self.results[made] = asyncio.get_running_loop().create_future()
        await self.tell_app({"type": "response.output_item.added", **ids, "item": {**whole, "arguments": "", "status": "in_progress"}},
                            {"type": "response.function_call_arguments.done", **ids, "item_id": item, "call_id": made, "name": tool, "arguments": text},
                            {"type": "response.output_item.done", **ids, "item": whole})
        # A change is always the last thing a call needs, and may wait for the user's approval.
        if tool in CHANGES: await self.finished(reply, call)
        try: return await answer
        finally: self.results.pop(made, None)

    async def close(self):
        tasks = [task for reply in self.replies.values() for task in (*reply.tasks, reply.timer) if task]
        for task in tasks: task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
