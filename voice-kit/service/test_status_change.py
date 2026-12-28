"""Another status for tasks, in a conversation: `python -m unittest test_status_change`."""
import asyncio, unittest

import dory_words as D
from stand_ins import AGENT, NOTHING_OPEN, SOFT, Conversation
from status_change import NOT_SURE_WHICH

MIRA, KITE = {**AGENT, "id": "agent-2", "name": "Mira"}, {**AGENT, "id": "agent-3", "name": "Kite maker"}
OPEN = {"agent": "anyone", "status": "unfinished"}   # What Build is told of all the tasks when neither was said.


def moved(to="Closed", number=2, **more):
    return {"status": "status_changed", "to": to, "changed": number, "already_there": 0, "failed": 0, "unknown": 0, "tasks": [{"task": f"Task {n}", "outcome": "changed"} for n in range(1, number + 1)], **more}


class InAConversation(Conversation):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.answers["list_agents"] = {"rows": [AGENT, MIRA, KITE], "total": 3}
        self.answers["change_task_status"] = lambda given: moved(given["to"], 1 if "task" in given else 2, **({"agent": given["agent"]} if given.get("agent", "anyone") not in ("anyone", "nobody") else {}))
        self.helpers.replies["joke"] = "No."
        if self.warm:
            await self.ask("Tell me a joke.")   # The names of the agents are known from the first request on.
            await self.until(lambda: "Mira" in self.helpers.favoured)
            self.helpers.spoken.clear()

    warm = True

    def sent(self): return [given for name, given in self.called() if name == "change_task_status"]
    def said(self): return self.helpers.spoken


class AtOnce(InAConversation):
    """What the words say completely is done without Dory, who has no reply for them here."""

    async def test_what_the_user_said_is_what_build_gets(self):
        for words, given in (
                ("Close task 62.", {"to": "Closed", "task": "#62"}),
                ("Close all tasks for Mira in Pear.", {**OPEN, "to": "Closed", "agent": "Mira", "project": "Pear"}),
                ("Move Mira's in review tasks to done.", {"to": "Done", "agent": "Mira", "status": "In review"}),
                ("Close the backlog in Plum.", {**OPEN, "to": "Closed", "status": "Backlog", "project": "Plum"}),
                ("Close everything nobody has in Pear.", {**OPEN, "to": "Closed", "agent": "nobody", "project": "Pear"})):
            with self.subTest(words):
                before = len(self.sent())
                await self.ask(words)
                self.assertEqual(self.sent()[before:], [given])

    async def test_the_task_on_the_screen(self):
        self.answers["get_context"] = {**NOTHING_OPEN, "task": {"id": "task-9", "name": "Fix the gate", "number": 62, "project": "Pear"}, "workspace_area": {"kind": "task", "name": "Fix the gate"}}
        await self.ask("Close this task.")
        self.assertEqual(len(self.sent()), 1, self.said())
        self.assertIn(self.sent()[0]["task"], ("this task", "task-9", "#62"))

    async def test_no_task_is_on_the_screen(self):
        await self.ask("Close this task.")
        self.assertEqual((self.sent(), self.said()), ([], ["I see no task open on your screen. Which task do you mean?"]))

    async def test_a_change_that_was_turned_down_is_no_search_without_a_result(self):
        for error, sentence in (("declined", "All right, I haven't changed anything."), ("denied", "I haven't changed anything, because voice isn't allowed to change the status of tasks.")):
            with self.subTest(error):
                self.answers["change_task_status"] = {"error": error}
                self.said().clear()
                await self.ask("Close all of Mira's tasks.")
                self.assertEqual(self.said(), [sentence])

    async def test_what_is_said_is_what_build_answered(self):
        self.answers["change_task_status"] = moved(number=5, agent="Mira", tasks=[], already_there=1, failed=1)
        await self.ask("Close all of Mira's tasks.")
        said = " ".join(self.said())
        self.assertIn("I closed 5 tasks", said)
        self.assertIn("One task was already closed.", said)
        self.assertIn("I couldn't change one task.", said)

    async def test_several_numbers_are_changed_one_by_one(self):
        self.answers["change_task_status"] = lambda given: moved(number=1, tasks=[{"task": f"Task {given['task']}", "outcome": "changed"}])
        await self.ask("Close tasks 62 and 63.")
        self.assertEqual(self.sent(), [{"to": "Closed", "task": "#62"}, {"to": "Closed", "task": "#63"}])
        self.assertEqual(len(self.said()), 1)

    async def test_words_whose_beginning_may_be_missing_are_asked_for_again(self):
        """ "Don't close task 62" may have been said. Build says so first. Words that come right after voice's question may be the rest of an earlier sentence, so voice drops them and asks once more."""
        self.helpers.replies["Yes"] = "Yes to what?"
        self.answers["change_task_status"] = {"error": "part_not_heard", "hint": "Nothing was changed."}
        await self.ask("Close all of Mira's tasks.")
        self.assertEqual((len(self.sent()), self.said()), (1, [D.HEARD_IN_PART]))
        await self.hear("Close task 62.", True)
        await self.until(lambda: self.count("asked_again") == 2)
        for _ in range(130):   # Five quiet seconds, so what comes next is new.
            await self.mode.from_app(SOFT)
            await asyncio.sleep(.02)
        self.assertEqual((len(self.sent()), self.said()), (1, [D.HEARD_IN_PART] * 2))
        await self.ask("Yes, do it.")
        self.assertEqual((len(self.sent()), self.said()[2:]), (1, ["Yes to what?"]))

    async def test_the_others_are_left_alone_after_one_whose_end_is_unknown(self):
        self.answers["change_task_status"] = {"status": "unknown"}
        await self.ask("Close tasks 62 and 63.")
        self.assertEqual(self.sent(), [{"to": "Closed", "task": "#62"}])
        self.assertIn("not sure", " ".join(self.said()))
        self.assertIn("I haven't changed task 63.", " ".join(self.said()))


