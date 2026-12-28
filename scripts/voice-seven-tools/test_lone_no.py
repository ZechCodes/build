"""Somebody says "don't" and hesitates before the rest: `python -m unittest test_lone_no`.

What is left of "don't... tell Paper Mill to run the tests" is the opposite. In these tests Dory does whatever the words ask for.
"""
import asyncio, itertools, unittest

import lone_no as N
from build_side import folded
from stand_ins import in_a_moment
from test_crossing import BEGINS, REPEAT, SENTENCE, Crossing, Speaker

PAUSES = [n / 5 for n in range(20)]          # Up to 3.8 seconds.
RESTS = 3                                    # After so many seconds of silence the recogniser ends its text.
NOTHING, A_QUESTION, A_MESSAGE = "nothing", "a question", "a message that waits for approval"
ANNOUNCED, A_THOUGHT, A_LOOKUP = "a message that voice is talking about", "a request that Dory is thinking about", "a lookup that voice is talking about"
HESITATES = ("don't", .32), ("uh", .2)
MARKED = ("don't.", .32),                    # The recogniser takes the pause for the end of a sentence.
SENDS = 'send("Paper Mill", "Run the tests.")'
ASKS = "Shall I open the next page?"


class Hesitates(Crossing):
    writes = .7          # Seconds from the beginning of a word until it is written.

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.speakers, self.quiet_since = [], 0
        self.replies.clear()
        self.replies |= {"on't tell": "Alright.", "ever tell": "Alright.", "o not tell": "Alright.", "Tell Paper Mill to paint": 'send("Paper Mill", "Paint.")',
                         "tell Paper Mill": SENDS, "Tell Paper Mill": SENDS, "What is new": ASKS, "Result of": "Fine.", "": "Okay."}

    async def block(self, speaker=None):
        """The recogniser ends its text after a silence, and begins the next one with a capital letter."""
        if speaker and speaker not in self.speakers: self.speakers.append(speaker)
        await self.sounds(speaker)
        words = " ".join(word for one in self.speakers for word, begin, _ in one.words if self.since <= begin <= self.now() - self.writes)
        ends = max((end for one in self.speakers for _, _, end in one.words if end <= self.now()), default=0)
        ended = bool(words) and self.now() - max(ends, self.since) >= RESTS and not (speaker and speaker.level(self.now()))
        if words != self.written or ended:
            self.written = words
            self.helpers.listener(words[:1].upper() + words[1:], ended)
        if ended: self.written, self.since = "", self.now() - .2

    async def for_seconds(self, seconds):
        for _ in range(round(seconds / .04)): await self.block()

    async def tells(self, words):
        """An earlier request, and what voice says about it."""
        await self.says(Speaker([(word, .3) for word in words.split()], self.now(), BEGINS["at once"], .7))
        await self.for_seconds(5)

    async def before_it(self, what):
        await self.for_seconds(4)
        if what == A_QUESTION: await self.tells("what is new")
        if what in (ANNOUNCED, A_LOOKUP): self.helpers.lengths[self.helpers.says_aside] = 20
        if what in (A_MESSAGE, ANNOUNCED):
            self.answers["send_instruction"] = lambda message: None if "aint" in str(message) else {"status": "queued", "sent_to": {"agent": "Paper Mill"}}
            await self.tells("tell Paper Mill to paint the fence")
            self.assertEqual([call.name for call in self.mode.memory.pending()], ["send_message"])
        if what == A_LOOKUP:
            self.replies["What is new"], self.answers["status"] = 'read("agents")', lambda _: None
            await self.tells("what is new")
        if what in (ANNOUNCED, A_LOOKUP): self.assertTrue(self.playing())
        if what == A_THOUGHT:
            thinks, self.helpers.thinks = self.helpers.thinks, 6
            await self.says(Speaker([(word, .3) for word in "tell Paper Mill to paint the fence".split()], self.now(), BEGINS["at once"], .7))
            await self.for_seconds(1.6)
            self.helpers.thinks = thinks
            self.assertEqual((self.requests()[-1:], self.mode.current.working, self.changes()), (["Tell Paper Mill to paint the fence."], True, []))
        self.earlier = len(self.changes()), self.count("first_sound")

    async def hesitates(self, what, first, pause):
        await self.before_it(what)
        no = Speaker(first, self.now(), BEGINS["at once"], .7)
        rest = Speaker(REPEAT, no.ends + max(pause, .08), BEGINS["at once"], .7)
        while self.now() < rest.begins: await self.block(no)
        self.replied = self.count("first_sound") > self.earlier[1]
        await self.says(rest)
        await self.for_seconds(12)

    def sent_now(self): return self.changes()[self.earlier[0]:]
    def requests(self): return [facts["text"] for what, facts in self.kept if what == "heard"]
    def is_one(self): return any("don't tell paper mill to run the tests" in folded(words).replace(" uh", "").replace("don't.", "don't") for words in self.requests())


