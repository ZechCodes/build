"""What waits for the user's approval stays there after a noise. Only their words take it back, and then voice knows how it ended."""
import asyncio, unittest
from unittest import mock

import carry_on as C
import line
from stand_ins import LOUD, SOFT, TOOLS, Conversation

SENT = {"status": "queued", "sent_to": {"agent": "Paper Mill"}}
TELL = "Tell Paper Mill to run the tests."


class Approval(Conversation):
    owns = True

    async def asyncSetUp(self):
        await super().asyncSetUp()
        for module, name, value in ((C, "WAIT", .15), (line, "SETTLES", .2)):
            patch = mock.patch.object(module, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.answers["send_instruction"] = None   # It waits on the screen until the user presses a button.
        self.replies |= {"Paper Mill to run": 'send("Paper Mill", "Run the tests.")', "What projects": "You have five projects: Pear, Plum, Quince, Cherry and Fig.",
                         "Tell me about yourself": "I look things up, and I pass messages on."}

    def on_screen(self): return [call for call in self.pending if call not in self.withdrawn]
    async def press(self, answer=SENT): await self.answer(self.on_screen()[-1], answer)

    async def shown(self, words=TELL):
        """The message waits for approval, and voice says so."""
        self.helpers.lasts = 1.0
        before = len(self.changes())
        await self.hear(words, True)
        await self.until(lambda: len(self.changes()) > before)
        await self.until(self.playing)

    async def quiet(self):
        await self.until(lambda: not self.mode.voice.busy)

    async def noise(self):
        for _ in range(2): await self.mode.from_app(LOUD)
        await self.mode.from_app({"type": "conversation.item.truncate", "item_id": f"dory-says-{self.last}", "content_index": 0, "audio_end_ms": 300})

    async def says(self, sentence): await self.until(lambda: sentence in self.helpers.spoken)
    def ends(self): return [facts["outcome"] for facts in self.facts("withdrawn")]


class Noise(Approval):
    async def test_after_a_cough_it_can_still_be_approved(self):
        await self.shown()
        await self.noise()
        await self.until(lambda: self.count("carried_on"))
        self.assertEqual((len(self.on_screen()), self.withdrawn), (1, []))
        await self.press()
        await self.says("I've sent that to Paper Mill.")
        await self.quiet()
        self.assertEqual((len(self.changes()), len(self.helpers.read)), (1, 1))

    async def test_a_cough_just_after_a_reply_changes_nothing(self):
        await self.shown()
        await self.quiet()
        await self.noise()
        await asyncio.sleep(.1)
        await self.press()
        await self.says("I've sent that to Paper Mill.")

    async def test_an_answer_that_is_cut_off_meanwhile_is_not_begun_again(self):
        await self.shown()
        await self.quiet()
        await self.hear("What projects do I have?", True)
        await self.until(self.playing)
        await asyncio.sleep(.3)
        await self.noise()
        await self.until(lambda: self.count("carried_on"))
        await self.quiet()
        self.assertEqual((len(self.helpers.read), len(self.on_screen())), (2, 1))
        self.assertTrue(self.helpers.spoken[-1].endswith("Fig."))
        await self.press()
        await self.says("I've sent that to Paper Mill.")

    async def test_a_lookup_goes_on(self):
        self.replies |= {"Who is working": 'Let me look.\nsearch("agent", status="working")', "Result of search": "Paper Mill is."}
        self.helpers.lasts, self.takes = 1.0, .8
        await self.hear("Who is working?", True)
        await self.until(self.playing)
        await self.until(lambda: any(name == "list_agents" for name, _ in self.called()))
        await self.noise()
        await self.says("Paper Mill is.")
        self.assertEqual(sum(name == "list_agents" for name, _ in self.called()), 1)

    async def test_a_late_answer_is_not_for_another_request(self):
        self.replies |= {"Who is working": 'Let me look.\nsearch("agent", status="working")'}
        self.helpers.lasts, self.answers["list_agents"] = 1.0, None
        await self.hear("Who is working?", True)
        await self.until(self.playing)
        await self.until(lambda: self.pending)
        await self.noise()
        late = list(self.pending)
        self.replies |= {"What projects": 'search("project")', "Result of search": "Only Pear."}
        self.answers["list_projects"] = {"status": "looked_up", "rows": [{"id": "p", "name": "Pear"}], "total": 1}
        await self.hear("What projects do I have?", True)
        await self.until(lambda: any(name == "list_projects" for name, _ in self.called()))
        for call in late: await self.answer(call, {"status": "looked_up", "rows": [{"id": "a", "name": "Too Late"}], "total": 1})
        await self.says("Only Pear.")
        self.assertIn('search("project")', self.remembered())
        self.assertNotIn("Too Late", self.last_read())

    async def test_on_an_older_bridge_it_is_lost_as_before(self):
        self.owns = self.mode.line.keeps = False
        await self.shown()
        await self.noise()
        self.drop_calls(self.last)
        await asyncio.sleep(.3)
        self.assertEqual((self.on_screen(), self.count("withdrawn")), ([], 0))


class Words(Approval):
    async def test_never_mind_takes_it_off_the_screen(self):
        for quiet in (False, True):
            with self.subTest(quiet=quiet):
                await self.shown()
                if quiet: await self.quiet()
                self.helpers.spoken.clear()
                await self.hear("Never mind.", True)
                await self.says("Okay, I haven't sent your message.")
                await self.quiet()
                self.assertEqual((self.pending, self.ends()[-1]), ({}, "interrupted"))

    async def test_if_it_was_approved_at_the_same_moment_voice_says_so(self):
        await self.shown()
        self.withdrawal = SENT
        await self.hear("Never mind.", True)
        await self.says("Your message was already sent.")
        self.assertEqual(self.ends(), ["ok"])
        self.assertNotIn("Okay.", self.helpers.spoken)

    async def test_if_nobody_knows_voice_says_that(self):
        for answer in (None, {"status": "unknown"}, {"error": "message_not_sent", "status": "unknown"}):
            with self.subTest(answer):
                self.withdrawal = answer
                await self.shown()
                self.helpers.spoken.clear()
                await self.hear("Never mind.", True)
                await self.says("I'm not sure whether the message was sent. The agent's chat will show it.")
                self.pending.clear()
                await self.quiet()

    async def test_a_corrected_message_replaces_it(self):
        await self.shown()
        self.replies["No, tell Paper Mill to stop"] = 'send("Paper Mill", "Stop.")'
        await self.hear("No, tell Paper Mill to stop instead.", True)
        await self.until(lambda: len(self.changes()) == 2)
        kinds = [m["type"] for m in self.app if m["type"] == "edgeinstant.function_calls.cancelled" or m.get("name") == "send_instruction"]
        self.assertEqual((kinds[1], len(self.on_screen())), ("edgeinstant.function_calls.cancelled", 1))
        self.assertNotIn("I haven't sent your message.", self.helpers.spoken)
        self.assertIn("off the screen", self.remembered())

    async def test_a_correction_in_silence_replaces_it_too(self):
        await self.shown()
        await self.quiet()
        self.replies["No, tell Paper Mill to stop"] = 'send("Paper Mill", "Stop.")'
        await self.hear("No, tell Paper Mill to stop instead.", True)
        await self.until(lambda: len(self.changes()) == 2)
        self.assertEqual((len(self.withdrawn), len(self.on_screen())), (1, 1))

    async def test_the_same_message_is_on_screen_once(self):
        await self.shown()
        await self.quiet()
        await self.shown()
        self.assertEqual((len(self.withdrawn), len(self.on_screen())), (1, 1))

    async def test_two_messages_may_wait(self):
        await self.shown()
        await self.quiet()
        self.replies["wait until tomorrow"] = 'send("Paper Mill", "Wait until tomorrow.")'
        await self.shown("And ask Paper Mill to wait until tomorrow.")
        self.assertEqual((self.withdrawn, len(self.on_screen())), ([], 2))

    async def test_one_more_message_is_not_a_change_of_mind(self):
        await self.shown()
        await self.quiet()
        self.replies["merge it"] = 'send("Paper Mill", "Merge it.")'
        await self.shown("Actually, tell Paper Mill to merge it too.")
        self.assertEqual((self.withdrawn, len(self.on_screen())), ([], 2))

    async def test_something_else_said_over_it_takes_it_back_and_voice_says_so(self):
        await self.shown()
        await self.hear("What projects do I have?", True)
        await self.says("I haven't sent your message.")
        await self.until(lambda: "You have five projects:" in self.helpers.spoken)
        self.assertEqual(self.pending, {})

    async def test_words_after_a_cough_take_it_back(self):
        await self.shown()
        await self.noise()
        await self.hear("What projects do I have?", True)
        await self.says("I haven't sent your message.")

    async def test_something_else_said_in_silence_leaves_it(self):
        await self.shown()
        await self.quiet()
        await self.hear("What projects do I have?", True)
        await self.until(lambda: "You have five projects:" in self.helpers.spoken)
        self.assertEqual((len(self.on_screen()), self.withdrawn), (1, []))

    async def test_what_the_page_does_not_know_does_not_count_as_sent(self):
        self.answers["send_instruction"] = {"status": "unknown", "hint": "Build stopped waiting."}
        self.replies["not_known"] = "I'm not sure whether it was sent."
        await self.ask(TELL)
        self.assertEqual(self.helpers.spoken[-1], "I'm not sure whether it was sent.")


class Page(Approval):
    async def test_holding_drops_it(self):
        await self.shown()
        await self.mode.from_app({"type": "response.cancel"})
        self.drop_calls(self.last + 99)
        self.assertEqual(self.mode.line.waiting and [wait.answer.done() for wait in self.mode.line.waiting.values()], [True])

    async def test_a_turn_ended_by_the_page_does_not_leave_voice_waiting(self):
        await self.shown()
        await self.quiet()
        turn = next(iter(self.pending.values()))
        for _ in range(30): await self.mode.from_app(SOFT)
        self.mode.hearing.noise_at = 0.0
        self.replies["not_known"] = "I'm not sure."
        await self.mode.from_app({"type": "conversation.item.truncate", "item_id": f"dory-says-{turn}", "content_index": 0, "audio_end_ms": 0})
        await self.until(lambda: not self.mode.line.waiting, 1.0)


class RequestLimit(Conversation):
    """After three refusals in a row the page answers no call of the request, and ends the turn of each."""
    owns = True

    def refuse(self, given=None):
        asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.end_turn()))

    async def end_turn(self):
        turn = max(self.pending.values())
        self.drop_calls(turn)
        await self.mode.from_app({"type": "conversation.item.truncate", "item_id": f"dory-says-{turn}", "content_index": 0, "audio_end_ms": 0})

    async def test_the_pages_own_sentence_is_not_said_as_well(self):
        await self.test_voice_says_that_opening_it_did_not_work()
        await self.page_says("Read this aloud: Voice stopped without changing anything.")
        await asyncio.sleep(.3)
        self.assertEqual(self.helpers.spoken, ["Sorry, that didn't work. Please say it again."])

    async def test_what_the_page_says_later_is_said(self):
        await self.test_voice_says_that_opening_it_did_not_work()
        self.mode.refused_at -= 2
        self.replies["Read this"] = "Relay fixer has finished."
        await self.page_says("Read this aloud: Relay fixer has finished.")
        await self.until(lambda: self.helpers.spoken[-1] == "Relay fixer has finished.")

    async def page_says(self, text):
        await self.mode.from_app({"type": "conversation.item.create", "item": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}})
        await self.mode.from_app({"type": "response.create"})

    async def test_voice_says_that_opening_it_did_not_work(self):
        self.answers["status"] = self.answers["navigate"] = self.refuse
        await self.ask("Open the harbour chart.")
        self.assertEqual(self.helpers.spoken, ["Sorry, that didn't work. Please say it again."])
        self.assertGreaterEqual(self.count("request_limit"), 1)

    async def test_the_next_request_is_a_new_one(self):
        self.answers["status"] = self.answers["navigate"] = self.refuse
        await self.ask("Open the harbour chart.")
        self.answers["status"] = {"rows": []}
        self.answers["navigate"] = {"status": "opened"}
        await self.ask("Open Pear.")
        self.assertEqual(self.helpers.spoken[-1], "Pear is open.")

    async def test_a_lookup_that_dory_wanted_ends_as_well(self):
        self.replies["projects"] = 'search("project")'
        self.answers |= dict.fromkeys(TOOLS, self.refuse)
        await self.ask("What projects do I have?")
        self.assertEqual(self.helpers.spoken[-1], "Sorry, that didn't work. Please say it again.")


if __name__ == "__main__": unittest.main()