class FirstThing(InAConversation):
    warm = False

    async def test_before_any_agent_is_known(self):
        await self.ask("Close all tasks for Mira in Pear.")
        self.assertEqual([{**given, "agent": ""} for given in self.sent()], [{**OPEN, "to": "Closed", "agent": "", "project": "Pear"}])

    async def test_words_that_only_make_sense_with_the_agents_names(self):
        self.takes = .1
        await self.ask("In Pear, close whatever Mira still has open.")
        self.assertEqual(self.sent(), [{"to": "Closed", "agent": "Mira", "status": "unfinished", "project": "Pear"}])

    async def test_looser_words_wait_for_the_names_as_well(self):
        self.takes = .1
        await self.ask("Mira is finished in Pear. Close all her tasks.")
        self.assertEqual(self.sent(), [{**OPEN, "to": "Closed", "agent": "Mira", "project": "Pear"}])

    async def test_a_promise_after_looser_words_is_kept_back(self):
        self.answers["list_agents"] = lambda given: None
        self.helpers.replies["finished in Pear"] = "I'll close all three tasks in Pear."
        self.helpers.replies["Nothing has been sent or changed"] = "Nothing was closed."
        await self.ask("Mira is finished in Pear. Close all her tasks.")
        self.assertEqual(self.sent(), [])
        self.assertNotIn("I'll close all three tasks in Pear.", self.said())

    async def test_a_promise_is_kept_back_whatever_the_user_said(self):
        for number, untrue in enumerate(("I'll move Water the roses to the backlog.", "I'm moving Water the roses to the backlog.", "I moved Water the roses to the backlog.")):
            self.helpers.replies[f"nobody has {number}"] = untrue
            self.helpers.replies["Nothing has been sent or changed"] = "Nothing was moved."
            await self.ask(f"The tasks here that nobody has {number} should all go in the backlog.")
            self.assertEqual((self.sent(), self.said()[-1]), ([], "Nothing was moved."))
            self.assertNotIn(untrue, self.said())

    async def test_dory_announces_nothing(self):
        self.answers["list_tasks"], self.helpers.says_aside, self.takes = {"rows": [], "total": 0}, "I'm closing the task in Pear.", .2
        self.helpers.replies |= {"flour": 'search("task")', "Result of search": "Which task do you mean?"}
        await self.ask("Mira is done with the flour. Close that task in Pear.")
        self.assertEqual((self.sent(), self.said()), ([], ["One moment.", NOT_SURE_WHICH]))
        await self.ask("Close task 62 in Pear.")
        self.assertEqual((len(self.sent()), self.said()[2]), (1, "One moment."))

    async def test_a_screen_that_is_slow_to_come_is_waited_for(self):
        self.takes = .4
        await self.ask("Close all tasks for Mira in Pear.")
        self.assertEqual(self.sent(), [{**OPEN, "to": "Closed", "agent": "Mira", "project": "Pear"}])

    async def test_names_that_never_come_hold_nothing_up(self):
        self.answers["list_agents"] = lambda given: None
        await self.ask("Close task 62.")
        self.assertEqual(self.sent(), [{"to": "Closed", "task": "#62"}])


