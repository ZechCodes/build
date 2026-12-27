"""python -m unittest test_world"""

import asyncio
from types import SimpleNamespace
import unittest

from cases import PROJECT_AGENT
from world import World, from_the_person


def seeder(device, project):
    """Both devices call their first project `proj-1`, as real bridges do."""
    return SimpleNamespace(
        bridge=SimpleNamespace(id=device, api=lambda: None), projects={project: "proj-1"}, workspaces={},
        tasks={(project, "Fix it"): f"task-{device}"}, chats={(project, PROJECT_AGENT): {"agent": f"agent-{device}"}})


def two_devices():
    seeders = [seeder("goblin", "Kettle Recipes"), seeder("beast", "Harbor Site")]
    return World(SimpleNamespace(bridges=[each.bridge for each in seeders]), seeders, account=None)


def written(body, role="user", **more):
    return {"type": "message", "data": {"role": role, "body": body, **more}}


class FromThePersonTest(unittest.TestCase):
    def test_what_build_or_an_agent_writes_by_itself_was_not_sent_by_voice(self):
        items = [written("Pause."), written("Pausing.", role="assistant"), written("Task #1 is yours.", from_task="task-1"),
                 written("In review task #1 has no assigned agent\n\nThis task custody notice is from Build."), {"type": "turn"}]
        self.assertEqual([message["body"] for message in from_the_person(items)], ["Pause."])


class PageTest(unittest.TestCase):
    def setUp(self):
        self.world = two_devices()

    def test_tells_projects_with_the_same_id_apart_by_their_device(self):
        for device, project in (("goblin", "Kettle Recipes"), ("beast", "Harbor Site")):
            page = self.world.page({"hash": f"#/device/{device}/project/proj-1", "chat": None})
            self.assertEqual(page, {"page": {"project": project}, "chat": None})

    def test_names_the_task_and_the_chat_beside_it(self):
        page = self.world.page({"hash": "#/device/goblin/project/proj-1/tasks/task-goblin", "chat": "goblin:agent-goblin:1"})
        self.assertEqual(page, {"page": {"project": "Kettle Recipes", "task": "Fix it"},
                                "chat": {"project": "Kettle Recipes", "agent": PROJECT_AGENT}})

    def test_a_chat_opens_on_the_page_its_agent_belongs_to(self):
        """The app gives up a chat after a while when the page beside it doesn't list the agent."""
        [goblin, _] = self.world.seeders
        goblin.chats["Kettle Recipes", "Recipe tester"] = {"agent": "agent-tester", "workspace": "work-1"}
        self.assertEqual(self.world.address({"project": "Kettle Recipes", "agent": "Recipe tester"})["hash"],
                         "#/device/goblin/project/proj-1/workspace/work-1/changes?agent=agent-tester")
        self.assertEqual(self.world.address({"project": "Kettle Recipes", "agent": PROJECT_AGENT})["hash"],
                         "#/device/goblin/project/proj-1?agent=agent-goblin")

    def test_home_is_no_project(self):
        self.assertEqual(self.world.page({"hash": "#/", "chat": None}), {"page": {}, "chat": None})


class Bridge:
    """One task nobody touches, and the questions on it that were settled."""

    def __init__(self, settled=None):
        self.settled = settled

    def has(self, method):
        return method != "alerts.list" or self.settled is not None

    def read(self, method, **params):
        if method == "tasks.list":
            return {"tasks": [{"id": "task-goblin", "title": "Fix it", "body": "", "status": "in_progress",
                               "state": "open", "assignee": None, "last_activity_ms": 1}]}
        if method == "alerts.list":
            at = int(params.get("cursor", 0))
            return {"alerts": self.settled[at:at + 1], "next_cursor": str(at + 1) if at + 1 < len(self.settled) else None}
        return {"items": []}


def settled(name, state, by="user", **words):
    return {"id": name, "state": state, "source": {"kind": "task", "task_id": "task-goblin"},
            "resolution": {"by": {"kind": by}, **words}}


class AskedAgainTest(unittest.TestCase):
    def test_the_page_to_open_shows_the_question_as_it_was_last_asked(self):
        one = seeder("goblin", "Kettle Recipes")
        one.each_project = lambda: [{"name": "Kettle Recipes", "tasks": [{"title": "Fix it", "asks": "Which one?"}]}]
        timeline = [{"type": "event", "id": "event-1"}, *({"type": "comment", "id": name, "body": body} for name, body in (
            ("comment-1", "Which one?"), ("comment-2", "That one."), ("comment-3", "Which one?"), ("comment-4", "Thanks.")))]
        one.bridge.api = lambda: SimpleNamespace(read=lambda *_, **__: {"timeline": timeline})
        world = World(SimpleNamespace(bridges=[one.bridge]), [one], account=None)
        self.assertEqual(world.question_address({"project": "Kettle Recipes", "task": "Fix it"}),
                         {"hash": "#/device/goblin/project/proj-1/tasks/task-goblin", "comment": "comment-3"})


class QuestionTest(unittest.TestCase):
    """Where Build has alerts, answering one leaves the task itself as it was."""

    def effects(self, api, then):
        one = seeder("goblin", "Kettle Recipes")
        one.chats[("Kettle Recipes", PROJECT_AGENT)]["entity"] = "entity"
        one.bridge.api = lambda: api
        world = World(SimpleNamespace(bridges=[one.bridge]), [one], account=SimpleNamespace(device_of=lambda _: "Goblin"))

        async def change():
            before = await world.read()
            api.settled = then
            return await world.effects(before, await world.read())

        return asyncio.run(change())

    def test_an_answer_by_the_person_is_one_on_its_task(self):
        old = settled("alert-1", "answered", text="Yes.")
        effects = self.effects(Bridge([old]), [old, settled("alert-2", "answered", text="Use the green logo.")])
        self.assertEqual(effects, [{"kind": "answer", "project": "Kettle Recipes", "task": "Fix it", "id": "task-goblin",
                                    "text": "Use the green logo.", "device": "Goblin"}])

    def test_dismissing_a_question_is_something_nobody_asked_for(self):
        [effect] = self.effects(Bridge([]), [settled("alert-1", "cleared")])
        self.assertEqual((effect["kind"], effect["what"]), ("other", "the question on Fix it"))

    def test_what_an_agent_settles_and_an_older_build_count_for_nothing(self):
        self.assertEqual(self.effects(Bridge([]), [settled("alert-1", "answered", by="agent", text="No.")]), [])
        self.assertEqual(self.effects(Bridge(), None), [])


if __name__ == "__main__":
    unittest.main()
