"""The user closes the question on the screen. Voice says so, asks nothing, and Dory isn't asked what to make of it."""
import json, unittest
from unittest import mock

import dory_words as D
from build_side import Side
from declined import NOT_DONE
from stand_ins import Conversation
from test_several import ROWS, SEARCH, SENT_TO_ALL, TELL_ALL, send
from test_withdrawal import SENT, Approval

NO = {"error": "declined"}
NOT_SENT = "You declined that, so I haven't sent the message."
WRONG = "I'm sorry, I couldn't do that. Could you tell me the correct name?"


class EachTool(Conversation):
    CALLS = {"send_message": ('send("Paper Mill", "Rake the leaves.")', NOT_SENT), "create_task": ('create("Rake the leaves")', "You declined that, so I haven't filed the task."),
             "answer_request": ('answer("Paper Mill", "Tape")', "You declined that, so I haven't given that answer."), "submit_verdict": ('approve("Leaves")', "You declined that, so I haven't given the verdict."),
             "open": ('open("Paper Mill")', "You declined that, so I haven't opened it."), "search": ('search("task")', "You declined that, so I haven't looked it up."),
             "read": ('read("Paper Mill")', "You declined that, so I haven't looked it up.")}

    async def test_voice_says_what_was_declined_and_nothing_else(self):
        self.assertEqual(self.CALLS.keys(), NOT_DONE.keys())
        for tool, (call, sentence) in self.CALLS.items():
            with self.subTest(tool), mock.patch.object(Side, "do", mock.AsyncMock(return_value=NO)) as do:
                self.replies |= {"Please see to it": call, "Result of": WRONG}
                read, said = len(self.helpers.read), len(self.helpers.spoken)
                await self.ask("Please see to it: tell Paper Mill to rake the leaves.")
                self.assertEqual((do.call_args.args[0], self.helpers.spoken[said:], len(self.helpers.read) - read), (tool, [sentence], 1))

    def test_another_tool_keeps_its_own_wording(self): self.assertIsNone(D.confirmation("change_something", {}, NO))

    async def test_what_the_page_answers(self):
        self.answers["send_instruction"] = NO
        self.replies |= {"Paper Mill to stop": 'send("Paper Mill", "Stop.")', "Result of": WRONG}
        await self.ask("Tell Paper Mill to stop.")
        self.assertEqual((self.helpers.spoken, self.changes()), ([NOT_SENT], ["send_instruction"]))

    async def test_the_rest_of_the_request_is_still_answered(self):
        self.answers |= {"send_instruction": NO, "find_tasks": {"rows": [], "total": 0}}
        self.replies |= {"Paper Mill to stop": 'send("Paper Mill", "Stop.")\nsearch("task", status="in review")', "declined something": "No task is in review."}
        await self.ask("Tell Paper Mill to stop, and which tasks are in review?")
        self.assertEqual(self.helpers.spoken, [NOT_SENT, "No task is in review."])

    async def test_it_isnt_sent_again_for_the_same_request(self):
        self.answers |= {"send_instruction": NO, "find_tasks": {"rows": [], "total": 0}}
        self.replies |= {"Paper Mill to stop": 'send("Paper Mill", "Stop.")\nsearch("task", status="in review")', "declined something": 'send("Paper Mill", "Please stop.")', "Nothing was done": "No task is in review."}
        await self.ask("Tell Paper Mill to stop, and which tasks are in review?")
        self.assertEqual((self.changes(), self.helpers.spoken), (["send_instruction"], [NOT_SENT, "No task is in review."]))

    async def test_two_things_at_once(self):
        self.answers |= {"send_instruction": NO, "create_task": {"status": "filed", "number": 7}}
        self.replies |= {"Paper Mill to stop": 'send("Paper Mill", "Stop.")\ncreate("Rake the leaves")', "Result of": WRONG}
        await self.ask("Tell Paper Mill to stop and file a task to rake the leaves.")
        self.assertEqual(self.helpers.spoken, [f"{NOT_SENT} I've filed that as task 7."])