class AsksFirst(InAConversation):
    async def test_which_project(self):
        await self.ask("Close all the tasks in the backlog.")
        self.assertEqual((self.sent(), self.said()), ([], ["In which project?"]))
        await self.ask("Plum.")
        self.assertEqual(self.sent(), [{**OPEN, "to": "Closed", "status": "Backlog", "project": "Plum"}])

    async def test_an_agent_that_build_doesnt_know(self):
        await self.ask("Close all tasks for the kite agent in Pear.")
        self.assertEqual((self.sent(), self.said()), ([], ["I haven't changed anything, because I can't find an agent called kite. Do you mean Kite maker?"]))
        await self.ask("Yes.")
        self.assertEqual(self.sent(), [{**OPEN, "to": "Closed", "agent": "Kite maker", "project": "Pear"}])

    async def test_two_agents_with_the_name(self):
        two = [{**MIRA, "id": f"agent-{n}", "project": project} for n, project in ((2, "Pear"), (4, "Quince"))]
        self.answers["change_task_status"] = lambda given: moved() if given["agent"] in ("agent-2", "agent-4") else {"error": "ambiguous", "hint": "More than one matches. Ask which agent they mean.", "choices": two}
        self.answers["list_agents"] = {"rows": [AGENT, *two], "total": 3}
        await self.ask("Close all of the Mira agent's tasks.")
        self.assertTrue(self.said()[-1].endswith("?"), self.said())
        self.assertEqual([given for given in self.sent() if given["agent"] in ("agent-2", "agent-4")], [])
        await self.ask("The one in Quince.")
        self.assertEqual(self.sent()[-1]["agent"], "agent-4")


