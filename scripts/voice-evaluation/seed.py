"""Fills the test bridges with the made-up account, through the app's own API."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sqlite3
import subprocess

import agent_voice
from cases import PROJECT_AGENT

MODEL = {"provider": "claude", "model": "claude-opus-5-6", "effort": "high"}
GIT = ["git", "-c", "user.name=Example", "-c", "user.email=example@example.com"]
# Without the settings of whoever runs the suite, whose key would otherwise sign the made-up commits.
NO_GIT_SETTINGS = {"GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null"}


def seed(servers, devices):
    """Returns what was made on each device, by its name in the account."""
    seeders = [DeviceSeeder(bridge, device) for bridge, device in zip(servers.bridges, devices, strict=True)]
    with ThreadPoolExecutor() as pool:
        list(pool.map(DeviceSeeder.add_environments, seeders))
        # This restarts bridges, and a server ends with the thread that started it, so not in the pool.
        for seeder in seeders:
            seeder.number_tasks()
        list(pool.map(DeviceSeeder.add_everyone, seeders))
    return seeders


class DeviceSeeder:
    def __init__(self, bridge, device):
        self.bridge = bridge
        self.device = device
        self.projects = {}
        self.workspaces = {}
        self.tasks = {}
        self.chats = {}

    def add_environments(self):
        with self.bridge.api() as api:
            for environment in self.device["environments"]:
                self.add_environment(api, environment)

    def add_everyone(self):
        with self.bridge.api() as api:
            for project in self.each_project():
                self.add_agents(api, project)

    def each_project(self):
        return [project for environment in self.device["environments"] for project in environment["projects"]]

    def add_environment(self, api, environment):
        source = self.bridge.home / "code" / environment["name"].lower()
        make_repository(source)
        first, *others = environment["projects"]
        made = api.finish("environment.create", name=environment["name"], sources=[{"path": str(source)}],
                          project={"name": first["name"], "workspace": {"name": first_workspace(first)}})
        self.add_contents(api, first, made)
        for project in others:
            self.add_contents(api, project, api.finish(
                "environment.create_project", environment_id=made["environment"]["environment_id"],
                name=project["name"], workspace={"name": first_workspace(project)}))

    def add_contents(self, api, project, made):
        name = project["name"]
        project_id = self.projects[name] = made["project"]["project_id"]
        self.workspaces[name, first_workspace(project)] = made["workspace"]["workspace_id"]
        for workspace in project.get("workspaces", [])[1:]:
            made = api.call("workspace.create", project_id=project_id, name=workspace["name"])
            self.workspaces[name, workspace["name"]] = made["workspace_id"]
        for task in project["tasks"]:
            self.tasks[name, task["title"]] = self.add_review(api, name, task) if "changes" in task else \
                api.call("tasks.create", project_id=project_id, title=task["title"], status="backlog")["task"]["id"]

    def add_review(self, api, project, task):
        """A task that is a review of files changed in the project's first workspace, as an agent would open it."""
        workspace = next(each for (name, _), each in self.workspaces.items() if name == project)
        folder = checkout(api.call("workspace.get", workspace_id=workspace))
        for file in task["changes"]:
            (folder / file).write_text("Changed\n")
        commit(folder, task["title"])
        api.call("tasks.review.open", workspace_id=workspace, request_id="review", title=task["title"], description="")
        return next(each["id"] for each in api.call("tasks.list", project_id=self.projects[project])["tasks"]
                    if each["title"] == task["title"])

    def number_tasks(self):
        """Task numbers count up from one, so a larger one has to be written into the stopped bridge's store."""
        numbers = {self.tasks[project["name"], task["title"]]: task["number"]
                   for project in self.each_project() for task in project["tasks"] if "number" in task}
        if not numbers:
            return
        self.bridge.stop()
        with sqlite3.connect(self.bridge.home / "tasks/build.db") as store:
            for task, number in numbers.items():
                [record] = store.execute("SELECT record FROM tracker_tasks WHERE id = ?", (task,)).fetchone()
                record = json.dumps({**json.loads(record), "number": number})
                store.execute("UPDATE tracker_tasks SET number = ?, record = ? WHERE id = ?", (number, record, task))
        store.close()
        self.bridge.start()

    def add_agents(self, api, project):
        name = project["name"]
        for workspace in project.get("workspaces", []):
            if "agent" in workspace:
                self.add_worker(api, name, workspace)
        entity = api.call("project.ensure_conversation", project_id=self.projects[name])["entity_id"]
        [agent] = api.call("agent.list", entity_id=entity)["agents"]
        self.chats[name, PROJECT_AGENT] = {"entity": entity, "agent": agent["id"]}
        for task in project["tasks"]:
            if "asks" in task:
                self.assign(api, name, task, {"kind": "project_agent"})
                self.ask(name, task)
            elif task["status"] == "in_review" and "changes" not in task:
                api.call("tasks.update", task_id=self.tasks[name, task["title"]], status=task["status"])

    def add_worker(self, api, project, workspace):
        workspace_id = self.workspaces[project, workspace["name"]]
        entity = api.call("workspace.ensure_conversation", workspace_id=workspace_id)["entity_id"]
        agent = api.call("agent.add", entity_id=entity, name=workspace["agent"], **MODEL)["agent"]["id"]
        self.chats[project, workspace["agent"]] = {"entity": entity, "agent": agent, "workspace": workspace_id}
        self.assign(api, project, {"title": workspace["working_on"], "status": "in_progress"},
                    {"kind": "agent", "agent_id": agent})

    def assign(self, api, project, task, assignee):
        task_id = self.tasks[project, task["title"]]
        api.call("tasks.assign", task_id=task_id, assignee=assignee)
        api.call("tasks.update", task_id=task_id, status=task["status"])

    def ask(self, project, task):
        agent_voice.comment(self.bridge.home / "agents", self.chats[project, PROJECT_AGENT]["agent"],
                            self.tasks[project, task["title"]], task["asks"])


def first_workspace(project):
    return project.get("workspaces", [{"name": "main"}])[0]["name"]


def make_repository(folder):
    folder.mkdir(parents=True)
    (folder / "README.md").write_text(f"# {folder.name.title()}\n")
    git(folder, "init", "-q", "-b", "main")
    commit(folder, "Start")


def commit(folder, message):
    git(folder, "add", ".")
    git(folder, "commit", "-qm", message)


def git(folder, *command):
    environment = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
    subprocess.run([*GIT, *command], cwd=folder, check=True, env={**environment, **NO_GIT_SETTINGS})


def checkout(workspace):
    """The git folder of a workspace, found among everything the bridge says about it."""
    return next(Path(text) for text in texts(workspace) if text.startswith("/") and (Path(text) / ".git").exists())


def texts(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict | list):
        for each in value.values() if isinstance(value, dict) else value:
            yield from texts(each)
