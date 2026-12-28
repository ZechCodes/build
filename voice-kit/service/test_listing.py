"""Which list the user asked for: with a status or without one, and the first few or all of them."""
import types, unittest

import dory_words as D
from build_side import Side
from dory_memory import Call
from listing import Listing, means_a_status, wants_all
from several import Several
from stand_ins import Conversation


def request(text, before="", answers=False, just_said=""):
    return types.SimpleNamespace(text=text, before=before, answers=answers, just_said=just_said, by_app=False)


class WordsTest(unittest.TestCase):
    def test_words_that_mean_a_status(self):
        for words in ("Who is busy?", "What's in review?", "Which agents are free?", "What are my agents doing?", "What tasks are open?", "Which ones are still running?",
                      "What's left to do?", "Which tasks are finished?", "Who's idle?", "What's in the backlog?", "What needs me?", "What are you working on?", "Is anything blocked?"):
            self.assertTrue(means_a_status(words), words)
        for words in ("What agents do I have?", "List my agents.", "List all my tasks on Laptop.", "How many agents are there?", "And on Laptop?", "Which agents are on The Tower?"):
            self.assertFalse(means_a_status(words), words)

    def test_words_that_ask_for_all(self):
        for words in ("List all my projects.", "Name every agent.", "Read me the whole list.", "Give me the rest.", "Can you name all the agents on Laptop?", "What are all my projects?",
                      "Show me all of them.", "All of them, please.", "Read out the full list of tasks.", "And the others?", "I want to hear them all."):
            self.assertTrue(wants_all(words), words)
        for words in ("What agents do I have?", "All right, what projects do I have?", "Do I have any agents at all?", "Are all my agents idle?", "How many projects do I have in all?", "Is that all?",
                      "Which agents run every day?", "Tell all my agents to stop.", "What happened after all?", "Is everyone working?", "How many are there across all devices?", "Which tasks took all day?"):
            self.assertFalse(wants_all(words), words)


class OneMode(Listing, Several): side = Side(None)


class AsAskedTest(unittest.TestCase):
    def given(self, r, arguments, *earlier):
        mode = OneMode()
        mode.memory = types.SimpleNamespace(calls=[Call("search", "search", one, None, None) for one in earlier])
        call = Call("search", "search", arguments, r, None)
        mode.as_asked(r, call)
        return call

    def test_a_status_that_nobody_said_is_left_out_with_the_place_in_its_list(self):
        self.assertEqual(self.given(request("List my agents."), {"kind": "agent", "status": "idle", "offset": "8"}).arguments, {"kind": "agent"})
        self.assertEqual(self.given(request("What tasks do I have on Laptop?"), {"kind": "task", "status": "in progress", "place": "Laptop"}).arguments, {"kind": "task", "place": "Laptop"})

    def test_all_begins_at_the_start_but_the_rest_goes_on(self):
        self.assertEqual(self.given(request("List all my agents."), {"kind": "agent", "offset": "8"}).arguments, {"kind": "agent"})
        for words in ("Give me the rest.", "Show me all the other agents.", "List all the remaining agents.", "Show me all of them."):
            self.assertEqual(self.given(request(words), {"kind": "agent", "offset": "8"}).arguments, {"kind": "agent", "offset": "8"}, words)

    def test_a_status_that_was_meant_stays(self):
        working = {"kind": "agent", "status": "working"}
        for r in (request("Who is busy?"), request("And on Laptop?", before="Who is working?"), request("Yes.", answers=True, just_said="Do you want the ones that are working?")):
            self.assertEqual(self.given(r, dict(working)).arguments, working, r.text)
        self.assertEqual(self.given(request("What about The Tower?", before="And on Laptop?"), dict(working), working).arguments, working)

    def test_a_list_that_is_asked_for_anew_doesnt_keep_the_status_of_the_last_one(self):
        self.assertEqual(self.given(request("What agents do I have?", before="Who is working?"), {"kind": "agent", "status": "working"}, {"kind": "agent", "status": "working"}).arguments, {"kind": "agent"})

    def test_everyone_that_a_message_is_for_is_listed(self):
        """Whoever isn't in the list isn't told."""
        saves = self.given(request("Tell every robot in Tin Whistle to save their work."), {"kind": "agent", "status": "working", "place": "Tin Whistle"})
        self.assertEqual((saves.arguments, saves.whole), ({"kind": "agent", "place": "Tin Whistle"}, True))
        for words in ("Tell every working agent to stop.", "Tell all agents that are working to stop.", "Find the busy agents and tell each of them to stop."):
            self.assertEqual(self.given(request(words), {"kind": "agent", "status": "working"}).arguments, {"kind": "agent", "status": "working"}, words)
        self.assertFalse(self.given(request("Tell Mira to stop."), {"kind": "agent"}).whole)

    def test_what_isnt_a_status_of_the_list_is_left_to_build(self):
        for arguments in ({"kind": "task", "status": "waiting"}, {"kind": "request", "status": "working"}, {"kind": "agent", "offset": "8"}):
            self.assertEqual(self.given(request("What do I have?"), dict(arguments)).arguments, arguments)

    def test_all_is_what_the_user_said_or_said_yes_to(self):
        self.assertTrue(self.given(request("List all my agents."), {"kind": "agent"}).whole)
        self.assertTrue(self.given(request("Yes, please.", answers=True, just_said="Shall I read the rest?"), {"kind": "agent"}).whole)
        for r in (request("What agents do I have?"), request("Yes.", answers=True, just_said="Do you mean Relay fixer?"), request("Yes.", just_said="Shall I read the rest?")):
            self.assertFalse(self.given(r, {"kind": "agent"}).whole, r.text)
        self.assertFalse(self.given(request("Read me all my questions."), {"kind": "request"}).whole)


