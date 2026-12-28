"""Do the names in a request for another status still fit what they fitted? An agent or a project may come at any time.

A name only counts once Build has said all the names there are. They are read when the request is made and again right before anything is sent.
If the words, or those that they answer, would mean something else by then, nothing is sent.
"""
import asyncio

import status_grammar as G
import status_words as S

TOOL = "change_status"
NAMES_WAIT = 3.0   # Seconds.
NOT_CHECKED = {"error": "names_not_read", "hint": "Nothing was changed, because the names can't be checked right now. A task's number still works."}
MOVED = {"error": "names_changed", "hint": "Nothing was changed, because the names in Build have just changed. Ask the user to say it again."}


def by_itself(meaning):
    """Do these words need no name? A status may be one too, as long as Build hasn't said what everybody is called."""
    return not (meaning.agent or meaning.status or meaning.title or meaning.unknown) and meaning.project in ("", G.HERE) and bool(meaning.task or meaning.which)


class ChecksNames:
    """The part of a conversation that reads Build's names for a change of status."""

    async def know_names(self, r):
        r.asked = self.open_question(r)
        found = self.understood(r) or self.nearly(r)
        if not found and not r.asked and not S.asks(r.text) or found and all(map(by_itself, found)): return
        r.checked = await self.read_names(r)

    async def read_names(self, r):
        """Reads all of them now. False if some can't be seen."""
        words = {way(text) for text in (r.whole, r.heard, r.cleaned, r.text) for way in (str, G.with_tasks)}
        try:
            async with asyncio.timeout(NAMES_WAIT):
                if self.screen.fetching: await asyncio.wait([self.screen.fetching])   # Only the screen shows whether voice may look names up.
                if not self.sees_names(): return False
                await self.known.fetch(fresh=True)
                said = {name.lower() for text in words for rule in ("said", *(["answer"] if r.asked else [])) for name in G.names_in(text, *self.names_known(), rule)}
                return self.known.whole and await self.known.finished(said)
        except TimeoutError: self.note("names_late")
        return False

    def sees_names(self): return bool(self.screen.now) and {"list_agents", "list_projects"} <= set(self.offered)

    def names_known(self):
        """The names of the agents and of the projects."""
        return {row["name"] for row in self.known.seen.values()}, {place["name"] for place in [*self.projects(), *self.known.projects.values()]}

    def projects(self): return [place for place in self.side.places if place["kind"] == "project"]

    def understood(self, r): return G.readings(r.heard, *self.names_known())

    def nearly(self, r):
        """What it may mean if some words were misheard or were voice's own, or with a name that Build doesn't have."""
        names = self.names_known()
        return next(filter(None, (G.readings(r.text, *names), G.readings(r.cleaned, *names), G.tests_for_tasks(r.heard, *names), G.unknown_names(r.heard, *names))), set())

    def ways(self, r):
        """What it means with the words that were taken for voice's own, and without: first with those right before it, then as it was heard, then without any.
        If it is no request by itself, that is what it means as the answer to voice's question."""
        names, words = self.names_known(), (r.whole, r.heard, r.cleaned)
        if r.which and r.put_together: words = [one.replace(*r.put_together) for one in words]
        found = [G.readings(one, *names) for one in words]
        return found if any(found) or not r.asked else [{r.asked.answered(one, names)} - {None} for one in words]

    def meant_now(self, r):
        """What it means with the names that Build has now, and whose names those are."""
        ways = self.ways(r)
        if not any(ways): ways = [self.nearly(r)]
        names = {name for way in ways for one in way for name in (one.agent, one.project)}
        return ways, {key for key, row in {**self.known.seen, **self.known.projects}.items() if {row["name"], f"Project agent for {row['name']}"} & names}

    def keep_meaning(self, r):
        """What a change or a question before one rests on."""
        if r.meant is None: r.meant = self.meant_now(r)

    async def names_hold(self, call, ready):
        """Why nothing may be sent; None if every name still fits the same. The user may have gone on talking while the names were read."""
        r = call.request
        while call.name == TOOL and not (r.wants and by_itself(r.wants)):
            if not await self.read_names(r): return NOT_CHECKED
            led = r
            while led:
                if led.meant != self.meant_now(led): return MOVED
                led = led.completes
            if ready(): return None
            await self.finished(call)
        return None
