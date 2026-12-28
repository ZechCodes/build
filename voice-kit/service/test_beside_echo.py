"""The user says a word or two right before or after our own voice comes back through the loudspeaker: `python -m unittest test_beside_echo`.

The echo is dropped, but only words that are ours may go with it: "don't ... tell Mira to stop" is the opposite of "tell Mira to stop".
"""
import asyncio, itertools, random, unittest

from stand_ins import Conversation, in_a_moment
from test_one_text import A_WORD, BEGINS, Hesitant, OneText, Speaker
from test_crossing import ROOM

REPLIES = ("I've sent that to Paper Mill.",
           "Mira is working on the landing page. Paper Mill has finished two tasks and is waiting for a review.",
           "You have three agents. Two of them are idle, and the third one is still running the tests for the release.",
           "Nothing is waiting for you right now.",
           "There are twelve open tasks in this project. The newest one is about the settings page.",
           "The build failed because a file is missing. Quarry has already started to look into it.")
OWN = "don't", "never", "please don't", "close", "do not"
REST = "tell", "Mira", "to", "stop."
PAUSES = 0, .5, 1, 1.5, 2, 2.5, 3
MISHEARD = "wobble", "sand", "tiger"


def spoken(*words): return [(word, .24) for word in words]


class Paced(dict):
    """Voice takes its time for every sentence."""
    def get(self, text, _=None): return A_WORD * len(text.split())


class BesideEcho(OneText):
    echoes, room = True, ROOM

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.helpers.lengths = Paced()
        self.replies.clear()
        self.reply, self.span, self.wrong = "", (0, 0), {}

    def hears(self, text):
        """The words in `span` of the whole reply, some of them wrong."""
        if text not in self.reply: return []
        first, words = len(self.reply[:self.reply.index(text)].split()), text.split()
        return [self.wrong.get(n, word) if self.span[0] <= n < self.span[1] else "" for n, word in enumerate(words, first)]

    async def is_told(self, reply, share, wrong, own, before, pause):
        """`share`: how much of the reply comes back."""
        self.reply = reply
        self.replies |= {"What is new": reply, "": "Fine."}
        size, own = len(reply.split()), own.split()
        self.span = (len(own) + 2 if before else 0), max(len(own) + 4, round(share * size))
        self.wrong = {self.span[0] + int(at * (self.span[1] - self.span[0])): MISHEARD[n] for n, at in enumerate(wrong)}
        for _ in range(100): await self.block()
        asks = Speaker(spoken("What", "is", "new?"), self.now(), BEGINS["at once"], .7)
        while not self.mode.voice.playing: await self.block(asks)
        start = self.now()
        ours_ends = start + self.span[1] * A_WORD + .1
        if before: await self.says_before(own, start + self.span[0] * A_WORD + .1, ours_ends + pause)
        else: await self.says(Hesitant(ours_ends, len(own), pause, sentence=spoken(*own, *REST)))
        await self.for_seconds(8)
        return self.outcome(" ".join(own).lower())

    async def says_before(self, own, at, rest_at):
        await self.says(Speaker(spoken(*own), at - .32 * len(own), BEGINS["at once"], .7))
        await self.says(Speaker(spoken(*REST), max(rest_at, self.now()), BEGINS["at once"], .7))

    def outcome(self, own):
        """What became of the user's words. The rest alone is wrong, unless the first ones were a request that voice took."""
        texts = [facts["text"].lower() for what, facts in self.kept if what == "heard"][1:]
        n = next((n for n, text in enumerate(texts) if "mira to" in text or "to stop" in text), None)
        if n is None: return "nothing"
        if own in texts[n]: return "all of it"
        self.assertTrue(any(own in text for text in texts[:n]), texts)
        return "one by one"


WRONG = (), (.5,), (0,), (.99,), (.3, .7)
MIXES = list(itertools.product(REPLIES, (.4, .7, 1), WRONG, OWN, (False, True), PAUSES))


async def one(*mix):
    talk = BesideEcho()
    await talk.asyncSetUp()
    try: return await talk.is_told(*mix)
    finally: await talk.asyncTearDown()


