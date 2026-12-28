"""Some of what the user said was lost, so voice asks for all of it again.

It never asks while they talk: the question would cut what they say in two, and the rest of "don't send it" would be a request of its own. But
whether they talk is a guess. Where it was certainly quiet when voice asked, `began.py` tells what is new. Everywhere else a wrong guess
must do no harm, so nothing is listened to until the question is over and the words have paused. All that is written after such a pause was
heard from its beginning.
"""
import asyncio

import dory_words as D
import hearing as H
from began import LATEST

TICK = .04
LAST_WORD = 1.0   # Seconds after the question in which words may still come that were said before its end.
ENDLESS = 20.0    # Seconds after which voice asks (again), although words keep coming: a television never lets the recogniser end a text.
CUT = H.QUIET + LATEST   # Seconds after the question began until there are words of a sentence that it cut in two, also if the user stopped there for a moment.


class AsksAgain:
    """The part of a conversation that asks for all of it again."""

    def begin_asking_again(self):
        self.repeat = None     # What the user is told, and the request that it belongs to.
        self.question = None   # That, while it is said and nothing is listened to.
        self.over_at = None    # When it was over, in seconds of sound.
        self.waits_until = 0   # When voice asks at the latest.

    def ask_for_it(self, text, r=None):
        """What the user is saying, and all that they say until voice has asked for it, isn't used."""
        self.repeat, self.waits_until = (text, r), self.hearing.place + ENDLESS
        self.hearing.lose()
        self.question = None

    def missed(self, seconds):
        """Parakeet was too far behind, so what was said in the last seconds isn't heard, and what it belongs to is dropped."""
        text, lost = self.hearing.text, self.hearing.missed(seconds)
        self.note("fell_behind", seconds=round(seconds, 1), dropped=lost)
        if not lost: return
        self.throw_away(text, "fell_behind")
        self.ask_for_it(D.MISSED)
        self.held, r = "", self.current
        if r: r.not_all_heard = True
        if r and r.open: self.drop(r)

    def see_to_question(self):
        """Nothing is listened to. If the question was cut short, it doesn't count."""
        if self.question and self.question.out is None: self.hear_it_out()
        else: self.ask_for_repeat()

    def ask_for_repeat(self):
        def may_not(): return self.lag.lost_at or self.hearing.talking() and self.hearing.place < self.waits_until
        async def hold():
            while may_not(): await asyncio.sleep(TICK)
            certain = self.hearing.ask_again(in_time=self.hearing.place < self.waits_until)
            self.question, self.over_at = None if certain else saying, None
            self.note("asked_again", certain=certain)
        if may_not() or self.voice.busy: return
        text, r = self.repeat
        saying = self.voice.say(text, first=lambda at: r and self.sounded(r, at), hold=hold)

    def hear_it_out(self):
        """Somebody may have been talking when the question began. Those who stopped before its end have heard it. The others are asked once more.
        What they say after a pause may still be the rest of a sentence, and is so for sure if the recogniser goes on with the same text."""
        if self.voice.playing or not self.question.whole: return
        place, last, asked = self.hearing.place, self.hearing.dropped_at, self.hearing.began.asked[1]
        self.over_at = self.over_at or place
        if place >= self.over_at + ENDLESS: return self.ask_now()
        if self.hearing.unused or place < max(last + H.GOES_ON, asked + CUT): return
        self.question = None
        if last <= self.over_at + LAST_WORD: self.hearing.listen()

    def ask_now(self):
        """The words don't end. All of them are dropped, and the recogniser begins afresh."""
        self.ask_for_it(*self.repeat)
        self.waits_until = self.hearing.place

    def not_the_question(self, words):
        """What the user may be saying while nothing is listened to: not our own voice, coming back. Any word in it that is different may be theirs."""
        said = self.question and self.question.text
        ours = said and (self.echo.is_it(words, said) or self.echo.may_be_one(words, said))
        return self.echo.different(words, said) if ours else words

    def is_halved(self, text):
        """May this be the rest of something that the user was saying when voice asked again? Our own voice comes back as soon as that."""
        text = self.hearing.only_new(text)
        if not text or not self.hearing.halved or self.is_echo(text): return False
        return self.hearing.paused() or not self.voice.playing or not self.echo.may_be_one(text, self.voice.maybe_said())

    def ask_once_more(self, text):
        """All that they say until their next pause is dropped, and then voice asks for it once more."""
        repeat = self.repeat if self.hearing.began.halved else (D.MISSED_THE_BEGINNING, None)
        self.note("halved", words=len(text.split()))
        self.throw_away(text, "halved")
        self.ask_for_it(*repeat)
        if self.voice.playing: self.interrupt()
