"""Somebody says "don't" and hesitates before the rest: `python -m unittest test_lone_no`.

What is left of "don't... tell Paper Mill to run the tests" is the opposite. In these tests Dory does whatever the words ask for.
"""
import asyncio, base64, collections, itertools, time, types, unittest
from unittest import mock

import dory_words as D
import lone_no as N
from began import Burst
from build_side import folded
from dory_mode import DoryMode, Request
from hearing import Hearing
from stand_ins import in_a_moment
from test_crossing import BEGINS, NOISE, REPEAT, SENTENCE, Crossing, Speaker
from test_recovery import BLOCK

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
    begins = "at once"   # How the rest of the sentence begins.
    late = 0             # Seconds of sound that the network holds back, once, and then delivers all at once.

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.speakers, self.held = [], []
        self.replies.clear()
        self.replies |= {"on't tell": "Alright.", "ever tell": "Alright.", "o not tell": "Alright.", "Tell Paper Mill to paint": 'send("Paper Mill", "Paint.")',
                         "tell Paper Mill": SENDS, "Tell Paper Mill": SENDS, "What is new": ASKS, "Result of": "Fine.", "": "Okay."}

    async def block(self, speaker=None):
        """The recogniser ends its text after a silence, and begins the next one with a capital letter."""
        if speaker and speaker not in self.speakers: self.speakers.append(speaker)
        await self.sounds(speaker)
        if self.held: return
        now = self.reached()
        words = " ".join(word for one in self.speakers for word, begin, _ in one.words if self.since <= begin and self.is_written(begin, now))
        ends = max((end for one in self.speakers for _, _, end in one.words if end <= now), default=0)
        ended = bool(words) and now - max(ends, self.since) >= RESTS and not (speaker and speaker.level(now))
        if words != self.written or ended:
            self.written = words
            self.helpers.listener(words[:1].upper() + words[1:], ended)
        if ended: self.written, self.since = "", min([begin for one in self.speakers for _, begin, _ in one.words if not self.is_written(begin, now)] + [now - .2])

    def is_written(self, begins, now): return begins <= now - self.writes

    def reached(self):
        """Up to where the recogniser has the sound."""
        return self.now()

    async def sound(self, milliseconds, block):
        if not self.late: return await super().sound(milliseconds, block)
        self.held.append(base64.b64decode(block["audio"]))
        await asyncio.sleep(max(0, self.next_at - time.monotonic()))
        self.next_at = time.monotonic() + BLOCK / 1000
        self.position += BLOCK
        if len(self.held) * BLOCK < 1000 * self.late: return
        block, self.held, self.late = dict(block, audio=base64.b64encode(b"".join(self.held)).decode()), [], 0
        await self.mode.from_app(block)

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
        rest = Speaker(REPEAT, no.ends + max(pause, .08), BEGINS[self.begins], .7)
        while self.now() < rest.begins: await self.block(no)
        self.replied = self.count("first_sound") > self.earlier[1]
        await self.says(rest)
        await self.for_seconds(12)

    def sent_now(self): return self.changes()[self.earlier[0]:]
    def requests(self): return [facts["text"] for what, facts in self.kept if what == "heard"]
    def asked_again(self): return sum(what == "said" and facts["text"] == D.MISSED_THE_BEGINNING for what, facts in self.kept)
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


def moments(most, step): return [round(n * step, 2) for n in range(round(most / step) + 1)]


