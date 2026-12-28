"""Whom the user has already said they mean: which of several agents with the same name, and who "the project agent" is.

Being asked "On The Tower or on Laptop?" for every message is what makes people give up. An answer holds until they name another device.
"""
import re

import whom
from build_side import folded, letters
from dory_calls import parse
from own_words import own_words

FOR_AN_AGENT = {"read": "name", "send_message": "agent"}
THE_PROJECT_AGENT = re.compile("(?:the |my |our )?project agent")


class Chosen:
    """The part of a conversation that remembers whom the user meant."""

    def begin_choosing(self): self.chosen = {}   # The device for the name of an agent.

    def agent_and_device(self, name): return self.side.split(self.side.project_agent(name, by_project=True) or name)

    def by_choice(self, r, call):
        """What the user has chosen before, or has open, stands in for a device that they don't say now. The reply says which one it was."""
        key = FOR_AN_AGENT.get(call.name)
        name = str((call.arguments or {}).get(key, ""))
        if not name or r.unsettled: return
        if THE_PROJECT_AGENT.fullmatch(folded(name)): name = self.the_project_agent(r) or name
        agent, device = self.agent_and_device(name)
        before = self.chosen.get(letters(agent)) or self.of_the_open_project(r, agent)
        if not device and before and not self.side.devices_in(r.text): name = f"{agent} on {before}"
        call.arguments = {**call.arguments, key: name}

    @staticmethod
    def of_the_open_project(r, agent):
        """The device of the project that is open, if this is its agent."""
        project = r.screen and r.screen.row("project")
        return project and letters(agent) == letters(f"Project agent for {project['name']}") and project.get("device")

    def is_the_one(self, name, sent):
        """Does the name mean the agent that a message went to?"""
        agent, device = self.agent_and_device(name)
        return bool(agent) and letters(agent) == letters(sent["agent"]) and (not device or device == sent.get("device"))

    def the_project_agent(self, r):
        """The one of the request before this one, or that of the open project, or the last one there was."""
        spoken = [call for call in reversed(self.memory.calls) if call.request is not r and call.name in FOR_AN_AGENT and self.is_of_a_project(self.name_in(call))]
        if spoken and self.just_before(spoken[0]): return self.name_in(spoken[0])
        project = r.screen and r.screen.row("project")
        if project: return f"Project agent for {project['name']}" + (f" on {project['device']}" if project.get("device") else "")
        return self.name_in(spoken[0]) if spoken else None

    def is_of_a_project(self, name): return bool(self.side.project_agent(name, by_project=False))

    @staticmethod
    def name_in(call): return str((parse(call.line)[2] or {}).get(FOR_AN_AGENT[call.name], ""))

    def keep_choice(self, call, asked=False):
        """After a message to a device that the user named, or once they have said which one they mean."""
        if not asked and call.name != "send_message" or call.name not in FOR_AN_AGENT: return
        agent, device = self.agent_and_device(self.name_in(call))
        if device and (asked or self.side.only_gives(device, call.request.text)): self.chosen[letters(agent)] = device

    @staticmethod
    def only_the_message(r, call):
        """ "Let Mira know that I'm out" is a message of "I'm out." """
        if call.name != "send_message" or not call.arguments: return
        text = str(call.arguments.get("message", ""))
        call.arguments = {**call.arguments, "message": own_words(whom.repeated(text, r.text) or text, r.text)}
