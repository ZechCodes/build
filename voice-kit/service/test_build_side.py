"""The seven tools against made-up answers of Build's app: `python -m unittest test_build_side`."""
import unittest

from build_side import NEEDS, SEVEN, Side
from whole_list import CHANGED
from wording import spelled

MAP = ('The names, as JSON.\n{"devices":[{"name":"Laptop","environments":[{"name":"Garden","projects":["Garden","Tundra Backup"]}]},'
       '{"name":"Tower","environments":[{"name":"Work","projects":["Orchard"]}]}]}')


def row(ident, name, **more):
    return {"id": ident, "name": name, "project": "Garden", "environment": "Garden", "device": "Laptop", **more}


OPEN_PROJECT = "status", {"name": "this project"}


def task(number, name, **more): return row(f"task-{number:04}", name, number=number, **{"status": "Backlog", **more})


def found(*rows, **more):
    return {"status": "looked_up", "total": len(rows), "rows": list(rows), **more}


def no_match(*choices):
    return {"error": "no_exact_match", "hint": "No task has that name.", "choices": list(choices)}


class SideTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.calls, self.answers = [], {}
        self.side = Side(self.use)
        self.side.learn(MAP)

    async def use(self, tool, arguments):
        self.calls.append((tool, arguments))
        answers = self.answers.get(tool, [{"status": "looked_up", "total": 0, "rows": []}])
        return answers.pop(0) if len(answers) > 1 else answers[0]

    async def check(self, tool, arguments, *calls, said=None):
        """The Build calls that one call becomes, and its result."""
        self.calls.clear()
        result = await self.side.do(tool, arguments, said=said)
        self.assertEqual(self.calls, list(calls))
        return result

    # Looking up
    async def test_a_place_goes_where_build_takes_it(self):
        for kind, place, call in (
                ("agent", "Orchard", ("list_agents", {"project": "Orchard"})),
                ("agent", "the Laptop device", ("list_agents", {"device": "Laptop"})),
                ("task", "Garden", ("find_tasks", {"project": "Garden"})),
                ("project", "Garden", ("list_projects", {"environment": "Garden"})),
                ("task", "project-ab12", ("find_tasks", {"project": "project-ab12"})),
                ("task", "this project", ("find_tasks", {"project": "this project"})),
                ("workspace", "all projects", ("list_workspaces", {})),
                ("task", "Orchid", ("find_tasks", {"project": "Orchard"})),
                ("task", "Nowhere", ("find_tasks", {"project": "Nowhere"})),
                ("project", "Orchard", ("list_projects", {"query": "Orchard"})),
                ("task", "Garden on Laptop", ("find_tasks", {"project": "Garden", "device": "Laptop"})),
                ("task", "Laptop on Garden", ("find_tasks", {"project": "Garden", "device": "Laptop"})),
                ("agent", "Orchard on Work on Tower", ("list_agents", {"project": "Orchard", "environment": "Work", "device": "Tower"})),
                ("agent", "Orchid on Tower", ("list_agents", {"project": "Orchard", "device": "Tower"})),
                ("task", "all projects on Tower", ("find_tasks", {"device": "Tower"})),
                ("task", "Garden on Nowhere", ("find_tasks", {"project": "Garden on Nowhere"})),
                ("device", None, ("list_devices", {}))):
            with self.subTest(kind=kind, place=place):
                await self.check("search", {"kind": kind, "place": place}, call)

    async def test_a_status_is_put_in_the_words_of_its_kind(self):
        await self.check("search", {"kind": "task", "status": "working"}, ("find_tasks", {"status": "in progress"}))
        await self.check("search", {"kind": "agent", "status": "in progress"}, ("list_agents", {"status": "working"}))
        await self.check("search", {"kind": "agent", "status": "idle", "offset": 8}, ("list_agents", {"status": "idle", "offset": 8}))
        await self.check("search", {"kind": "project", "status": "done"}, ("list_projects", {}))

    async def test_what_waits_on_the_user_is_a_request_unless_build_has_such_a_status(self):
        await self.check("search", {"kind": "task", "status": "Waiting"}, ("find_tasks", {"status": "Waiting"}))
        unknown = [{"error": "unknown_status", "choices": ["Done"]}]
        self.answers = {"find_tasks": unknown, "list_agents": unknown}
        for kind, status, asked in (("task", "waiting_on_user", "find_tasks"), ("agent", "Waiting on me", "list_agents")):
            with self.subTest(kind=kind, status=status):
                await self.check("search", {"kind": kind, "status": status, "place": "Garden"},
                                 (asked, {"status": status, "project": "Garden"}), ("list_requests", {"project": "Garden"}))
        await self.check("search", {"kind": "task", "status": "urgent"}, ("find_tasks", {"status": "urgent"}))

    async def test_words_that_find_nothing_may_be_a_place(self):
        await self.check("search", {"kind": "task", "words": "Orchard"},
                         ("find_tasks", {"query": "Orchard"}), ("find_tasks", {"project": "Orchard"}))

    async def test_words_that_no_task_has_may_be_the_name_of_an_agent(self):
        fixer = {"id": "agent-8", "name": "Relay fixer", "status": "working"}
        self.answers["status"] = [found(fixer)]
        looked_for = ("find_tasks", {"query": "relay fixer", "status": "done"}), ("status", {"name": "relay fixer"})
        result = await self.check("search", {"kind": "task", "words": "relay fixer", "status": "done"}, *looked_for)
        self.assertEqual((result["rows"], result["total"]), ([fixer], 1))
        for other in ({"id": "agent-9", "name": "Relay fixer two"}, {"id": "workspace-1", "name": "Relay fixer"}):
            self.answers["status"] = [found(other)]
            self.assertEqual((await self.check("search", {"kind": "task", "words": "relay fixer", "status": "done"}, *looked_for))["rows"], [])

    async def test_a_search_needs_a_kind(self):
        self.assertIn("kind", (await self.check("search", {}))["hint"])
        self.assertIn("kind", (await self.check("search", {"kind": "banana"}))["hint"])

    async def test_a_task_is_read_whole_and_anything_else_by_its_status(self):
        self.answers = {"status": [found(row("task-1111", "Fix the gate", number=12))], "read_task": [{"status": "looked_up", "body": "It squeaks."}]}
        result = await self.check("read", {"name": "#12"}, ("status", {"name": "#12"}), ("read_task", {"task": "task-1111"}))
        self.assertEqual((result["id"], result["body"], result["project"]), ("task-1111", "It squeaks.", "Garden"))
        await self.check("read", {"name": "#12", "what": "status"}, ("status", {"name": "#12"}))
        await self.check("read", {"name": "request-1111"}, ("read_task", {"task": "request-1111"}))
        self.answers = {"status": [found(row("agent-2222", "Mira"))]}
        await self.check("read", {}, ("status", {}))
        await self.check("read", {"name": "Mira", "what": "messages"}, ("recent_messages", {"agent": "Mira"}))
        await self.check("read", {"name": "Laptop"}, ("list_environments", {"device": "Laptop"}))

    async def test_a_task_that_cannot_be_read_still_has_its_status(self):
        self.answers = {"status": [found(row("task-1111", "Fix the gate"))], "read_task": [{"error": "task_not_read", "hint": "Later."}]}
        result = await self.side.do("read", {"name": "Fix the gate"})
        self.assertEqual(result["rows"][0]["id"], "task-1111")

    # Names that are nearly right
    async def test_a_near_name_counts_for_looking_up_and_opening_only(self):
        near = no_match({"id": "task-1111", "name": "Fix the garden gate"}, {"id": "task-2222", "name": "Order seeds"})
        self.answers = {tool: [near, {"status": "looked_up"}] for tool in ("status", "read_review", "navigate")}
        await self.check("read", {"name": "Fix the garden gait"}, ("status", {"name": "Fix the garden gait"}), ("status", {"name": "task-1111"}))
        self.answers.update(status=[near], navigate=[{"status": "opened"}])
        result = await self.check("open", {"name": "Fix the garden gait"}, ("status", {"name": "Fix the garden gait"}), ("navigate", {"name": "task-1111"}))
        self.assertEqual(result, {"status": "opened", "name": "Fix the garden gate"})
        for tool, arguments, call in (
                ("send_message", {"agent": "Fix the garden gait", "message": "Go"}, ("send_instruction", {"agent": "Fix the garden gait", "text": "Go"})),
                ("answer_request", {"name": "Fix the garden gait", "answer": "Yes"}, ("answer_request", {"request": "Fix the garden gait", "text": "Yes"})),
                ("create_task", {"project": "Orchid", "task": "Prune"}, ("create_task", {"title": "Prune", "project": "Orchid"}))):
            with self.subTest(tool=tool):
                self.answers = {call[0]: [near]}
                result = await self.check(tool, arguments, call)
                self.assertEqual((result["error"], result["choices"]), ("no_exact_match", near["choices"]))

    async def test_two_names_as_near_as_each_other_are_left_to_the_user(self):
        near = no_match({"id": "task-1111", "name": "Paint gate one"}, {"id": "task-2222", "name": "Paint gate two"})
        self.answers = {"status": [near], "navigate": [near]}
        result = await self.check("open", {"name": "Paint gate"}, ("status", {"name": "Paint gate"}), ("navigate", {"name": "Paint gate"}))
        self.assertEqual(result["choices"], near["choices"])

    async def test_only_a_near_name_of_the_right_kind_is_opened(self):
        near = no_match({"id": "agent-1111", "name": "Garden gate"}, {"id": "task-2222", "name": "Oil the garden gate"})
        self.answers = {"status": [near], "navigate": [{"status": "opened"}]}
        for kind, wanted, opened in (("task", "task", "task-2222"), ("chat", "agent", "agent-1111"), ("workspace", "workspace", "The garden gates")):
            with self.subTest(kind=kind):
                await self.check("open", {"name": "The garden gates", "kind": kind}, ("status", {"name": "The garden gates"}),
                                 ("navigate", {"name": opened, "kind": wanted}))

    async def test_a_number_and_title_said_as_one_is_found_by_both(self):
        """Build lists an agent's task as "#3 Fix the gate", which is no name that it looks up."""
        third, other = row("task-3333", "Fix the gate", number=3), row("task-1111", "Fix the gate", number=1)
        asked, name = ("status", {"name": "Fix the gate"}), "#3 Fix the gate"
        for tool, arguments, called, sent in (
                ("open", {"name": name}, "navigate", {"name": "task-3333"}),
                ("answer_request", {"name": name, "answer": "Yes"}, "answer_request", {"request": "task-3333", "text": "Yes"})):
            for answer in (found(third), {"error": "ambiguous", "choices": [other, third]}):
                with self.subTest(tool=tool, answer=answer):
                    self.answers = {"status": [answer], called: [{"status": "done"}]}
                    await self.check(tool, arguments, asked, (called, sent))

    async def test_a_wrong_number_with_the_right_title_counts_for_looking_up_and_opening_only(self):
        self.answers = {"status": [found(row("task-1111", "Fix the gate", number=1))], "navigate": [{"status": "opened"}]}
        asked, name = ("status", {"name": "Fix the gate"}), "#3 Fix the gate"
        await self.check("open", {"name": name}, asked, ("navigate", {"name": "task-1111"}))
        await self.check("answer_request", {"name": name, "answer": "Yes"}, asked, ("answer_request", {"request": name, "text": "Yes"}))
        for answer in (found(row("task-1111", "Fix the gate post", number=3)), found(row("agent-1111", "Fix the gate")),
                       {"error": "ambiguous", "choices": [row("task-1111", "Fix the gate", number=1), row("task-2222", "Fix the gate", number=2)]}):
            with self.subTest(answer=answer):
                self.answers["status"] = [answer]
                await self.check("open", {"name": name}, asked, ("status", {"name": name}), ("navigate", {"name": name}))

    # Opening
    async def test_open(self):
        self.answers = {"navigate": [{"status": "opened"}], "open_request": [{"status": "opened"}], "status": [found(row("task-1111", "Fix the gate"))],
                        "read_review": [{"status": "looked_up", "revision": 3}]}
        await self.check("open", {"name": "Mira", "kind": "chat"}, ("status", {"name": "Mira"}), ("navigate", {"name": "Mira", "kind": "agent"}))
        await self.check("open", {"name": "Fix the gate", "kind": "request"}, ("open_request", {"request": "Fix the gate"}))
        await self.check("open", {"name": "#212", "kind": "task"}, ("navigate", {"name": "#212", "kind": "task"}))
        await self.check("open", {"name": "request-1111"}, ("open_request", {"request": "request-1111"}))
        await self.check("open", {"name": "Fix the gate", "kind": "review"}, ("status", {"name": "Fix the gate"}),
                         ("read_review", {"task": "task-1111"}), ("navigate", {"name": "task-1111", "kind": "review", "revision": 3}))

    async def test_the_answer_names_what_was_opened_by_its_id(self):
        self.answers = {"navigate": [{"status": "opened"}], "list_projects": [found(row("project-1111", "Relay"), row("project-2222", "App"))]}
        self.assertNotIn("name", await self.side.do("open", {"name": "project-1111"}))
        await self.side.do("search", {"kind": "project"})
        for side in (self.side, self.side.with_use(self.use)):
            self.assertEqual(await side.do("open", {"name": "project-1111"}), {"status": "opened", "name": "Relay"})
        self.answers["navigate"] = [{"error": "navigation_cancelled"}]
        self.assertEqual(await self.side.do("open", {"name": "project-1111"}), {"error": "navigation_cancelled"})

    # Sending and changing
    async def test_the_users_own_words_are_sent_when_they_are_known(self):
        await self.check("send_message", {"agent": "Mira", "message": "short"}, ("send_instruction", {"agent": "Mira", "text": "All of it"}), said="All of it")
        await self.check("create_task", {"task": "Paint the gate"},
                         ("create_task", {"title": "Paint the gate", "body": "Um, paint the gate"}), said="Um, paint the gate")

    async def test_a_long_task_gets_a_short_title(self):
        text = "Paint the gate green. Then oil it."
        await self.check("create_task", {"task": text}, ("create_task", {"title": "Paint the gate green", "body": text}))
        long = "é" * 300
        await self.side.do("create_task", {"task": long})
        title = self.calls[-1][1]["title"]
        self.assertLessEqual(len(title.encode()), 192)
        self.assertEqual(self.calls[-1][1]["body"], long)

    async def test_a_description_that_cannot_be_given_is_not_asked_for(self):
        for note, told in (("Filed with a title only. It has no description.", {}), ("Something else.", {"note": "Something else."})):
            self.answers = {"create_task": [{"status": "filed", "number": 2, "note": note}]}
            self.assertEqual(await self.side.do("create_task", {"task": "Paint the gate"}), {"status": "filed", "number": 2, **told})

    async def test_what_is_missing_is_asked_for_and_nothing_is_sent(self):
        for tool, arguments, missing in (("send_message", {"message": "Go"}, "agent"), ("send_message", {"agent": "Mira", "message": " "}, "message"),
                                         ("answer_request", {"answer": "Yes"}, "name"), ("submit_verdict", {"verdict": "approve"}, "task"),
                                         ("create_task", {}, "task"), ("open", {}, "name")):
            with self.subTest(tool=tool):
                result = await self.check(tool, arguments)
                self.assertEqual(result["error"], "incomplete")
                self.assertIn(missing, result["hint"])

    # Reviews
    async def test_a_verdict_is_for_the_revision_that_was_read(self):
        self.answers = {"status": [found(row("task-1111", "Fix the gate"))], "read_review": [{"status": "looked_up", "revision": 3}, {"status": "looked_up", "revision": 4}],
                        "submit_verdict": [{"status": "verdict_sent"}]}
        await self.check("read", {"name": "#12", "what": "review"}, ("status", {"name": "#12"}), ("read_review", {"task": "task-1111"}))
        await self.check("submit_verdict", {"task": "Fix the gate", "verdict": "approve"}, ("status", {"name": "Fix the gate"}),
                         ("submit_verdict", {"task": "task-1111", "revision": 3, "verdict": "approve"}))

    async def test_a_verdict_on_an_unread_review_reads_it_first(self):
        self.answers = {"read_review": [{"status": "looked_up", "revision": 4}], "submit_verdict": [{"status": "verdict_sent"}]}
        await self.check("submit_verdict", {"task": "task-1111", "verdict": "reject"}, ("read_review", {"task": "task-1111"}),
                         ("submit_verdict", {"task": "task-1111", "revision": 4, "verdict": "reject"}))

    async def test_no_review_means_no_verdict(self):
        self.answers = {"read_review": [{"error": "no_review", "hint": "No review."}]}
        self.assertEqual((await self.check("submit_verdict", {"task": "task-1111", "verdict": "approve"}, ("read_review", {"task": "task-1111"})))["error"], "no_review")

    async def test_a_verdict_never_goes_to_a_near_name(self):
        near = no_match({"id": "task-1111", "name": "Fix the garden gate"})
        self.answers = {"status": [near], "read_review": [near]}
        result = await self.check("submit_verdict", {"task": "Fix the garden gait", "verdict": "approve"},
                                  ("status", {"name": "Fix the garden gait"}), ("read_review", {"task": "Fix the garden gait"}))
        self.assertEqual(result["error"], "no_exact_match")

    async def test_a_task_and_its_workspace_may_share_a_name(self):
        self.answers = {"status": [{"error": "ambiguous", "hint": "Which?", "choices": [row("workspace-1111", "Gate"), row("task-1111", "Gate")]}],
                        "read_review": [{"status": "looked_up", "revision": 2}]}
        await self.check("read", {"name": "Gate", "what": "review"}, ("status", {"name": "Gate"}), ("read_review", {"task": "task-1111"}))

    # What the model is told
    async def test_a_long_list_is_cut_and_says_so(self):
        self.answers = {"list_agents": [found(*(row(f"agent-{n:04}", f"Agent {n}", device="Laptop") for n in range(20)), note="4 finished ones are left out.")]}
        result = await self.side.do("search", {"kind": "agent", "offset": 10})
        self.assertEqual((len(result["rows"]), result["next_offset"]), (8, 18))
        self.assertEqual(result["note"], "2 more not shown. Ask again with offset 18. 4 finished ones are left out.")
        self.assertEqual((result["project"], result["device"]), ("Garden", "Laptop"))
        self.assertEqual(result["rows"][0], {"id": "agent-0000", "name": "Agent 0"})

    async def test_a_note_about_the_rest_is_replaced(self):
        self.answers = {"list_agents": [{**found(*(row(f"agent-{n:04}", "A") for n in range(12))), "total": 30, "next_offset": 12, "note": "18 more not shown. Ask again with offset 12."}]}
        result = await self.side.do("search", {"kind": "agent"})
        self.assertEqual((result["note"], result["next_offset"]), ("22 more not shown. Ask again with offset 8.", 8))

    async def test_all_of_a_list_is_fetched_page_by_page_and_not_cut(self):
        def page(first, last, **more): return {**found(*(row(f"agent-{n:04}", f"Agent {n}", workspace="w", task="t") for n in range(first, last))), "total": 45, **more}
        self.answers = {"list_agents": [page(0, 20, next_offset=20, note="25 more not shown. Ask again with offset 20."), page(20, 40, next_offset=40), page(40, 45)]}
        self.side.whole = True
        result = await self.side.do("search", {"kind": "agent", "place": "Laptop"})
        self.assertEqual((len(result["rows"]), result["next_offset"], result["whole"]), (40, 40, True))
        self.assertEqual(result["rows"][39], {"id": "agent-0039", "name": "Agent 39"})
        self.answers["list_agents"] = [page(20, 40, next_offset=40, note="5 more"), page(40, 45, note="Attic is offline.")]
        result = await self.side.do("search", {"kind": "agent", "offset": 20})
        self.assertEqual((len(result["rows"]), "next_offset" in result, result["note"]), (25, False, "Attic is offline."))

    async def test_the_task_of_an_idle_agent_is_not_what_it_is_doing(self):
        self.answers = {"list_agents": [found(row("agent-1111", "Fixer", status="idle", task="#2 Gate"), row("agent-2222", "Tester", status="working", task="#3 Fence"),
                                              row("agent-3333", "Helper", status="idle"))]}
        rows = (await self.side.do("search", {"kind": "agent"}))["rows"]
        self.assertEqual([(row["status"], row.get("task")) for row in rows],
                         [("idle and not working on its task, which is #2 Gate", None), ("working", "#3 Fence"), ("idle", None)])

    async def test_requests_are_never_cut(self):
        self.answers = {"list_requests": [found(*(row(f"request-{n:04}", "A", request="May I?") for n in range(12)))]}
        self.assertEqual(len((await self.side.do("search", {"kind": "request"}))["rows"]), 12)

    # The agent of a project
    async def test_a_projects_agent_is_found_however_it_is_called(self):
        agent = "Project agent for Orchard"
        for name, meant in (("Orchard", agent), ("Orchard's agent", agent), ("Orchards agent", agent), ("the agent for Orchard", agent), ("the project agent on Orchard", agent),
                            ("Orchard project agent", agent), ("Orchard's project agent on the Tower", agent + " on Tower"),
                            ("agent for the Orchard project on Tower", agent + " on Tower"), ("Orchard on Tower", agent + " on Tower")):
            with self.subTest(name=name):
                self.answers = {tool: [no_match(), {"status": "looked_up"}] for tool in ("recent_messages", "send_instruction")}
                await self.check("read", {"name": name, "what": "messages"}, ("recent_messages", {"agent": name}), ("recent_messages", {"agent": meant}))
                await self.check("send_message", {"agent": name, "message": "Go"}, ("send_instruction", {"agent": name, "text": "Go"}),
                                 ("send_instruction", {"agent": meant, "text": "Go"}))

    async def test_the_project_whose_agent_a_sentence_is_about(self):
        self.side.places += [{"kind": "project", "name": name} for name in ("Pear", "Pear Tree")]
        for words, meant in (("What did Pear's agent say?", "Pear"), ("Tell pears agent on the Tower to go on.", "Pear on Tower"), ("What did the project agent for Pear say?", "Pear"), ("Tell the Pear agent to go on.", "Pear"),
                             ("Tell the agent on Pear Tree to go on.", "Pear Tree"), ("Ask Pear's agent on the Tower if it is done.", "Pear on Tower"),
                             ("What is Pear about?", None), ("Tell Pear's agent and Orchard's agent to stop.", None), ("What did the agent say?", None)):
            with self.subTest(words): self.assertEqual(self.side.project_agent_in(words), meant and f"Project agent for {meant}")

    async def test_a_projects_name_stands_for_its_agent_only_where_an_agent_is_wanted(self):
        self.answers = {"status": [no_match()]}
        await self.check("read", {"name": "Orchard", "what": "status"}, ("status", {"name": "Orchard"}))
        await self.check("read", {"name": "Orchard's agent", "what": "status"}, ("status", {"name": "Orchard's agent"}), ("status", {"name": "Project agent for Orchard"}))
        self.answers = {"status": [found(row("project-1", "Orchard")), found(row("agent-7", "Project agent for Orchard"))], "navigate": [{"status": "opened"}]}
        await self.check("open", {"name": "Orchard", "kind": "chat"}, ("status", {"name": "Orchard"}), ("status", {"name": "Project agent for Orchard"}),
                         ("navigate", {"name": "Project agent for Orchard", "kind": "agent"}))

    async def test_nothing_is_sent_to_the_agent_of_a_project_with_nearly_the_name(self):
        self.answers = {"send_instruction": [no_match()], "recent_messages": [no_match(), {"status": "looked_up"}]}
        await self.check("send_message", {"agent": "Orchid's agent", "message": "Go"}, ("send_instruction", {"agent": "Orchid's agent", "text": "Go"}))
        await self.check("read", {"name": "Orchid's agent", "what": "messages"}, ("recent_messages", {"agent": "Orchid's agent"}),
                         ("recent_messages", {"agent": "Project agent for Orchard"}))

    # Several with the same name
    async def test_the_one_in_the_open_project_counts_for_looking_up_only(self):
        both = {"error": "ambiguous", "choices": [row("agent-1", "Finder"), row("agent-2", "Finder", project="Orchard", environment="Work", device="Tower")]}
        here = found({"id": "project-1", "name": "Orchard", "environment": "Work", "device": "Tower"})
        self.answers = {"recent_messages": [both, {"status": "looked_up"}], "status": [here], "send_instruction": [both]}
        result = await self.check("read", {"name": "Finder", "what": "messages"}, ("recent_messages", {"agent": "Finder"}), ("status", {"name": "this project"}),
                                  ("recent_messages", {"agent": "agent-2"}))
        self.assertEqual((result["name"], result["device"]), ("Finder", "Tower"))
        result = await self.check("send_message", {"agent": "Finder", "message": "Go"}, ("send_instruction", {"agent": "Finder", "text": "Go"}))
        self.assertEqual(result["error"], "ambiguous")

    async def test_the_open_project_settles_nothing_if_none_or_two_are_in_it(self):
        two = {"error": "ambiguous", "choices": [row("agent-1", "Finder"), row("agent-2", "Finder"), row("agent-3", "Finder", project="Plum")]}
        for project, device in (("Garden", "Laptop"), ("Orchard", "Tower")):
            with self.subTest(project=project):
                self.answers = {"recent_messages": [two], "status": [found({"id": "project-1", "name": project, "environment": project, "device": device})]}
                result = await self.check("read", {"name": "Finder", "what": "messages"}, ("recent_messages", {"agent": "Finder"}), ("status", {"name": "this project"}))
                self.assertEqual(result["error"], "ambiguous")

    # Changing a status
    async def test_all_that_fit_are_for_build_to_find(self):
        done = {"status": "status_changed", "to": "Closed", "changed": 3}
        self.answers = {"change_task_status": [done]}
        given = {"to": "Closed", "agent": "Mira", "status": "unfinished", "project": "Garden"}
        self.assertEqual(await self.check("change_status", given, ("change_task_status", given)), done)
        await self.check("change_status", {"to": "Closed", "agent": "Orchard's agent"}, ("change_task_status", {"to": "Closed", "agent": "Project agent for Orchard"}))

    async def test_a_status_is_changed_by_number_or_for_the_open_task(self):
        for task in ("#212", "212", "this task"):
            with self.subTest(task): await self.check("change_status", {"to": "Done", "task": task}, ("change_task_status", {"to": "Done", "task": task}))

    async def test_a_title_becomes_the_number_of_its_task(self):
        """Build would read "42" and "#41 and #42" as numbers, and a title may be anything."""
        for title in ("soup", "42", "task 42", "#41 and #42", "this task", "in review", "mira", "fix the soup " * 8):
            with self.subTest(title):
                title = title.strip()
                fix = task(60, title.capitalize())
                for rows in ([fix], [fix, task(61, f"cook {title}", status="Done")]):
                    self.answers = {"find_tasks": [found(*rows)]}
                    look = [("find_tasks", {"project": "Garden", "query": words}) for words in dict.fromkeys((title, spelled(title)))]
                    self.answers["find_tasks"] *= len(look)
                    await self.check("change_status", {"to": "Closed", "title": title, "project": "Garden"}, *look, ("change_task_status", {"to": "Closed", "project": "Garden", "task": "#60"}))

    async def test_a_title_that_does_not_name_one_task(self):
        given, look = {"to": "Closed", "title": "soup", "project": "Garden"}, ("find_tasks", {"project": "Garden", "query": "soup"})
        unread = {"error": "failed", "hint": "Try later."}
        for answer, why, choices in ((found(task(1, "Soup"), task(3, "Soup", status="In review")), "ambiguous", [1, 3]), (found(task(1, "Fix the soup recipe")), "no_exact_match", [1]), (found(), "no_exact_match", []),
                                     (found(task(1, "Soup"), note="Build could not read every task there just now, so some may be missing."), "task_list_not_read", None), (unread, "failed", None),
                                     (found(row("task-0001", "Soup")), "ambiguous", [])):
            with self.subTest(why, choices=choices):
                self.answers = {"find_tasks": [answer]}
                result = await self.check("change_status", given, look)
                self.assertEqual((result["error"], choices and [one["number"] for one in result["choices"]]), (why, choices))

    async def test_another_task_with_the_title_may_be_further_down_the_list(self):
        first, look = found(task(1, "Soup"), total=2, next_offset=1), {"project": "Garden", "query": "soup"}
        looks = ("find_tasks", look), ("find_tasks", {**look, "offset": 1})
        for second, why in ((found(task(2, "Soup"), total=2), "ambiguous"), ({"error": "failed"}, "failed")):
            with self.subTest(why):
                self.answers = {"find_tasks": [first, second]}
                self.assertEqual((await self.check("change_status", {"to": "Closed", "title": "soup", "project": "Garden"}, *looks))["error"], why)

    async def test_the_project_may_be_a_part_of_the_title(self):
        """ "Close the task called Log in in Garden" is "Log in" there or "Log in in Garden" somewhere. If there are both, voice asks."""
        short, long = task(1, "Log in"), task(2, "Log in in Garden")
        given = {"to": "Closed", "title": "Log in", "project": "Garden", "whole": "Log in in Garden"}
        looks = ("find_tasks", {"project": "Garden", "query": "Log in"}), ("find_tasks", {"query": "Log in in Garden"})
        for answers, change, why in (([found(short), found()], "#1", None), ([found(), found(long)], None, "missing_target"), ([found(short), found(long)], None, "ambiguous")):
            with self.subTest(change=change, why=why):
                self.answers = {"find_tasks": answers}
                answer = await self.check("change_status", given, *looks, *([("change_task_status", {"to": "Closed", "task": change, "project": "Garden"})] if change else [OPEN_PROJECT] if why == "missing_target" else []))
                self.assertEqual(answer.get("error"), why)

    async def test_a_number_in_a_title_may_be_written_as_a_word(self):
        """What was heard is written in figures, before anybody knows that it is a title."""
        for heard, title in (("tunnel 9", "tunnel nine"), ("9 of the 42 cups", "nine of the forty two cups"), ("route 60", "route sixty")):
            with self.subTest(heard):
                look = [("find_tasks", {"project": "Garden", "query": words}) for words in (heard, title)]
                self.answers = {"find_tasks": [found(), found(task(1, title.capitalize()))]}
                await self.check("change_status", {"to": "Closed", "title": heard, "project": "Garden"}, *look, ("change_task_status", {"to": "Closed", "project": "Garden", "task": "#1"}))

    async def test_a_title_without_a_project_is_only_for_the_open_one(self):
        self.answers = {"find_tasks": [found(task(1, "Soup"))]}
        self.assertEqual((await self.check("change_status", {"to": "Closed", "title": "soup"}, ("find_tasks", {"query": "soup"}), OPEN_PROJECT))["error"], "missing_target")

    async def test_several_numbers_have_one_answer(self):
        closed = lambda **more: {"status": "status_changed", "to": "Closed", "project": "Garden", "changed": 1, "already_there": 0, "failed": 0, "unknown": 0, **more}
        elsewhere = {"error": "task_not_in_open_project", "hint": "Ask which project it is in, by name."}
        both = {"to": "Closed", "task": "#62, #63"}
        self.answers = {"change_task_status": [closed(), closed(changed=0, unknown=1, reason="It was reopened.")]}
        whole = await self.side.do("change_status", both)
        self.assertEqual((whole["changed"], whole["unknown"], whole["project"], whole["reason"], "error" in whole), (1, 1, "Garden", "It was reopened.", False))
        self.answers = {"change_task_status": [closed(), elsewhere]}
        whole = await self.side.do("change_status", both)
        self.assertEqual((whole["changed"], whole["failed"], whole["tasks"][1]["reason"]), (1, 1, "It isn't in the project open on your screen."))
        self.answers = {"change_task_status": [elsewhere, closed()]}
        self.assertEqual((await self.side.do("change_status", both))["error"], "task_not_in_open_project")

    async def test_a_reason_that_build_leaves_out_is_the_whole_answer(self):
        """Once a device isn't shared any more, Build's code still says what was wrong, but nothing may be told or asked about it."""
        given, hint = {"to": "Closed", "task": "#62"}, "That was not done. The reason is left out, because it is about a device that voice may not use any more."
        for error in ("task_not_in_open_project", "missing_target", "no_exact_match", "no_such_number", "ambiguous"):
            with self.subTest(error):
                self.answers = {"change_task_status": [{"error": error, "hint": hint}]}
                self.assertEqual(await self.side.do("change_status", given), {"error": "not_shared", "hint": hint})
        self.answers = {"change_task_status": [{"status": "already_done", "repeated": True, "first_result": {"error": "missing_target", "hint": hint}}]}
        self.assertEqual((await self.side.do("change_status", given))["first_result"]["error"], "not_shared")

    async def test_an_agent_is_never_replaced_by_one_with_a_similar_name(self):
        given = {"to": "Closed", "agent": "Shopbuilder"}
        self.answers = {"change_task_status": [no_match(row("agent-0001", "Shop builder"))]}
        self.assertEqual((await self.check("change_status", given, ("change_task_status", given)))["error"], "no_exact_match")

    async def test_tasks_of_an_agent_are_listed(self):
        await self.check("search", {"kind": "task", "agent": "Mira", "status": "in review"}, ("find_tasks", {"status": "in review", "agent": "Mira"}))
        await self.check("search", {"kind": "task", "agent": "Orchard's agent"}, ("find_tasks", {"agent": "Project agent for Orchard"}))

    async def test_a_list_that_changed_while_it_was_read_may_lack_something(self):
        """It is read a second time. If that doesn't fit either, voice says so."""
        first, moved, last = ({**found(*(task(n, "Gate") for n in numbers)), "total": 4, **more} for numbers, more in (((1, 2), {"next_offset": 2}), ((2, 3), {}), ((3, 4), {})))
        for pages, whole in (([first, moved, first, last], True), ([first, moved, first, moved], False)):
            with self.subTest(whole=whole):
                self.answers = {"find_tasks": pages}
                result = await self.side.do("search", {"kind": "task", "agent": "Mira", "status": "unfinished"})
                self.assertEqual((len(self.answers["find_tasks"]) <= 1, CHANGED in result.get("note", "")), (True, not whole))

    async def test_unfinished_tasks_are_picked_from_all_of_them(self):
        """Build's lists know one status at a time. "In progress" alone said that an agent with a task in review had nothing open."""
        def page(*statuses, **more): return {**found(*(row(f"task-{n:04}", f"Task {n}", status=status) for n, status in statuses)), "total": 12, **more}
        self.answers = {"find_tasks": [page(*((n, "Ready") for n in range(6)), (6, "Done"), next_offset=7, note="5 more not shown."), page((7, "Closed"), *((n, "In review") for n in range(8, 12)))]}
        result = await self.side.do("search", {"kind": "task", "agent": "Mira", "status": "unfinished"})
        self.assertEqual((result["total"], len(result["rows"]), result["next_offset"]), (10, 8, 8))
        self.answers["find_tasks"] = [page((1, "Ready"), (2, "Done"), (3, "In review"))]
        rest = await self.side.do("search", {"kind": "task", "status": "unfinished", "offset": 1})
        self.assertEqual([one["id"] for one in rest["rows"]], ["task-0003"])
        self.answers["find_tasks"] = [page((1, "Done"))]
        none = await self.side.do("search", {"kind": "task", "status": "unfinished"})
        self.assertEqual((none["total"], none["rows"]), (0, []))
        self.answers["find_tasks"] = [{"error": "no_match", "hint": "No such agent."}]
        self.assertEqual((await self.side.do("search", {"kind": "task", "agent": "Nora", "status": "unfinished"}))["error"], "no_match")

    async def test_unfinished_tasks_are_counted_for_each_project(self):
        """Dory counted 40 tasks itself, eight at a time, and asked the agent of the wrong project."""
        def tasks(*places): return found(*({**row(f"task-{n:04}", f"Task {n}", status=status), **place} for n, (status, place) in enumerate(places)))
        orchard, bicycle, here = {"project": "Orchard", "environment": "Desk"}, {"project": "Red Bicycle", "environment": "Desk"}, {"project": "Orchard", "environment": "Rack"}
        self.answers = {"find_tasks": [tasks(*[("Ready", orchard)] * 10, ("Done", bicycle), ("In review", bicycle))]}
        result = await self.side.do("search", {"kind": "task", "status": "unfinished"})
        self.assertEqual((result["open_tasks_in_each_project"], len(result["rows"])), ({"Red Bicycle": 1, "Orchard": 10}, 8))
        self.answers["find_tasks"] = [tasks(("Ready", orchard), ("Ready", here), ("Ready", here))]
        self.assertEqual((await self.side.do("search", {"kind": "task", "status": "unfinished"}))["open_tasks_in_each_project"], {"Orchard on Desk on Laptop": 1, "Orchard on Rack on Laptop": 2})
        self.answers["find_tasks"] = [tasks(("Ready", orchard), ("Ready", orchard), ("Done", bicycle))]
        self.assertNotIn("open_tasks_in_each_project", await self.side.do("search", {"kind": "task", "status": "unfinished"}))

    async def test_too_many_tasks_to_sort_out_come_as_build_gives_them(self):
        def page(at): return {**found(*(row(f"task-{n:04}", f"Task {n}", status="Done") for n in range(at, at + 20))), "total": 90, "next_offset": at + 20}
        self.answers = {"find_tasks": [page(0), page(20), page(8)]}
        result = await self.side.do("search", {"kind": "task", "status": "unfinished", "offset": 8})
        self.assertEqual((result["total"], len(result["rows"])), (90, 8))
        self.assertIn("The total counts finished tasks too.", result["note"])
        self.assertEqual(self.calls[-1], ("find_tasks", {"offset": 8}))

    async def test_hints_name_the_seven_tools(self):
        self.answers = {"answer_request": [{"error": "request_ended", "hint": "Use list_requests, then use read_task with its ID."}]}
        result = await self.side.do("answer_request", {"name": "Gate", "answer": "Yes"})
        self.assertEqual(result["hint"], "Use search, then use read with its ID.")

    async def test_every_tool_is_done_and_every_need_is_a_tool_of_build(self):
        self.assertEqual({t["name"] for t in SEVEN} | {"change_status"}, set(NEEDS))
        for tool in SEVEN:
            self.assertTrue(callable(getattr(self.side, tool["name"])))
        self.assertEqual((await self.side.do("banana", {}))["error"], "invalid_arguments")
        self.assertEqual((await self.side.do("search", ["no"]))["error"], "incomplete")


if __name__ == "__main__":
    unittest.main()