class WhichProject(InAConversation):
    """A number says which task only within a project, and Build takes the one that is open."""

    def there(self, project):
        """Task 62 is in that project, and Pear is open."""
        self.answers["get_context"] = {**NOTHING_OPEN, "project": {"id": "project-1", "name": "Pear"}}
        self.answers["change_task_status"] = lambda given: moved(number=1) if given.get("project") == project else {
            "error": "task_not_in_open_project", "hint": "Ask which project it is in, by name.", "choices": [{"id": "task-9", "name": "Fix the gate", "number": 62, "project": project}]}

    async def test_yes_is_for_the_project_that_voice_named(self):
        self.there("Plum")
        await self.ask("Close task 62.")
        self.assertTrue(self.said()[-1].endswith("Do you mean the one in Plum?"), self.said())
        await self.ask("Yes.")
        self.assertEqual(self.sent(), [{"to": "Closed", "task": "#62"}, {"to": "Closed", "task": "#62", "project": "Plum"}])

    async def test_another_project_is_named(self):
        self.there("Plum")
        await self.ask("Close task 62.")
        await self.ask("Pear.")
        self.assertEqual(self.sent()[1:], [{"to": "Closed", "task": "#62", "project": "Pear"}])

    async def test_another_task_was_opened_before_the_answer(self):
        self.there("Plum")
        await self.ask("Close task 62.")
        self.answers["get_context"] = {**NOTHING_OPEN, "task": {"id": "task-9", "name": "Fix the gate", "number": 63, "project": "Pear"}, "workspace_area": {"kind": "task", "name": "Fix the gate"}}
        self.helpers.replies["Yes."] = "What would you like?"
        await self.ask("Yes.")
        self.assertEqual(len(self.sent()), 1)

    async def test_nothing_is_open(self):
        self.answers["change_task_status"] = lambda given: moved(number=1) if "project" in given else {"error": "missing_target", "hint": "Nothing says which project. Ask which project they mean, by name."}
        await self.ask("Close task 62.")
        self.assertEqual(self.said()[-1], "In which project?")
        await self.ask("Plum.")
        self.assertEqual(self.sent()[1:], [{"to": "Closed", "task": "#62", "project": "Plum"}])

    async def test_of_several_numbers_none_is_changed_until_the_project_is_known(self):
        self.there("Plum")
        await self.ask("Close tasks 62 and 63.")
        self.assertEqual(len(self.sent()), 1)
        await self.ask("Yes.")
        self.assertEqual(self.sent()[1:], [{"to": "Closed", "task": f"#{number}", "project": "Plum"} for number in (62, 63)])

    async def after_a_list_of(self, project, words="Close task 62."):
        self.there(project)
        self.answers["find_tasks"] = {"rows": [{"id": f"task-{n}", "name": f"Fix gate {n}", "number": n, "status": "In review", "project": project} for n in (62, 63)], "total": 2}
        self.helpers.replies |= {"Which tasks": f'search("task", status="In review", place="{project}")', "[Result": "There are two."}
        await self.ask(f"Which tasks are in review in {project}?")
        await self.ask(words)

    async def test_a_number_that_voice_has_just_read_out_of_another_project(self):
        await self.after_a_list_of("Plum")
        self.assertEqual((self.sent(), self.said()[-1]), ([], "Do you mean the one in Plum?"))
        await self.ask("Yes.")
        self.assertEqual(self.sent(), [{"to": "Closed", "task": "#62", "project": "Plum"}])

    async def test_a_number_that_voice_has_just_read_out_of_the_open_project(self):
        await self.after_a_list_of("Pear")
        self.assertEqual(self.sent(), [{"to": "Closed", "task": "#62"}])

    async def test_a_number_that_two_projects_have(self):
        """Voice read out both, so the open project isn't taken for granted."""
        for projects in (("Plum", "Pear"), ("Pear", "Plum")):
            with self.subTest(projects):
                self.there("Plum")
                self.answers["find_tasks"] = {"rows": [{"id": f"task-{p}", "name": f"Fix the {p} gate", "number": 62, "status": "In review", "project": p} for p in projects], "total": 2}
                self.helpers.replies |= {"Which tasks": 'search("task", status="In review")', "[Result": "There are two."}
                await self.ask("Which tasks are in review?")
                await self.ask("Close task 62.")
                self.assertEqual((self.sent(), self.said()[-1]), ([], "In which project?"))

    async def test_no_is_no_answer(self):
        self.there("Plum")
        self.helpers.replies["No."] = "All right."
        await self.ask("Close task 62.")
        await self.ask("No.")
        self.assertEqual(len(self.sent()), 1)

    async def test_a_project_that_is_named_much_later_is_for_something_else(self):
        self.there("Plum")
        self.helpers.replies["Plum."] = "What about it?"
        await self.ask("Close task 62.")
        await self.ask("Tell me a joke.")
        await self.ask("Plum.")
        self.assertEqual(len(self.sent()), 1)

    async def test_a_project_doesnt_help_if_no_task_is_open(self):
        self.answers["get_context"] = {**NOTHING_OPEN, "task": {"id": "task-9", "name": "Fix the gate", "number": 62, "project": "Pear"}, "workspace_area": {"kind": "task", "name": "Fix the gate"}}
        self.answers["change_task_status"] = {"error": "missing_target", "hint": "Nothing says which task. Ask which task they mean, by name."}
        self.helpers.replies["Plum."] = "What about it?"
        await self.ask("Close this task.")
        self.assertEqual(self.said()[-1], "I see no task open on your screen. Which task do you mean?")
        await self.ask("Plum.")
        self.assertEqual(len(self.sent()), 1)