class AroundTheAnswer(unittest.TestCase):
    """The user goes on just before or just after voice has answered the "don't", and the words may come much later than the sound."""

    def outcome(self, pause, writes=.7, **how):
        """`sent`: without the "don't"."""
        async def body(it):
            await it.hesitates(A_QUESTION, SENTENCE[:1], pause)
            found = "sent" if it.sent_now() else "one" if it.is_one() else "asked" if it.asked_again() else "nothing"
            return it.replied, found
        return one(Hesitates, body, writes=writes, **how)

    def sweep(self, pauses, delays, kinds=("one", "asked", "nothing"), **how):
        """What had begun before the answer is never sent as if it were a request of its own. Returns what became of the rest. `nothing`: the
        recogniser of these tests ended its text in the middle of the words, so that none of the pieces asks for anything."""
        after = collections.Counter()
        for pause, writes in itertools.product(pauses, delays):
            replied, found = self.outcome(pause, writes, **how)
            if replied: after[found] += 1
            else:
                with self.subTest(pause=pause, writes=writes, **how): self.assertIn(found, kinds)
        return after

    def test_what_had_begun_before_it_is_the_rest(self): self.assertEqual(self.outcome(2.4, 1.92), (False, "one"))
    def test_however_late_the_words_are(self): self.sweep(moments(3, .5), (.8, 1.6, 2.4), kinds=["one"])
    def test_or_too_soon_after_the_voice(self): self.sweep(moments(3, .5), [0, .3])
    def test_in_steady_noise(self): self.sweep(moments(3, .5), (.8, 1.6), room=NOISE)
    def test_when_the_rest_begins_softly(self): self.sweep((.8, 1.4, 2), (.7, 2.4), begins="slowly")
    def test_or_with_a_soft_word_in_noise(self): self.sweep((.8, 1.4, 2), (.7, 2.4), begins="with a soft word", room=NOISE)

    def test_what_begins_after_it_is_a_request_of_its_own(self):
        """Voice answers about 1.5 s after the "don't". Nemotron writes a word .3 to .8 s after it began, so sometimes before it has ended."""
        self.assertEqual(set(self.sweep(moments(5, .5)[5:], (.28, .48, .7, .9))), {"sent"})

    def test_but_nobody_begins_one_because_of_it_at_once(self):
        """The later the "don't" is written, the later voice answers: here about .7 and .3 s before the user goes on."""
        self.assertEqual([self.outcome(2, writes) for writes in (.28, .7)], [(True, "sent"), (True, "asked")])

    def test_in_noise_voice_asks_for_that_again_for_a_while(self):
        """A voice from before the answer may be hidden there."""
        self.assertEqual([self.outcome(pause, room=NOISE) for pause in (3, 5.5)], [(True, "asked"), (True, "sent")])

    def test_all_of_it_said_again_is_carried_out(self):
        """Voice doesn't ask a second time."""
        async def says_again(it, first, after):
            await it.before_it(A_QUESTION)
            await it.says(Speaker(SENTENCE[:1], it.now(), BEGINS["at once"], .7))
            await it.for_seconds(2.5)
            await it.says(Speaker(REPEAT, it.now(), BEGINS["at once"], .7))
            while not it.asked_again() or it.playing(): await it.block()
            await it.for_seconds(after)
            await it.says(Speaker((*first, *REPEAT), it.now(), BEGINS["at once"], .7))
            await it.for_seconds(8)
            self.assertEqual((it.sent_now(), it.is_one(), it.asked_again()), ([], True, 1) if first else (["send_instruction"], False, 1))
        for first, after in itertools.product(((), SENTENCE[:1]), (0, .4, 1, 3)):
            with self.subTest(first=first, after=after): one(Hesitates, lambda it: says_again(it, first, after), room=NOISE)

    def test_sound_that_comes_late_may_be_either(self):
        """The user goes on before the answer, but the network brings that only after it, or no more than its first moment."""
        async def body(it, pause, found):
            await it.before_it(A_QUESTION)
            await it.says(Speaker(SENTENCE[:1], it.now(), BEGINS["at once"], .7))
            it.late = 1.6
            await it.for_seconds(pause)
            await it.says(Speaker(REPEAT, it.now(), BEGINS["at once"], .7))
            await it.for_seconds(8)
            self.assertEqual((it.sent_now(), it.asked_again(), it.is_one()), found)
        for pause, found in {0: ([], 0, True), .3: ([], 1, False), .6: ([], 1, False)}.items():
            with self.subTest(pause=pause): one(Hesitates, lambda it: body(it, pause, found))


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


