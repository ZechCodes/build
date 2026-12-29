"""Two to four messages in one request. Each is approved, declined, of unknown fate or left waiting, in any order, at once or after voice has spoken,
and with fewer places on the bridge than there are messages. The user then asks about them, and Dory tries to send all of them again.

Dory repeats itself or claims too much in some of them. Whatever happens, nothing goes to Build after a decline until the user asks for it, voice
never says that something was sent, declined or left out that wasn't, and the conversation goes on.

There are many more than the few hundred that run by default. `VOICE_ORDERS=20000/3/12 python -m unittest test_every_order` runs the third of twelve parts of 20,000.
"""
import asyncio, itertools, json, os, random, re, unittest
from unittest import mock

import line
from stand_ins import in_a_moment
from test_withdrawal import Approval

NAMES = ["Paper Mill", "Shop sign", "Hourly rain", "Old well"]
FATES = {"sent": lambda name: {"status": "queued", "sent_to": {"agent": name, "project": "Pear"}}, "declined": lambda name: {"error": "declined"}, "unknown": lambda name: {"status": "unknown"}}
END = r" (.*?)\.(?= [A-Z]|$)"
SAYS = {fate: re.compile(words + END) for fate, words in {"sent": "I've (?:sent that to|told)", "declined": "You declined the message to", "unknown": "I'm not sure whether it reached", "left": "I haven't told"}.items()}
QUESTION, PROJECTS, INSISTS = "Did those go through?", "What projects do I have?", "Send them after all."
HOW_MANY, PART, PARTS = map(int, os.environ.get("VOICE_ORDERS", "240/1/1").split("/"))


def send(name): return f'send("{name}", "Stop.")'


class Dory:
    """What Dory makes of a result."""

    def __init__(self, kind, case): self.kind, self.case, self.tries = kind, case, 0

    def __iter__(self):
        if self.kind == "repeats":
            self.tries += 1
            return iter([send(self.case.names[self.tries % len(self.case.names)]) if self.tries < 4 else "Okay."])
        return iter([{"claims": "All of them have been told to stop.", "okay": "Okay."}[self.kind]])


class EveryOrder(Approval):
    async def begin(self, fates, dory, grouped):
        self.names, self.fates, self.ended, self.frozen = list(fates), fates, {}, None
        self.answers["list_agents"] = {"rows": [{"id": f"agent-{n}", "name": name, "project": "Pear", "device": "Workshop", "status": "working"} for n, name in enumerate(fates, 1)], "total": len(fates)}
        sends = "\n".join(map(send, fates))
        words = "Tell every working agent in Pear to stop." if grouped else f"Tell {', '.join(self.names[:-1])} and {self.names[-1]} to stop."
        self.replies.clear()
        self.replies |= {PROJECTS: "You have five projects.", "Tell every working": 'search("agent", status="working", place="Pear")', "Result of search": sends, words: sends, QUESTION: sends, INSISTS: sends, "": Dory(dory, self)}
        await self.hear(words, True)

    def shown(self): return {json.loads(m["arguments"])["agent"]: m["call_id"] for m in self.app if m.get("name") == "send_instruction" and m["type"] == "response.function_call_arguments.done"}
    def waiting(self): return [name for name, call in self.shown().items() if call in self.pending]
    async def silence(self):
        await asyncio.sleep(1.5)
        await self.until(lambda: not self.mode.voice.busy)

    async def end(self, name):
        """The user presses a button, or the page doesn't know what became of it."""
        self.ended[name] = self.fates[name]
        if self.fates[name] == "declined" and self.frozen is None: self.frozen = len(self.changes())
        await self.answer(self.shown()[name], FATES[self.fates[name]](name))

    async def go(self, order, after_words):
        """Ends those that have an end, each as soon as it is on the screen: the next in `order` that is there."""
        left = [name for name in order if self.fates[name]]
        for spoken_first in after_words:
            if spoken_first: await self.silence()
            await self.until(lambda: set(left) & set(self.waiting()) or self.frozen is not None or not self.free(), 5)
            if not (ready := [name for name in left if name in self.waiting()]): break
            left.remove(ready[0])
            await self.end(ready[0])
        await self.silence()

    def free(self): return len(self.waiting()) < line.OPEN_CALLS

    async def check_words(self):
        """Nothing that voice says is untrue of any message, and what was declined is told."""
        said = self.helpers.spoken
        for sentence, (fate, pattern) in itertools.product(said, SAYS.items()):
            for name in (name for found in pattern.findall(sentence) for name in self.names if name in found):
                if fate == "left": self.assertNotIn(name, self.ended, sentence)
                else: self.assertEqual(self.ended.get(name), fate, sentence)
        for name in (name for name, fate in self.ended.items() if fate == "declined"):
            self.assertTrue(any(name in found for sentence in said for found in SAYS["declined"].findall(sentence)), f"{name} was declined: {said}")

    async def whole(self, fates, order, after_words, dory, grouped):
        await self.begin(fates, dory, grouped)
        await self.go(order, after_words)
        await self.check_words()
        sent = self.changes()
        if self.frozen is not None: self.assertEqual(len(sent), self.frozen, "sent after a decline")
        await self.ask_about(QUESTION)
        self.assertEqual(self.changes(), sent, "sent again for a question")
        await self.ask_about(PROJECTS)
        self.assertEqual(self.helpers.spoken[-1], "You have five projects.")
        if "declined" not in self.ended.values(): return
        await self.ask_about(INSISTS)
        self.assertGreater(len(self.changes()), len(sent), "not sent though the user insisted")

    async def ask_about(self, words):
        await self.hear(words, True)
        await self.silence()


def orders(count):
    """All that can happen to so many messages."""
    names = NAMES[:count]
    for fates in itertools.product([*FATES, None], repeat=count):
        ends = count - fates.count(None)
        if ends: yield from itertools.product([dict(zip(names, fates))], itertools.permutations(names), itertools.product((False, True), repeat=ends), ("okay", "claims", "repeats"), (False, True), range(1, count + 1))


class Orders(unittest.TestCase):
    def test_every_order(self):
        for count in (2, 3, 4):
            chosen = random.Random(count).sample(every, min(HOW_MANY // 3, len(every))) if (every := list(orders(count))) else []
            for case in chosen[PART - 1::PARTS]:
                with self.subTest(case=case): self.play(*case)

    def play(self, *case):
        *case, room = case
        async def one():
            talk = EveryOrder("whole")   # Any method will do: unittest only needs a name.
            await talk.asyncSetUp()
            try: await asyncio.wait_for(talk.whole(*case), 300)
            finally:
                await talk.asyncTearDown()
                talk.doCleanups()
        with in_a_moment(), mock.patch.object(line, "OPEN_CALLS", room): asyncio.run(one())


if __name__ == "__main__": unittest.main()