class DorysCalls(InAConversation):
    async def test_a_word_that_isnt_understood_changes_nothing(self):
        self.helpers.replies |= {"Close all the purple": 'change("Closed", project="Pear")', "[Result": "What do you mean by purple?"}
        await self.ask("Close all the purple tasks in Pear.")
        self.assertEqual((self.sent(), self.said()), ([], [NOT_SURE_WHICH]))

    async def test_a_change_with_something_else_is_left_to_the_user(self):
        self.helpers.replies |= {"Close all of": 'change("Closed", agent="Mira")', "[Result": "Nothing was changed. Please say only that."}
        await self.ask("Close all of Mira's tasks in review and tell Paper Mill that Mira's reviews are closed.")
        self.assertEqual(self.sent(), [])

    async def test_nobody_asked_for_it(self):
        self.helpers.replies |= {"What does Mira": 'change("Closed", agent="Mira")', "[Result": "Mira has two tasks."}
        await self.ask("What does Mira have to do?")
        self.assertEqual(self.sent(), [])

    async def test_an_agent_that_is_told_to_close_its_tasks_gets_a_message(self):
        self.helpers.replies |= {"Tell Mira to close": 'send("Mira", "Close all of your tasks.")'}
        self.answers["send_instruction"] = {"status": "queued", "sent_to": {"agent": "Mira"}}
        await self.ask("Tell Mira to close all of its tasks.")
        self.assertEqual((self.sent(), self.changes()), ([], ["send_instruction"]))

    async def test_dory_cant_turn_a_message_into_a_change(self):
        self.helpers.replies |= {"Tell Mira to close": 'change("Closed", agent="Mira")', "[Result": "Should I tell Mira?"}
        await self.ask("Tell Mira to close all of its tasks.")
        self.assertEqual(self.sent(), [])

    async def test_the_same_list_isnt_looked_up_twice(self):
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "name": "Paint the gate", "status": "Ready"}], "total": 1}
        self.helpers.replies |= {"Which of Mira": 'search("task", agent="Mira")', "[Result": ['search("task", agent="Mira")', "Mira has Paint the gate."]}
        await self.ask("Which of Mira's tasks is about a gate?")
        self.assertEqual(len([one for one in self.called() if one[0] == "find_tasks"]), 1, self.called())

    async def looked_up(self, words, written):
        """What Build was asked to list, when Dory wrote this for these words."""
        self.answers["find_tasks"] = {"rows": [{"id": "task-1", "name": "Paint the gate", "status": "Ready"}, {"id": "task-2", "name": "Oil the hinges", "status": "Done"}], "total": 2}
        self.helpers.replies |= {words: written, "[Result": "There is one, Paint the gate."}
        before = len(self.called())
        await self.ask(words)
        return [given for name, given in self.called()[before:] if name == "find_tasks"][:1]

    async def test_the_agent_whose_tasks_they_ask_about_is_put_back(self):
        """Without the agent, the list was somebody else's, and voice said that this one had nothing."""
        for words in ("Which tasks does Mira still have open in Pear?", "What are Mira's tasks in Pear?", "List everything that's assigned to Mira in Pear.", "How many tasks has Mira got in Pear?"):
            with self.subTest(words): self.assertEqual(await self.looked_up(words, 'search("task", status="in progress", project="Pear")'), [{"agent": "Mira", "project": "Pear"}])

    async def test_a_status_that_they_did_say_stays(self):
        self.assertEqual(await self.looked_up("Which of Mira's tasks are in review?", 'search("task", status="in review")'), [{"agent": "Mira", "status": "in review"}])
        self.assertEqual(await self.looked_up("Which tasks is Mira working on?", 'search("task", status="in progress")'), [{"agent": "Mira", "status": "in progress"}])

    async def test_an_agent_that_has_nothing_to_do_with_the_list_stays_out(self):
        for words in ("Which tasks are in review in Pear? I'll tell Mira.", "Which tasks mention Mira?", "Do Mira's or Kite maker's tasks come first?", "Which tasks doesn't Mira have?"):
            with self.subTest(words): self.assertNotIn("agent", (await self.looked_up(words, 'search("task")'))[0])

    async def test_open_tasks_are_all_that_arent_finished(self):
        """Not only those in progress."""
        self.assertEqual(await self.looked_up("How many tasks are still open in Pear?", 'search("task", status="in progress", project="Pear")'), [{"project": "Pear"}])
        told = str(self.helpers.read[-1])
        self.assertIn("Paint the gate", told)
        self.assertNotIn("Oil the hinges", told)

    async def test_another_status_is_no_verdict(self):
        """ "They're fine. Please close them." made Dory approve the review of one of them."""
        self.answers["read_review"] = {"status": "review_ready", "revision": 3, "files": []}
        self.helpers.replies |= {"I looked at": 'approve("Nightly backup")', "[Result": "Which ones do you mean?", "Approve": 'approve("Nightly backup")'}
        await self.ask("I looked at the tasks in review and they're fine. Please close them.")
        self.assertEqual([name for name, _ in self.called() if name in ("submit_verdict", "read_review", "change_task_status")], [])
        await self.ask("Approve the nightly backup and close task 62.")
        self.assertIn("submit_verdict", [name for name, _ in self.called()])