class WordsOfTheUsers(unittest.TestCase):
    def check(self, *mix):
        with self.subTest(mix=mix), in_a_moment(): return asyncio.run(one(*mix))

    def test_are_never_dropped_with_the_echo(self):
        for mix in random.Random(1).sample(MIXES, 40): self.check(*mix)


class Kept(Conversation):
    """Words that voice didn't use wait for what the user says next, and only the user's own do."""
    REPLY = "There are twenty agents. I can see eight so far."

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.replies |= {"agents": self.REPLY, "": "Fine."}

    def heard(self): return [facts["text"] for event, facts in self.kept if event == "heard"]

    async def is_not_taken(self, words, count):
        await self.hear(words, True)
        await self.until(lambda: self.count("not_taken") == count)

    async def is_a_request(self, words, whole):
        before = len(self.heard())
        await self.hear(words, True)
        await self.until(lambda: len(self.heard()) > before)
        self.assertEqual(self.heard()[-1], whole)

    async def test_an_okay_may_begin_a_sentence(self):
        await self.is_not_taken("Okay.", 1)
        await self.is_a_request("Tell Mira to stop.", "Okay. Tell Mira to stop.")

    async def test_but_not_once_voice_has_said_something(self):
        await self.is_not_taken("Okay.", 1)
        self.mode.updates.append("Mira is done.")
        await self.until(lambda: self.count("answered"))
        await self.is_a_request("Tell Mira to stop.", "Tell Mira to stop.")

    async def test_the_rest_of_an_echo_is_no_request_because_a_word_was_kept(self):
        await self.ask("How many agents are there?")
        await self.is_not_taken("there are twenty agents don't", 1)
        await self.is_not_taken("I can see eight", 2)
        await self.is_a_request("Tell Mira to stop.", "Don't tell Mira to stop.")

    async def test_a_no_beside_an_echo_is_the_beginning_of_what_comes_next(self):
        await self.ask("How many agents are there?")
        await self.hear("there are twenty agents no please don't", True)
        await asyncio.sleep(1.5)
        await self.is_a_request("Tell Mira to stop.", "No please don't tell Mira to stop.")

    async def test_our_words_beside_a_lone_no_are_still_ours_after_the_wait(self):
        await self.ask("How many agents are there?")
        await self.hear("there are twenty agents no please don't", True)
        await self.until(lambda: self.mode.hesitated)
        self.mode.since_voice = lambda: 9   # A noise, so that an echo of what voice said would be too late by now.
        await self.until(lambda: len(self.heard()) > 1)
        self.assertEqual((self.heard()[-1], self.mode.hesitated), ("No please don't.", None))

    async def test_a_misheard_word_of_ours_is_not_kept_once_voice_is_heard_going_on(self):
        self.replies["agents"], self.helpers.lasts = "There are twenty agents and I can see eight so far.", 2.0
        await self.hear("How many agents are there?", True)
        await self.until(self.playing)
        await asyncio.sleep(1.4)
        await self.is_not_taken("there are twenty agents and I can sea", 1)
        await self.until(lambda: not self.mode.voice.busy)
        await self.is_not_taken("eight so far", 2)
        await self.until(lambda: self.count("answered"))
        await self.is_a_request("Tell Mira to stop.", "Tell Mira to stop.")

    async def test_a_word_after_an_echo_in_the_middle_of_a_request_belongs_to_it(self):
        """Dory is still thinking about what they said over the last answer."""
        await self.ask("How many agents are there?")
        self.helpers.thinks = 60
        await self.hear("What is new?")
        await self.until(lambda: len(self.heard()) == 2)
        await self.hear("What is new? I can see eight so far don't")
        await self.until(lambda: self.count("not_taken"))
        await self.hear("What is new? I can see eight so far don't tell Mira to stop.", True)
        await self.until(lambda: len(self.heard()) == 3)
        self.assertEqual(self.heard()[-1], "What is new? don't tell Mira to stop.")


if __name__ == "__main__": unittest.main()
