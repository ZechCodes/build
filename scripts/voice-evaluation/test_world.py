"""python -m unittest test_world"""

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

    def test_home_is_no_project(self):
        self.assertEqual(self.world.page({"hash": "#/", "chat": None}), {"page": {}, "chat": None})


if __name__ == "__main__":
    unittest.main()