class SpokenOf(InAConversation):
    """ "It" and "those" could stand for too much, so voice asks which task."""

    async def test_with_a_list_or_a_task_before_it(self):
        self.answers["find_tasks"] = {"rows": [{"id": f"task-{n}", "name": name, "status": "In review"} for n, name in enumerate(("Paint the gate", "Oil the hinge"))], "total": 2}
        self.helpers.replies |= {"Which tasks of Mira": 'search("task", agent="Mira", status="In review")', "[Result": "Mira has two in review."}
        for before, words in (("Which tasks of Mira are in review?", "Close those."), ("Close task 62 in Plum.", "Move it to in review.")):
            with self.subTest(words):
                await self.ask(before)
                sent = len(self.sent())
                await self.ask(words)
                self.assertEqual((len(self.sent()), self.said()[-1]), (sent, "Which task do you mean?"))

    async def test_the_answer_names_it(self):
        await self.ask("Close it.")
        await self.ask("Task 62 in Plum.")
        self.assertEqual(self.sent(), [{"to": "Closed", "task": "#62", "project": "Plum"}])

    async def test_whatever_is_open(self):
        for front in ("workspace", "chat", "both"):
            with self.subTest(front):
                self.answers["get_context"] = {**NOTHING_OPEN, "in_front": front, "agent": MIRA, "chat_panel": {"shows": "agent_chat", "name": "Mira"},
                                               "task": {"id": "task-9", "name": "Fix the gate", "number": 62, "project": "Pear"}, "workspace_area": {"kind": "task", "name": "Fix the gate"}}
                await self.ask("Close it.")
                self.assertEqual((self.sent(), self.said()[-1]), ([], "Which task do you mean?"))