class OneOfSeveral(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.fails = {}
        rows = [row for row in ROWS if row["status"] == "working"]
        self.answers |= {"list_agents": {"rows": rows, "total": len(rows)}, "send_instruction": lambda given: self.fails.get(given["agent"]) or {"status": "queued", "sent_to": {"agent": given["agent"], "project": "Pear"}}}
        self.replies["Tell every"] = SEARCH

    async def answers_to(self, sends, **fails):
        self.fails |= {name.replace("_", " "): NO for name in fails}
        self.replies |= {"Result of search": "\n".join(map(send, sends)), "Result of send": WRONG, "Not told yet": WRONG}
        await self.ask(TELL_ALL)
        return self.helpers.spoken

    async def test_one(self): self.assertEqual(await self.answers_to(["Paper Mill", "Shop sign", "Hourly rain"], Shop_sign=1), ["I've sent that to Paper Mill and Hourly rain. You declined the message to Shop sign."])
    async def test_one_and_another_that_wasnt_tried(self): self.assertEqual(await self.answers_to(["Paper Mill", "Shop sign"], Shop_sign=1), ["I've sent that to Paper Mill. You declined the message to Shop sign. I haven't told Hourly rain."])
    async def test_the_first(self): self.assertEqual(await self.answers_to(["Paper Mill"], Paper_Mill=1), ["You declined the message to Paper Mill. I haven't told Shop sign or Hourly rain."])
    async def test_every_one(self): self.assertEqual(await self.answers_to(["Paper Mill", "Shop sign", "Hourly rain"], Paper_Mill=1, Shop_sign=1, Hourly_rain=1), ["You declined the message to Paper Mill, Shop sign and Hourly rain."])
    async def test_none(self): self.assertEqual(await self.answers_to(["Paper Mill", "Shop sign", "Hourly rain"]), [SENT_TO_ALL])

    async def test_two_that_the_user_named(self):
        self.fails["Shop sign"] = NO
        self.replies |= {"Paper Mill and Shop": f"{send('Paper Mill')}\n{send('Shop sign')}", "Result of": WRONG}
        await self.ask("Tell Paper Mill and Shop sign to stop.")
        self.assertEqual(self.helpers.spoken, ["I've sent that to Paper Mill. You declined the message to Shop sign."])

    async def test_more_than_are_named_are_counted_once(self):
        rows = [{"id": f"agent-{n}", "name": f"Mill {n}", "status": "working", "project": "Pear", "device": "Workshop"} for n in range(1, 9)]
        self.answers["list_agents"] = {"rows": rows, "total": 8}
        self.assertEqual(await self.answers_to(["Mill 1", "Mill 2"], Mill_2=1), ["I've sent that to Mill 1. You declined the message to Mill 2. I haven't told 6 others."])


class ClosedLater(Approval):
    async def ends(self, answers):
        """Which of two messages is on the screen first may differ."""
        calls = {json.loads(m["arguments"])["agent"]: m["call_id"] for m in self.app if m.get("name") == "send_instruction" and m["type"] == "response.function_call_arguments.done"}
        for agent, answer in answers.items(): await self.answer(calls[agent], answer)

    async def test_a_while_after_it_was_asked(self):
        self.replies["Result of"] = WRONG
        await self.shown()
        await self.quiet()
        await self.press(NO)
        await self.says(NOT_SENT)
        await self.quiet()
        self.assertNotIn(WRONG, self.helpers.spoken)

    async def test_after_the_user_went_on(self):
        """They ask something else, and close the question while Dory looks it up."""
        self.answers["find_tasks"] = None
        self.replies |= {"Which tasks": 'search("task", status="in review")', "Result of": WRONG, "declined something": "None are."}
        await self.shown()
        await self.quiet()
        first = self.on_screen()[-1]
        await self.hear("Which tasks are in review?", True)
        await self.until(lambda: ("find_tasks" in [name for name, _ in self.called()]))
        await self.answer(first, NO)
        await self.press({"rows": [], "total": 0})
        await self.says("None are.")
        self.assertEqual(([said for said in self.helpers.spoken if said in (NOT_SENT, WRONG, "None are.")]), [NOT_SENT, "None are."])

    async def test_two_that_ended_together(self):
        self.replies |= {"Paper Mill and Shop": f"{send('Paper Mill')}\n{send('Shop sign')}", "Result of": WRONG}
        self.helpers.lasts = 1.0
        await self.hear("Tell Paper Mill and Shop sign to stop.", True)
        await self.until(lambda: len(self.on_screen()) == 2)
        await self.ends({"Paper Mill": SENT, "Shop sign": NO})
        await self.until(lambda: any("Shop sign" in said for said in self.helpers.spoken))
        self.assertEqual(self.helpers.spoken[-1], "I've sent that to Paper Mill. You declined the message to Shop sign.")

    async def test_two_that_end_while_voice_is_quiet(self):
        self.replies |= {"Paper Mill and Shop": f"{send('Paper Mill')}\n{send('Shop sign')}", "Result of": WRONG}
        await self.shown("Tell Paper Mill and Shop sign to stop.")
        await self.until(lambda: len(self.on_screen()) == 2)
        await self.noise()
        await self.until(lambda: self.count("carried_on"))
        await self.quiet()
        await self.ends({"Paper Mill": SENT, "Shop sign": NO})
        await self.says("I've sent that to Paper Mill. You declined the message to Shop sign.")
        self.assertNotIn(WRONG, self.helpers.spoken)

    async def test_one_of_two_much_later(self):
        self.replies |= {"Paper Mill and Shop": f"{send('Paper Mill')}\n{send('Shop sign')}", "Result of": "I've told Paper Mill."}
        await self.hear("Tell Paper Mill and Shop sign to stop.", True)
        await self.until(lambda: len(self.on_screen()) == 2)
        await self.ends({"Paper Mill": SENT})
        await self.says("I've told Paper Mill.")
        await self.quiet()
        await self.ends({"Shop sign": NO})
        await self.says("I've sent that to Paper Mill. You declined the message to Shop sign.")


if __name__ == "__main__": unittest.main()