def one(kind, body, **how):
    async def talk():
        conversation = kind()
        for name, value in how.items(): setattr(conversation, name, value)
        await conversation.asyncSetUp()
        try: return await body(conversation)
        finally: await conversation.asyncTearDown()
    with in_a_moment(): return asyncio.run(talk())


class Told(unittest.TestCase):
    def each(self, what, takes=(.7, 1.2), thinks=(.01, .8), firsts=(MARKED, HESITATES)):
        for pause, takes, thinks, first in itertools.product(PAUSES, takes, thinks, firsts):
            async def body(it):
                it.helpers.thinks = thinks
                await it.hesitates(what, first, pause)
                self.check(it)
            with self.subTest(what=what, pause=pause, takes=takes, thinks=thinks, first=len(first)): one(Hesitates, body, writes=takes)

    def check(self, it):
        """Once voice has answered the "don't", what the user begins after that is a new request."""
        if it.replied: return
        self.assertEqual(it.sent_now(), [], it.requests())
        self.assertTrue(it.is_one(), it.requests())


class WithNothingToAnswer(Told):
    def test_it_is_the_beginning_of_the_request(self): self.each(NOTHING, takes=(.7,), thinks=(.01,))
    def test_also_when_all_is_slow(self): self.each(NOTHING, takes=(1.2,), thinks=(.8,), firsts=(HESITATES,))

    def check(self, it):
        self.assertFalse(it.replied)
        super().check(it)


class WithSomethingToAnswer(Told):
    def test_a_question(self): self.each(A_QUESTION, thinks=(.01,), firsts=(MARKED,))
    def test_a_question_when_dory_is_slow(self): self.each(A_QUESTION, takes=(1.2,), thinks=(.8,))
    def test_a_message(self): self.each(A_MESSAGE, takes=(1.2,), thinks=(.8,))

    def test_a_message_that_is_announced(self): self.each(ANNOUNCED, takes=(1.2,), thinks=(.8,), firsts=(MARKED,))
    def test_a_thought(self): self.each(A_THOUGHT, takes=(1.2,), thinks=(.8,), firsts=(MARKED,))

    def test_it_is_dealt_with_at_once(self):
        for what in (A_QUESTION, A_MESSAGE, ANNOUNCED, A_THOUGHT):
            async def body(it):
                await it.before_it(what)
                await it.says(Speaker(SENTENCE[:1], it.now(), BEGINS["at once"], .7))
                begun = it.now()
                await it.until_quiet(lambda: it.count("first_sound") > it.earlier[1])
                self.assertLess(it.now() - begun, 2)
            for owns in (False, True):
                with self.subTest(what, owns=owns): one(Hesitates, body, owns=owns)

    def test_what_follows_the_answer_is_a_request_of_its_own(self):
        async def body(it):
            await it.hesitates(A_QUESTION, SENTENCE[:1], 3)
            self.assertTrue(it.replied)
            self.assertEqual((it.sent_now(), it.requests()[-1]), (["send_instruction"], "Tell Paper Mill to run the tests."))
        one(Hesitates, body)