class WhatCameOfIt(InAConversation):
    """Each task's own outcome is told, also when the user takes it back."""

    async def begin(self, words, tasks):
        """The words are heard, and the first task waits for its answer."""
        self.answers["change_task_status"] = None
        await self.hear(words, True)
        await self.until(self.sent)
        self.assertEqual(self.sent()[0]["task"], tasks)
        return next(iter(self.pending))

    async def test_all_are_changed(self):
        first = await self.begin("Close tasks 41 and 42 in Pear.", "#41")
        self.answers["change_task_status"] = lambda given: moved(number=1, tasks=[{"task": f"{given['task']} Gate", "outcome": "changed"}])
        await self.answer(first, moved(number=1, tasks=[{"task": "#41 Fence", "outcome": "changed"}]))
        await self.until(self.said)
        self.assertEqual([given["task"] for given in self.sent()], ["#41", "#42"])
        self.assertRegex(self.said()[0], "I closed .*Fence and .*Gate")

    async def test_never_mind_while_the_first_one_is_changed(self):
        first = await self.begin("Close tasks 41 and 42 in Pear.", "#41")
        await self.hear("Never mind.", True)
        await self.answer(first, moved(number=1, tasks=[{"task": "#41 Fence", "outcome": "changed"}]))
        await self.until(self.said)
        await asyncio.sleep(.3)
        self.assertEqual(len(self.sent()), 1)
        self.assertEqual(self.said()[-1], "I closed #41 Fence. I haven't changed task 42.")

    async def test_another_request_leaves_the_rest_alone(self):
        first = await self.begin("Close tasks 41 and 42 in Pear.", "#41")
        await self.hear("Tell me a joke.", True)
        await self.until(lambda: "No." in self.said())
        await self.answer(first, moved(number=1, tasks=[{"task": "#41 Fence", "outcome": "changed"}]))
        await self.until(lambda: len(self.said()) == 2)
        self.assertEqual((len(self.sent()), self.said()[-1]), (1, "I closed #41 Fence. I haven't changed task 42."))

    async def test_never_mind_after_some_were_changed(self):
        outcome = {"#41": moved(number=1, tasks=[{"task": "#41 Fence", "outcome": "changed"}]), "#42": {"status": "status_changed", "to": "Closed", "already_there": 1, "tasks": [{"task": "#42 Gate", "outcome": "already_there"}]}, "#43": {"status": "unknown"}}
        self.answers["change_task_status"] = lambda given: outcome[given["task"]]
        await self.ask("Close tasks 41, 42, 43 and 44 in Pear.")
        await self.ask("Never mind.")
        for said in self.said():
            for told in ("I closed", "Fence", "already", "Gate", "I'm not sure whether task 43", "I haven't changed task 44."): self.assertIn(told, said)

    async def test_never_mind_after_one_whose_end_is_unknown(self):
        for answer in ({"status": "unknown"}, {"status": "already_done", "repeated": True, "first_result": {"status": "unknown", "unknown": 1}}, {"status": "already_done", "repeated": True}):
            with self.subTest(answer):
                self.said().clear()
                self.answers["change_task_status"] = answer
                await self.ask("Close task 41 in Pear.")
                await self.ask("Never mind.")
                self.assertEqual(len(self.said()), 2)
                for said in self.said():
                    self.assertIn("not sure", said)
                    self.assertNotRegex(said, "already|Tell the user|Ask ")


# A newer bridge leaves the calls to the voice program, an older one drops them when a reply is stopped. Everything holds with both.
for case in InAConversation.__subclasses__(): globals()[f"{case.__name__}WithOwnCalls"] = type(f"{case.__name__}WithOwnCalls", (case,), {"owns": True, "__module__": __name__})
del case   # Or it would be found a second time.


if __name__ == "__main__": unittest.main()