class ToldTest(unittest.TestCase):
    def told(self, shown, **more):
        return D.for_dory({"rows": [{"name": f"Agent {n}"} for n in range(shown)], "total": 50, "whole": True, **more})

    def test_dory_is_told_to_name_all_of_them(self):
        found = self.told(50)
        self.assertEqual(found["note"], "These are all 50. The user asked for all of them, so say that there are 50 and name every one, not only the first few.")
        self.assertNotIn("whole", found)
        self.assertEqual(self.told(42)["note"], "These are the last 42 of 50. The user asked for all of them, so name every one of these.")
        self.assertTrue(self.told(50, note="Attic is offline.")["note"].endswith("not only the first few. Attic is offline."))

    def test_a_very_long_list_is_named_in_parts(self):
        self.assertEqual(self.told(40, next_offset=40, note="10 more not shown. Ask again with offset 40.")["note"],
                         "There are 50 in total. These are the first 40, which leaves 10 more. The user asked for all of them, so name every one of these, then say that 10 are left. To go on, ask again with offset 40.")

    def test_a_short_list_needs_no_advice(self):
        self.assertNotIn("note", D.for_dory({"rows": [{"name": "Ann"}], "total": 1, "whole": True}))


class ConversationTest(Conversation):
    async def test_every_page_is_fetched_and_told(self):
        rows = [{"id": f"agent-{n}", "name": f"Agent {n}", "status": "idle", "device": "Attic"} for n in range(23)]
        def page(arguments):
            offset = arguments.get("offset", 0)
            following = {"next_offset": offset + 20} if offset + 20 < len(rows) else {}
            return {"total": len(rows), "rows": rows[offset:offset + 20], **following}
        self.answers["list_agents"] = page
        self.replies |= {"all my agents": 'search("agent", status="working")', "Agent 22": "There are 23 agents: Agent 0 and so on."}
        await self.ask("List all my agents.")
        self.assertEqual(self.called()[-2:], [("list_agents", {}), ("list_agents", {"offset": 20})])   # The names were fetched before.
        self.assertEqual(self.helpers.spoken[-2:], ["There are 23 agents:", "Agent 0 and so on."])


if __name__ == "__main__": unittest.main()