class Belongs(unittest.TestCase):
    """A "don't" was said from 1.0 to 1.3 seconds and written at 1.8; voice answers at 4."""

    def verdict(self, *bursts, at, answered=4.0, late=None, under_way=(0, 0), noisy=(), hides=False, no=(1.0, 1.3), words="don't"):
        """`bursts`: when there were other sounds. `at`: when the first words come. `noisy`: "then", when voice answers, or "now".
        `late`: how far the sound was .1 s after the answer. `under_way`: seconds of sound that hadn't come yet at the answer, as far as
        is known then, and as far as is known when the words come."""
        talk = mock.Mock(bursts=[Burst(*burst) for burst in (no, *bursts)], certain="then" not in noisy, hides=lambda _: hides)
        with mock.patch.object(N.time, "monotonic", return_value=50.0) as clock:
            arrival = mock.Mock(lead=7)
            arrival.late.return_value = under_way[0]
            kept = N.Kept(words, talk, arrival, 0, 1.8, 1.9)
            if answered: kept.answered(answered, 50)
            arrival.late.return_value = under_way[1]
            if late:
                clock.return_value += .1
                kept.came_late(late)
        talk.certain = "now" not in noisy
        return kept.what_is(at)

    def test_what_is_written_before_the_answer_is_the_rest(self): self.assertEqual(self.verdict(at=3.9), N.REST)
    def test_and_what_had_begun_before_it_however_late_it_is_written(self): self.assertEqual(self.verdict((3.8, 7.0), at=6.5), N.REST)
    def test_a_voice_that_rises_after_it_begins_a_request(self): self.assertEqual(self.verdict((5.0, 6.0), at=5.8), N.NEW)
    def test_words_without_a_voice_may_be_either(self): self.assertEqual(self.verdict(at=5.8), N.UNCLEAR)
    def test_or_too_soon_after_it(self): self.assertEqual(self.verdict((5.0, 6.0), at=5.1), N.UNCLEAR)
    def test_or_when_it_rose_with_the_answer(self): self.assertEqual(self.verdict((4.1, 6.0), at=5.8), N.UNCLEAR)
    def test_or_sooner_than_somebody_can_have_heard_it(self):
        self.assertEqual([self.verdict((begins, 6.0), at=5.8) for begins in (4.55, 4.65)], [N.UNCLEAR, N.NEW])

    def test_or_when_there_was_one_before_and_after(self): self.assertEqual(self.verdict((3.0, 3.4), (5.0, 6.0), at=5.8), N.UNCLEAR)
    def test_or_when_the_dont_was_two_sounds(self): self.assertEqual(self.verdict((.2, .5), (5.0, 6.0), at=5.8), N.UNCLEAR)
    def test_the_dont_may_be_written_before_its_sound_ends(self):
        self.assertEqual([self.verdict((5.0, 6.0), at=5.3, no=(1.5, ends)) for ends in (2.0, 2.05)], [N.NEW, N.UNCLEAR])

    def test_a_sound_that_began_as_the_dont_was_written_is_the_next_word(self):
        self.assertEqual([self.verdict((5.0, 6.0), at=5.8, no=(begins, 1.95)) for begins in (1.5, 1.7)], [N.NEW, N.UNCLEAR])

    def test_a_longer_sound_was_more_than_a_dont(self):
        """As in "don't tell... Paper Mill", when both words are written late."""
        for words, longest in (("Don't.", .6), ("Do not.", .6), ("No, please don't.", 1.1)):
            with self.subTest(words): self.assertEqual([self.verdict((5.0, 6.0), at=5.8, no=(.6, .6 + lasts), words=words) for lasts in (longest - .02, longest + .02)], [N.NEW, N.UNCLEAR])

    def test_or_in_noise(self): self.assertEqual([self.verdict((5.0, 6.0), at=5.8, noisy=[when]) for when in ("then", "now")], [N.UNCLEAR] * 2)
    def test_or_in_sound_that_may_have_been_on_its_way(self):
        """At most as much as came too much since, or as had come sooner at another time."""
        for how in {"late": 4.5}, {"under_way": (.4, 0)}, {"under_way": (0, .4)}:
            with self.subTest(how): self.assertEqual([self.verdict((begins, 6.0), at=5.8, **how) for begins in (4.95, 5.05)], [N.UNCLEAR, N.NEW])

    def test_also_when_the_words_come_much_later(self):
        """A sound that began at 4.3 may have words until 8.8. Later ones are from another."""
        self.assertEqual([self.verdict((4.3, 9.0), at=at) for at in (8.2, 9.05, 9.15)], [N.UNCLEAR, N.UNCLEAR, N.NEW])
        self.assertEqual([self.verdict((4.3, 9.0), at=9.15, under_way=(way, way)) for way in (0, .4)], [N.NEW, N.UNCLEAR])

    def test_and_when_the_user_pauses_after_the_first_of_them(self):
        self.assertEqual([self.verdict((3.95, 4.2), (4.7, 7.0), at=at) for at in (8.2, 8.45, 8.55)], [N.UNCLEAR, N.UNCLEAR, N.NEW])

    def test_a_loud_room_shows_a_voice_later(self):
        self.assertEqual([self.verdict((begins, 7.0), at=6.8, hides=True) for begins in (4.5, 5.5)], [N.UNCLEAR, N.NEW])

    def test_our_own_voice_is_no_word_of_theirs(self):
        self.assertEqual([self.verdict((1.5, ends, True), (5.0, 6.0), at=5.8) for ends in (2.2, 2.6)], [N.NEW, N.UNCLEAR])

    def test_a_while_after_the_answer_only_a_voice_from_before_it_counts(self):
        self.assertEqual([self.verdict(at=8.6), self.verdict((3.0, 9.0), at=8.6), self.verdict((3.0, 3.4), (7.0, 9.0), at=8.6)], [N.NEW, N.UNCLEAR, N.NEW])

    def test_without_an_answer_it_is_kept_for_a_few_seconds(self):
        self.assertEqual([self.verdict((begins, 9.0), at=begins + .8, answered=None) for begins in (4.0, 6.5)], [N.REST, N.NEW])


class Closed(unittest.TestCase):
    def test_words_that_came_just_before_the_answer_belong_to_it_with_the_dont(self):
        hearing, request = Hearing(mock.Mock(behind=0, span=0)), Request("Don't.", "Don't.", own="Don't.")
        for words in ("Don't.", "Don't. Tell Mira"): hearing.on_words(words, False)
        DoryMode.close_request(types.SimpleNamespace(hearing=hearing), request)
        hearing.on_words("Don't. Tell Mira to stop.", True)
        self.assertEqual(hearing.text, "Don't. Tell Mira to stop.")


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
