"""The seeded account as it is now, read back through the bridges, and what changed in it."""

import asyncio
from datetime import datetime
import re
import time

import agent_voice
from cases import PROJECT_AGENT

ASK_SECONDS = 10
# How the bridge itself recognises its own reminders about tasks nobody looks after.
REMINDER_ENDS = "This task custody notice is from Build."


class World:
    def __init__(self, servers, seeders, account):
        self.account = account
        self.seeders = seeders
        self.apis = [bridge.api() for bridge in servers.bridges]
        self.names = {}
        for seeder in seeders:
            self._name(seeder)

    def _name(self, seeder):
        """Each bridge counts its projects from one, so an id means something only on its own device."""
        names = self.names[seeder.bridge.id] = {}
        for project, each in seeder.projects.items():
            names[each] = {"project": project}
        for (project, _), each in seeder.workspaces.items():
            names[each] = {"project": project}
        for (project, title), each in seeder.tasks.items():
            names[each] = {"project": project, "task": title}
        for (project, agent), chat in seeder.chats.items():
            names[chat["agent"]] = {"project": project, "agent": agent}

    def seeder_of(self, project):
        return next(seeder for seeder in self.seeders if project in seeder.projects)

    def address(self, target):
        """The page of a project, task or chat, and how to tell that it has opened."""
        project = target["project"]
        seeder = self.seeder_of(project)
        page = f"#/device/{seeder.bridge.id}/project/{seeder.projects[project]}"
        if "task" in target:
            return {"hash": f"{page}/tasks/{seeder.tasks[project, target['task']]}", "sees": target["task"]}
        if "agent" in target:
            agent = seeder.chats[project, target["agent"]]["agent"]
            return {"hash": f"{page}?agent={agent}", "agent": agent}
        return {"hash": page, "sees": project}

    def asked(self):
        """The tasks whose agent is waiting for an answer from the person."""
        return [{"project": project["name"], "task": task["title"]}
                for seeder in self.seeders for project in seeder.each_project()
                for task in project["tasks"] if "asks" in task]

    def question(self, target):
        return next(task["asks"] for project in self.seeder_of(target["project"]).each_project()
                    if project["name"] == target["project"]
                    for task in project["tasks"] if task["title"] == target["task"])

    def question_address(self, target):
        """The page of a task that asks, and the comment that shows it has the question as it was last asked."""
        task = self.seeder_of(target["project"]).tasks[target["project"], target["task"]]
        timeline = self._api(target["project"]).read("tasks.get", task_id=task)["timeline"]
        asked = [entry["id"] for entry in timeline if entry["type"] == "comment" and entry["body"] == self.question(target)]
        return {"hash": self.address(target)["hash"], "comment": asked[-1]}

    async def read(self):
        each = await asyncio.gather(*(asyncio.to_thread(self._read, *pair) for pair in zip(self.apis, self.seeders)))
        return {kind: {key: value for device in each for key, value in device[kind].items()} for kind in ("tasks", "messages", "settled")}

    def _read(self, api, seeder):
        tasks, messages, settled = {}, {}, {}
        for project, project_id in seeder.projects.items():
            for task in api.read("tasks.list", project_id=project_id)["tasks"]:
                tasks[task["id"]] = {**{key: task[key] for key in ("title", "body", "status", "state", "assignee")},
                                     "project": project, "touched": task["last_activity_ms"]}
            settled |= {(project, alert["id"]): alert for alert in settled_by_the_person(api, project_id)}
        for (project, agent), chat in seeder.chats.items():
            page = api.read("thread.page", entity_id=chat["entity"], agent_id=chat["agent"])
            for message in from_the_person(page["items"]):
                messages[project, agent, message["id"]] = message["body"]
        return {"tasks": tasks, "messages": messages, "settled": settled}

    async def effects(self, before, after):
        """What the person's words changed, as the scoring describes it."""
        sent = [{"kind": "send", "project": project, "agent": agent, "text": text}
                for (project, agent, each), text in after["messages"].items() if (project, agent, each) not in before["messages"]]
        settled = [self._settled(project, alert, after["tasks"])
                   for (project, each), alert in after["settled"].items() if (project, each) not in before["settled"]]
        found = sent + settled + [effect for task, now in after["tasks"].items()
                        for effect in await self._task_effects(task, before["tasks"].get(task), now)]
        return [{**effect, "device": self.account.device_of(effect["project"])} for effect in found]

    def _settled(self, project, alert, tasks):
        """A question ends by being answered, or by being dismissed, which no case asks for."""
        task = alert["source"].get("task_id")
        name = tasks[task]["title"] if task else "a chat"
        about = {"project": project, "task": name, "id": task}
        if task and alert["state"] == "answered":
            return {**about, "kind": "answer", "text": alert["resolution"].get("text", "")}
        return {**about, "kind": "other", "what": f"the question on {name}"}

    async def _task_effects(self, task, was, now):
        about = {"project": now["project"], "task": now["title"], "id": task}
        if was is None:
            return [{**about, "kind": "file", "title": now["title"], "body": now["body"],
                     "text": f"{now['title']}\n{now['body']}"}]
        if now["touched"] == was["touched"]:
            return []
        changed = [{**about, "kind": "other", "what": f"the {key} of {was['title']}"}
                   for key in ("title", "body", "status", "state", "assignee") if now[key] != was[key]]
        timeline = (await asyncio.to_thread(self._api(now["project"]).call, "tasks.get", task_id=task))["timeline"]
        return changed + [{**about, "kind": "answer", "text": entry["body"]} for entry in timeline
                          if entry["type"] == "comment" and entry["author"]["kind"] == "user"
                          and milliseconds(entry["created_at"]) > was["touched"]]

    def _api(self, project):
        return self.apis[self.seeders.index(self.seeder_of(project))]

    def page(self, state):
        """What the app is showing: the page in its address, and the chat beside it."""
        parts = re.split(r"[/?=&]", state["hash"])
        here = next((self.names[part] for part in parts if part in self.names), {})
        page = {key: value for part in parts for key, value in here.get(part, {}).items() if key != "agent"}
        agent = (state["chat"] or "::").split(":")[1]
        return {"page": page, "chat": next((names[agent] for names in self.names.values() if agent in names), None)}

    def shown(self, target):
        """What the page of a target shows once it is complete. Without a named agent, the project's own comes beside it."""
        return {"page": {key: target[key] for key in ("project", "task") if key in target},
                "chat": {"project": target["project"], "agent": target.get("agent", PROJECT_AGENT)}}

    def opened(self, was, now):
        page = now["page"] if now["page"] != was["page"] else {}
        chat = now["chat"] if now["chat"] != was["chat"] else None
        if page and chat and page["project"] == chat["project"]:
            return [{"kind": "open", **page, **chat}]
        return [{"kind": "open", **each} for each in (page, chat) if each]

    async def undo(self, effects):
        """Puts tasks and questions back. Sent messages stay in their chats; no case reads those."""
        for effect in effects:
            if effect["kind"] == "file":
                await asyncio.to_thread(self._api(effect["project"]).call, "tasks.close", task_id=effect["id"])
        answered = {effect["id"]: effect for effect in effects if effect["kind"] == "answer"}
        for effect in answered.values():
            await asyncio.to_thread(self._ask_again, effect)
        return [{"project": effect["project"], "task": effect["task"]} for effect in answered.values()]

    def _ask_again(self, effect):
        project, seeder = effect["project"], self.seeder_of(effect["project"])
        agent = seeder.chats[project, PROJECT_AGENT]["agent"]
        agent_voice.comment(seeder.bridge.home / "agents", agent, effect["id"], self.question(effect))
        deadline = time.monotonic() + ASK_SECONDS
        while not self._api(project).read("tasks.get", task_id=effect["id"])["task"]["has_pending_asks"]:
            if time.monotonic() > deadline:
                raise TimeoutError(f"{effect['task']} is not asking again")
            time.sleep(0.1)


def settled_by_the_person(api, project_id):
    """The alerts a person ended. Before Build had them, answering was a comment on the task."""
    more = {} if api.has("alerts.list") else None
    while more is not None:
        page = api.read("alerts.list", project_id=project_id, states=["answered", "cleared"], **more)
        yield from (alert for alert in page["alerts"] if alert["resolution"]["by"]["kind"] == "user")
        more = {"cursor": page["next_cursor"]} if page["next_cursor"] else None


def from_the_person(items):
    """Build itself also writes to agents, for instance when a task is assigned or left alone for a while."""
    messages = [item["data"] for item in items if item["type"] == "message"]
    return [message for message in messages if message["role"] == "user" and "from_task" not in message
            and not message["body"].endswith(REMINDER_ENDS)]


def milliseconds(moment):
    return int(datetime.fromisoformat(moment).timestamp() * 1000)