class Alone(unittest.TestCase):
    def says(self, words, what=NOTHING):
        """Seconds until the request begins and until voice says something, counted from the last word that is written."""
        async def body(it):
            await it.before_it(what)
            requests = it.count("request")
            await it.says(Speaker([(word, .16) for word in words.split()], it.now(), BEGINS["at once"], .7))
            begun = it.now()
            await it.until_quiet(lambda: it.count("request") > requests)
            asked = it.now() - begun
            await it.until_quiet(lambda: it.count("first_sound") > it.earlier[1])
            await it.for_seconds(8)
            self.assertEqual(it.count("request"), requests + 1)
            return asked, it.requests()[-1]
        return one(Hesitates, body)

    def test_it_gets_an_answer(self):
        for words in ("don't", "never", "do not", "no don't", "please don't", "okay don't", "don't please"):
            with self.subTest(words):
                asked, request = self.says(words)
                self.assertEqual(folded(request).strip("."), words)
                self.assertTrue(3 < asked < 4.5, asked)

    def test_a_lookup_is_nothing_that_it_answers(self): self.assertTrue(3 < self.says("don't", A_LOOKUP)[0] < 4.5)

    def test_other_words_wait_for_nothing(self):
        for words in ("no", "stop", "cancel", "wait", "never mind", "don't do that"):
            with self.subTest(words): self.assertLess(self.says(words)[0], 1.2)

    def test_it_stops_voice_at_once(self):
        async def body(it):
            it.replies["What is new"] = "Mira is done with the landing page."
            it.helpers.lengths["Mira is done with the landing page."] = 9
            await it.for_seconds(4)
            await it.says(Speaker([(word, .3) for word in ("what", "is", "new")], it.now(), BEGINS["at once"], .7))
            await it.until_quiet(it.playing)
            await it.for_seconds(1.5)
            speaker = Speaker(SENTENCE[:1], it.now(), BEGINS["at once"], .7)
            while it.now() < speaker.begins + 1.4: await it.block(speaker)
            self.assertFalse(it.playing())
            self.assertEqual(it.count("interrupted"), 1)
        one(Hesitates, body)


class Words(unittest.TestCase):
    def test_which_are_only_a_no(self):
        for words in ("Don't.", "do not", "Never!", "No, don't.", "Okay, please don't.", "Don't, uh", "don't don't", "don\u2019t"):
            with self.subTest(words): self.assertTrue(N.is_lone(words))
        for words in ("", "No.", "Stop.", "Wait.", "Cancel.", "Never mind.", "Do.", "Please.", "Don't stop.", "Don't do that.", "Not.", "I don't"):
            with self.subTest(words): self.assertFalse(N.is_lone(words))

    def test_the_end_mark_after_it_is_the_recognisers(self):
        for words, whole in (("Don't. Tell Mira to stop.", "Don't tell Mira to stop."), ("No, don't. Uh, send it.", "No, don't Uh send it."), ("Never. Delete it.", "Never delete it."),
                             ("Do not, tell Mira.", "Do not tell Mira."), ("don't tell Mira", "don't tell Mira"), ("Don't.", "Don't."), ("Don't Tell Mira.", "Don't tell Mira."), ("Don't. Mira is busy.", "Don't Mira is busy."), ("What's new? Don't. Tell Mira.", "What's new? Don't. Tell Mira.")):
            with self.subTest(words): self.assertEqual(N.joined(words, {"Mira"}), whole)

    def test_what_begins_anew_stays_apart(self):
        for words in ("Don't. Stop.", "Don't. Wait.", "Don't. What is new?", "Don't. I'll do it.", "Don't. Never mind.", "No. Tell Mira to stop."):
            with self.subTest(words): self.assertEqual(N.joined(words), words)


if __name__ == "__main__": unittest.main()
