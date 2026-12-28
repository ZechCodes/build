"""What the bridge makes of the start of speech that voice reports, after an update and after lost sound: `python -m unittest test_recovery`."""
import asyncio, base64, time, unittest

import dory_words as D
from began import Talk
from stand_ins import LOUD, SOFT, Conversation, in_a_moment

REFUSED = {"error": "part_not_heard", "hint": "Nothing was changed."}
BLOCK = 40           # Milliseconds in LOUD and in SOFT.
CLEARLY_AFTER = 1000 # Milliseconds after a loss from which the bridge takes speech to have begun without it.


class Bridge:
    """Two rules of Build's bridge. A call is `unprompted` where the user hasn't spoken since the last update, and `incomplete` where a part of
    what they said may have been lost. The page refuses changes in both cases."""

    def __init__(self):
        self.calls, self.updated, self.unprompted = [], False, False
        self.lost_at, self.half_heard, self.told, self.began = None, False, False, None

    def lose(self, at):
        self.lost_at, self.half_heard, self.told = at, self.began is not None, False

    def clean(self, start): return start is not None and start >= self.lost_at + CLEARLY_AFTER

    def to_app(self, m):
        match m["type"]:
            case "input_audio_buffer.speech_started": self.speech(m["audio_start_ms"])
            case "response.output_item.added" if m["item"]["type"] == "message": self.turn()
            case "response.function_call_arguments.done": self.call(m["name"])

    def speech(self, at):
        self.updated = False
        self.began = at if self.began is None else min(self.began, at)
        if self.lost_at is not None: self.half_heard |= not self.clean(at)

    def turn(self):
        began, self.began = self.began, None
        self.unprompted = self.updated
        if self.lost_at is not None and self.clean(began) and (self.told or not self.half_heard): self.lost_at = None

    def call(self, name):
        incomplete = self.lost_at is not None
        self.told |= incomplete
        self.calls.append((name, {why for why, so in (("unprompted", self.unprompted), ("incomplete", incomplete)) if so}))


class Recovery(Conversation):
    """Everything here lasts as long as it does in a real conversation, but on a clock that needn't wait."""

    def run(self, result=None):
        with in_a_moment(): return super().run(result)

    async def asyncSetUp(self):
        self.bridge, self.position, self.next_at = Bridge(), 0, 0
        await super().asyncSetUp()
        for module, name, value in self.before: setattr(module, name, value)
        self.helpers.lengths = {D.MISSED: 5.0, D.HEARD_IN_PART: 3.0, D.MISSED_THE_BEGINNING: 3.8}
        self.replies |= {"Delete": "I've asked.", "An update": 'read("Paper Mill", "messages")', "Tell Paper Mill": 'send("Paper Mill", "Run the tests.")',
                         "Result of": "Fine."}
        self.answers["send_instruction"] = lambda _: REFUSED if "incomplete" in self.sent()[-1] else {"status": "queued", "sent_to": {"agent": "Paper Mill"}}

    async def to_app(self, m):
        self.bridge.to_app(m)
        await super().to_app(m)

    async def sound(self, milliseconds, block=LOUD):
        """No faster than it is spoken."""
        for _ in range(milliseconds // BLOCK):
            await asyncio.sleep(max(0, self.next_at - time.monotonic()))
            self.next_at = time.monotonic() + BLOCK / 1000
            await self.mode.from_app(block)
            self.position += BLOCK

    async def quiet(self, milliseconds): await self.sound(milliseconds, SOFT)

    async def until(self, true, most=20.0):
        """While voice listens to nothing, or asks something, it counts in seconds of sound, so there must be some."""
        end = time.monotonic() + most
        while not true():
            self.assertLess(time.monotonic(), end, (self.notes, self.helpers.spoken))
            if self.running.done(): self.running.result()
            await (self.quiet(BLOCK) if self.mode.hearing.lost or self.mode.voice.playing else asyncio.sleep(.005))

    async def words(self, words):
        """The words arrive, and all that comes of them is waited for."""
        self.helpers.listener(words, True)
        await self.until(lambda: self.count("answered") > self.asked)
        self.asked += 1

    def lose(self):
        self.lost_at = self.position
        self.bridge.lose(self.position)

    async def request(self, before=1600):
        await self.sound(before)
        await self.words("Tell Paper Mill to run the tests.")

    async def goes_on_when_voice_asks(self, words):
        """The user was already talking. Voice waits for the end and asks once more."""
        await self.sound(400)
        self.helpers.listener(words, True)
        await self.until(lambda: self.count("halved"))
        await self.quiet(1400)
        self.assertTrue(self.mode.hearing.lost)
        await self.quiet(600)
        await self.until(lambda: not self.mode.hearing.lost)

    def sent(self): return [why for name, why in self.bridge.calls if name == "send_instruction"]
    def said(self): return [words for words in self.helpers.spoken if words != self.helpers.says_aside]
    def starts(self): return [m["audio_start_ms"] for m in self.app if m["type"] == "input_audio_buffer.speech_started"]


    def slowly(self, seconds):
        """The speech model takes this long for the first sound of a sentence."""
        speak = self.mode.voice.speak
        def slow(text):
            sound = speak(text)
            sound.first = seconds
            return sound
        self.mode.voice.speak = slow


class AfterAnUpdate(Recovery):
    async def update(self):
        self.bridge.updated = True
        await self.mode.from_app({"type": "conversation.item.create", "item": {"type": "message", "content": [{"type": "input_text", "text": "Paper Mill has finished."}]}})
        await self.mode.from_app({"type": "response.create"})
        await self.until(lambda: self.count("answered") > self.asked)
        self.asked += 1

    async def test_its_own_calls_stay_unprompted_and_the_users_next_request_does_not(self):
        await self.update()
        own = [why for name, why in self.bridge.calls if name == "recent_messages"]
        self.assertEqual((own, self.starts()), ([{"unprompted"}], []))
        await self.quiet(2000)
        await self.sound(1200)
        await self.words("Tell Paper Mill to run the tests.")
        self.assertEqual((self.sent(), len(self.starts())), ([set()], 1))


class AfterALoss(Recovery):
    """"Don't tell Paper Mill to run the tests" loses its first word."""

    async def refused_once(self, quiet=1400, before=1600):
        """The first request changes nothing, voice asks for it again, and then it is whole."""
        self.assertEqual((self.sent(), self.said()), ([{"incomplete"}], [D.HEARD_IN_PART]))
        self.assertLess(self.starts()[0], self.lost_at + CLEARLY_AFTER)
        await self.quiet(quiet)
        await self.request(before)
        self.assertEqual(self.sent(), [{"incomplete"}, set()])

    async def test_the_words_that_come_late_do_not_hide_it(self):
        await self.quiet(3000)
        self.lose()
        await self.request()
        await self.refused_once()

    async def test_however_late_the_first_of_them_comes(self):
        await self.quiet(3000)
        self.lose()
        await self.request(4000)
        await self.refused_once()

    async def test_nor_does_a_short_stop_after_the_lost_word(self):
        await self.quiet(3000)
        self.lose()
        await self.sound(120)
        await self.quiet(2400)
        await self.request()
        await self.refused_once()

    async def test_nor_does_a_slow_computer(self):
        await self.quiet(3000)
        self.lose()
        await self.sound(1600)
        await self.quiet(2400)
        self.helpers.behind = 2.9
        await self.words("Tell Paper Mill to run the tests.")
        self.assertEqual(self.sent(), [{"incomplete"}])

    async def test_nor_does_a_microphone_that_is_very_quiet(self):
        await self.quiet(3000)
        self.lose()
        await self.quiet(1600)
        await self.words("Tell Paper Mill to run the tests.")
        await self.refused_once()

    async def test_where_it_is_never_quiet_a_request_is_whole_once_it_was_asked_for_again(self):
        for before in (1600, 4000):
            with self.subTest(before=before):
                await self.sound(8000)
                self.lose()
                await self.request(before)
                self.assertEqual(self.sent()[-1], {"incomplete"})
                await self.sound(4000)
                await self.request()
                self.assertEqual(self.sent()[-1], set())

    async def test_a_click_soon_after_a_loss_costs_one_refusal(self):
        await self.quiet(4000)
        self.lose()
        await self.quiet(400)
        await self.sound(40)
        await self.quiet(800)
        await self.request()
        await self.refused_once()

    async def test_words_that_come_too_soon_to_be_an_answer_are_refused_as_well(self):
        await self.quiet(3000)
        self.lose()
        lengths, self.helpers.lengths = self.helpers.lengths, {}
        await self.request()
        self.helpers.lengths = lengths
        await self.goes_on_when_voice_asks("Tell Paper Mill to run the tests.")
        self.assertEqual((self.sent(), self.said()), ([{"incomplete"}], [D.HEARD_IN_PART] * 2))
        await self.quiet(3000)
        await self.request()
        self.assertEqual(self.sent()[1:], [set()])

    async def test_what_follows_a_refusal_is_lost_until_the_user_was_asked_again(self):
        self.slowly(.2)
        await self.quiet(3000)
        self.lose()
        await self.sound(1600)
        self.helpers.listener("Tell Paper Mill", True)
        await self.until(lambda: self.mode.hearing.lost)
        self.helpers.listener("Tell Paper Mill to run the tests.", True)
        await self.until(lambda: self.count("answered"))
        self.asked += 1
        self.assertEqual((self.sent(), self.said(), self.mode.hearing.text), ([{"incomplete"}], [D.HEARD_IN_PART], ""))
        await self.quiet(1400)
        await self.request()
        self.assertEqual(self.sent()[1:], [set()])

    async def test_a_yes_afterwards_does_not_send_what_was_heard_in_part(self):
        self.replies["Yes"] = "Yes to what?"
        await self.quiet(3000)
        self.lose()
        await self.request()
        await self.quiet(1400)
        await self.sound(800)
        await self.words("Yes, do it.")
        self.assertEqual(self.sent(), [{"incomplete"}])
        self.assertNotIn("run the tests", str(self.helpers.read[-1][-3:]).lower())

    async def test_the_rest_of_a_sentence_that_broke_off_begins_where_that_did(self):
        await self.quiet(4000)
        await self.sound(800)
        self.helpers.listener("Tell Paper Mill to", True)
        await self.quiet(200)
        await self.mode.from_app({"type": "input_audio_buffer.append", "audio": base64.b64encode(bytes(19_200)).decode()})
        await self.until(lambda: self.count("cut_off"))
        self.lose()
        await self.quiet(1200)
        await self.sound(800)
        self.helpers.listener("run the tests.", True)
        await self.until(self.sent)  # The half sentence can be answered as well by now, so an answer alone proves nothing.
        self.assertEqual(self.sent(), [{"incomplete"}])

    async def test_a_loss_in_a_silence_costs_nothing(self):
        await self.quiet(4000)
        self.lose()
        await self.quiet(1600)
        await self.request()
        self.assertEqual(self.sent(), [set()])


class AfterParakeetFellBehind(Recovery):
    """ "Don't" was among the sound that this computer dropped, so the bridge knows of no loss. Voice asks for all of it again."""

    async def fall_behind(self, block=SOFT):
        await self.sound(4000, block)
        await self.sound(320)
        self.helpers.behind = 5.12
        await self.until(lambda: self.count("fell_behind"))
        await self.sound(1600)
        await self.sound(400, block)
        self.helpers.heard, self.helpers.behind = 100, .3
        self.listening = self.helpers.starts

    def late(self, words, ended):
        """What Parakeet makes of sound from before. `Helpers` drops it once it has begun to listen anew."""
        if self.helpers.starts == self.listening: self.helpers.listener(words, ended)

    async def asked_again(self):
        """Until the question can be heard."""
        await self.until(lambda: not self.mode.hearing.lost and any(saying.text == D.MISSED for saying in self.mode.voice.lately))

    async def test_what_was_said_before_voice_asked_does_nothing_however_late_its_words_come(self):
        for ended in (False, True):
            with self.subTest(ended=ended):
                self.notes.clear()
                await self.fall_behind()
                await self.asked_again()
                self.late("Tell Paper Mill to run the tests.", ended)
                await self.until(lambda: not self.mode.voice.busy)
                self.late("Tell Paper Mill to run the tests.", ended)
                await asyncio.sleep(.8)
                self.assertEqual((self.sent(), self.count("request")), ([], 0))
                self.mode.voice.lately.clear()

    async def test_nor_if_they_come_while_the_question_is_being_made(self):
        self.slowly(.4)
        await self.fall_behind()
        await self.until(lambda: D.MISSED in self.helpers.spoken)
        self.late("Tell Paper Mill to run the tests.", True)
        await self.asked_again()
        await asyncio.sleep(.8)
        self.assertEqual((self.sent(), self.count("request"), self.said()), ([], 0, [D.MISSED]))

    async def test_the_request_works_once_it_is_said_again_also_where_it_is_never_quiet(self):
        for block in (SOFT, LOUD):
            with self.subTest(quiet=block is SOFT):
                self.notes.clear()
                self.mode.voice.lately.clear()
                self.asked = 0
                await self.fall_behind(block)
                await self.asked_again()
                await self.sound(2000, block)
                await self.request()
                self.assertEqual(self.sent()[-1:], [set()])
                self.bridge.calls.clear()

    async def test_words_that_were_begun_before_the_question_change_nothing_and_are_asked_for_again(self):
        await self.fall_behind()
        self.mode.hearing.talk = Talk()   # It is certain that nobody has talked since then.
        await self.asked_again()
        await self.goes_on_when_voice_asks("Tell Paper Mill to run the tests.")
        self.assertEqual((self.sent(), self.said()), ([], [D.MISSED] * 2))
        await self.quiet(2600)
        await self.request()
        self.assertEqual(self.sent(), [set()])


class WhileTheUserTalks(Recovery):
    """Voice is about to ask for all of it again when the user begins to speak. The question would cut their sentence in two, and what is left
    of "don't tell Paper Mill to run the tests" is the opposite."""

    async def live(self, milliseconds, block=LOUD, words=()):
        """Sound as it comes. `words`: what Parakeet writes, and after how many milliseconds. It writes nothing that it was given before it began again."""
        words, starts = dict(words), self.helpers.starts
        for at in range(0, milliseconds, BLOCK):
            await self.sound(BLOCK, block)
            self.helpers.heard += 960
            if at in words and self.helpers.starts == starts: self.helpers.listener(*words[at])

    async def about_to_ask(self, block=SOFT):
        """What was said is lost, and the question has no sound yet."""
        self.slowly(.6)
        await self.quiet(4800)
        await self.sound(320)
        self.helpers.behind = 5.12
        await self.until(lambda: self.count("fell_behind"))
        self.helpers.heard = 1
        while D.MISSED not in self.helpers.spoken: await self.live(BLOCK, block)

    def asked_again(self): return any(saying.text == D.MISSED for saying in self.mode.voice.lately)

    async def crosses(self, talks, words):
        await self.about_to_ask()
        await self.live(talks, words=words)
        self.assertFalse(self.asked_again(), "Voice speaks while the user does.")
        self.assertEqual(self.helpers.starts, 1)
        await self.live(2000, SOFT)
        self.assertEqual((self.sent(), self.count("request"), self.asked_again(), self.said()), ([], 0, True, [D.MISSED]))
        while self.mode.voice.busy: await self.live(BLOCK, SOFT)
        await self.live(2600, words={1000: ("Tell Paper Mill", False), 1600: ("Tell Paper Mill to run the tests.", True)})
        await self.live(2000, SOFT)
        await self.until(self.sent)
        self.assertEqual(self.sent(), [set()], "The repeat is whole.")

    async def test_a_sentence_that_voice_has_words_of_is_not_cut(self): await self.crosses(2400, {320: ("don't", False), 1320: ("don't tell", False), 2000: ("don't tell Paper Mill to run the tests.", False)})
    async def test_nor_with_words_that_are_final(self): await self.crosses(2400, {320: ("don't", True), 1360: ("tell", True), 2000: ("Paper Mill to run the tests.", True)})
    async def test_nor_one_that_has_no_words_yet(self): await self.crosses(2400, {920: ("don't tell", False), 2000: ("don't tell Paper Mill to run the tests.", True)})

    async def test_words_soon_after_the_question_may_belong_to_what_was_said_before(self):
        """A voice that is no louder than the room is noticed by its words, which hardly ever come 2.5 seconds after it."""
        for block, begins, first, new in ((LOUD, 960, 1720, False), (LOUD, 1080, 1840, True), (LOUD, 1080, 1400, True), (LOUD, 1080, 1200, False), (SOFT, 0, 2440, False), (SOFT, 0, 2560, True)):
            with self.subTest(block=block is LOUD, begins=begins, first=first):
                self.notes.clear()
                self.bridge.calls.clear()
                await self.quiet(4000)
                self.mode.repeat = D.MISSED, None
                self.mode.hearing.ask_again()
                await self.quiet(begins)
                await self.live(4000 - begins, block, {first - begins: ("Tell Paper Mill to run the tests.", True)})
                await self.live(4000, SOFT)
                self.assertEqual((self.sent(), self.count("halved")), ([set()], 0) if new else ([], 1))

    async def test_our_own_voice_in_the_microphone_does_not_make_voice_ask_over_and_over(self):
        """It is heard as soon as the question begins, and somebody answers at once."""
        await self.about_to_ask()
        while not self.asked_again(): await self.live(BLOCK, SOFT)
        await self.live(320, SOFT)
        await self.live(4800, words={1000: ("Sorry, this computer is busy and I couldn't keep up,", False), 3000: ("Sorry, this computer is busy and I couldn't keep up, so I missed that.", True),
                                     4400: ("Please say it again.", True)})
        await self.live(400, SOFT)
        await self.live(2400, words={760: ("Tell Paper Mill", False), 1900: ("Tell Paper Mill to run the tests.", True)})
        await self.live(3000, SOFT)
        self.assertEqual((self.sent(), self.said().count(D.MISSED)), ([set()], 1))

    async def test_nor_when_it_goes_on_after_a_word_of_the_users(self):
        await self.about_to_ask()
        self.helpers.lasts = 5.0
        while not self.asked_again(): await self.live(BLOCK, SOFT)
        await self.live(2600, words={1600: ("Sorry, this computer is busy don't", True), 2200: ("and I", True)})
        await self.live(1000, SOFT)
        self.assertEqual((self.count("not_taken"), self.count("halved"), self.count("request")), (2, 0, 0))

    async def noise(self, block):
        await self.about_to_ask(block)
        await self.live(1400, block)
        self.assertEqual((self.asked_again(), self.said()), (True, [D.MISSED]))

    async def test_steady_noise_does_not_keep_voice_silent(self): await self.noise(LOUD)


if __name__ == "__main__": unittest.main()
