"""What the user sees while they talk: Dory is told in one line.

It is fetched at the first words of a request, so that nothing has to wait for it. All names and questions in it were written by others.
Dory reads them as information, without the square brackets that only the app's own words are in.
"""
import asyncio, json, time

from build_side import identity
from questions import Question
from what_changed import called, in_order, joined, same, tidy, told

ANSWER = 3.0   # Longest wait for Build's answer. The user may have set lookups to Ask, and then every fetch puts a question on the screen...
FAILURES = 2   # ...so it isn't tried again after this many went unanswered.
TRIES = 3      # How often it is tried when one of these comes back.
NOT_AN_ANSWER = ("dropped", "stale")
WAIT = .2      # How long a request waits for it at most.
OLD = 1.0      # The screen is checked again after this long.
PATH = 80      # Characters.
UNCHANGED = "[Screen unchanged]"
UNREAD = "[On screen: couldn't be read just now.]"
KINDS = ("agent", "task", "workspace", "project")
CHAT = ("agent", "task")


def seen(part):
    """What the chat panel or the workspace area shows. A device that the user has hidden isn't spoken of."""
    return part if part and not part.get("hidden") else {}


class Screen:
    """What Build says is open."""

    def __init__(self, context, waiting=()):
        self.list_of_chats = context.get("in_front") == "inbox"   # On a phone it covers the rest.
        if self.list_of_chats: context = {**context, **dict.fromkeys(["chat_panel", "workspace_area", *KINDS[:3]])}
        self.context = context
        rows = {kind: context.get(kind) or self.only_one(kind) for kind in KINDS}
        self.rows = {kind: row for kind, row in rows.items() if isinstance(row, dict) and row.get("id")}
        self.chat, self.page = seen(context.get("chat_panel")), seen(context.get("workspace_area"))
        self.hidden = any((context.get(part) or {}).get("hidden") for part in ("chat_panel", "workspace_area"))
        self.front, self.told = context.get("in_front", "both"), "questions_on_screen" in context
        shown = context["questions_on_screen"] if self.told else self.of_what_is_open(waiting)
        self.questions = [Question(row) for row in shown if row.get("id")]
        self.more = context.get("more_questions_on_screen", 0) if self.told else 0
        self.waiting = max(max(len(waiting), context.get("requests_waiting_on_user") or 0) - len(self.questions) - self.more, 0)   # Those that are not on screen.

    def of_what_is_open(self, waiting):
        """Build doesn't say yet which questions can be seen, so it is those of the open chat and task."""
        names = {self.rows[kind].get("name") for kind in CHAT if kind in self.rows} - {None}
        return [row for row in waiting if row.get("name") in names or row.get("task") in names]

    @property
    def named(self):
        """All that the line names: what is open, and what was open before it changed."""
        return [*self.rows.values(), *(row for kind in KINDS for row in self.open_as_they_spoke(kind))]


    @property
    def names(self): return {row["id"]: row["name"] for row in self.named if row.get("name")}

    def unsure(self, kind):
        """Has more than one been open since the user began to speak?"""
        return len(self.open_as_they_spoke(kind)) > 1

    def open_as_they_spoke(self, kind):
        """Build lists them if what is open changed as the user spoke, also if there was nothing open before."""
        return [row for row in self.context.get(f"{kind}s_open_while_user_spoke") or [] if row.get("id")]

    def open_now(self, kind):
        """A chat can also be that of a task."""
        row, shown = self.context.get(kind), self.chat if kind == "agent" else self.page if self.page.get("of") == kind else {}
        return shown if shown.get("id") and not same(row, shown) else row


    def as_they_spoke(self, kind): return in_order(self.open_as_they_spoke(kind), self.open_now(kind))


    def since(self, first):
        """What was open at the `first` look belongs to it too. The app itself tells only which agents and projects were."""
        changed = {}
        for kind in KINDS:
            before, after = (screen.as_they_spoke(kind) or list(filter(None, [screen.open_now(kind)])) for screen in (first, self))
            rows = joined(before, after)
            if kind == "agent" and all(identity(row["id"]) == "task" for row in rows): continue   # It is told as a change of the task.
            if len(rows) > 1 or bool(before) != bool(self.open_now(kind)): changed[f"{kind}s_open_while_user_spoke"] = rows
        return {**self.context, **changed}


    def only_one(self, kind):
        found = self.open_as_they_spoke(kind)
        return found[0] if len(found) == 1 else None

    # In words
    def line(self):
        parts = ["the list of chats" if self.list_of_chats else None, self.about_chat(), self.about_page(), self.about("project")]
        found = "; ".join(filter(None, parts)) or ("the user has hidden what is open" if self.hidden else "nothing is open")
        said = [f"On screen: {found}.", *map(self.about_question, self.questions)]
        if self.more: said.append(f"{self.more} more questions are on screen.")
        if self.waiting: said.append(f"{'' if self.questions else 'No question is on screen, but '}{self.waiting} {'more ' * bool(self.questions)}{'waits' if self.waiting == 1 else 'wait'} for the user elsewhere.")
        return f"[{' '.join(said)}]"

    def about(self, kind):
        row = self.rows.get(kind)
        return self.about_change(kind) or row and called(kind, row)

    def about_change(self, kind):
        """What was open since the user began to speak, if that changed."""
        now = self.open_now(kind)
        closed = not now and "chat_panel" in self.context and not self.hidden   # An older app doesn't say what the panel shows.
        return told(kind, self.as_they_spoke(kind), now, closed)


    def about_chat(self):
        """Whose chat is open. An agent's and a task's chat are both in the chat panel."""
        behind = " (behind the page)" if self.front == "workspace" else ""
        if change := self.about_change("agent"): return change
        kind = {"task_chat": "task"}.get(self.chat.get("shows"), "agent")
        if self.about_change(kind): return None   # It is told with the page.
        if kind in self.rows: return f"the chat with {self.about(kind)}{behind}" if kind == "agent" else f"the chat of {self.about(kind)}{behind}"
        return f"the chat with \"{tidy(self.chat['name'])}\"{behind}" if self.chat.get("name") else None

    def about_page(self):
        if not self.page: return "; ".join(filter(None, map(self.about, ("task", "workspace")))) or None
        page, of, name = tidy(self.page.get("page", "")), self.page.get("of"), tidy(self.page.get("name", ""))
        changes = [change for kind in ("task", "workspace") if (change := self.about_change(kind))]
        whose = None if of in KINDS and self.about_change(of) else self.about(of) if of in self.rows else f"{of} \"{name}\"" if of and name else None
        file = self.page.get("file") and f"file {tidy(self.page['file'], PATH)}" + (f" at line {self.page['line']}" if self.page.get("line") else "")
        behind = "behind the chat" if self.front == "chat" else None
        return "; ".join([", ".join(filter(None, [f"the {page} page" + (f" of {whose}" if whose else ""), file, behind])), *changes])

    @staticmethod
    def about_question(question):
        who = " about ".join(filter(None, [tidy(question.by), f'"{tidy(question.about)}"' if question.about else ""]))
        options = "; ".join(f"{at}. {tidy(option)}" for at, option in enumerate(question.options, 1))
        return f"Question on screen from {who}: \"{tidy(question.text, question.SHOWN)}\"" + (f" Options: {options}." if options else "")


class OnScreen:
    """Fetches what is on screen for each request. `use`: calls one of Build's tools; None means no answer."""

    def __init__(self, use, note):
        self.use, self.note, self.offered = use, note, set()
        self.now, self.at, self.fetching, self.failures = None, 0.0, None, 0
        self.refused = False   # The last failure was an answer, such as that the user said no.
        self.last = None   # The message with the line that "unchanged" is about, and that line.

    async def fetch(self, again=False):
        """`again`: what was seen before in this request stays, and counts until the answer comes."""
        first, begun, failures = self.now if again else None, time.monotonic(), self.failures
        self.now, self.at, self.refused = first, begun, False
        context = await self.ask("get_context")
        if again: self.failures = failures   # One request counts once.
        facts = {"again": True} if again else {}
        if not context: return self.note("screen", seconds=time.monotonic() - begun, failed=True, given_up=self.failures >= FAILURES, **facts)
        if first: context = Screen(context).since(first)
        self.now, self.at = Screen(context), time.monotonic()
        if not self.now.told and "list_requests" in self.offered:
            found = await self.ask("list_requests") or {}
            self.now = Screen(context, found.get("rows") or [])
        self.note("screen", seconds=time.monotonic() - begun, open=len(self.now.rows), questions=len(self.now.questions), told=self.now.told, **facts)

    async def ask(self, tool, arguments=None):
        for _ in range(TRIES):
            answer = await self.use(tool, json.dumps(arguments or {}), ANSWER)
            if answer is None or answer.get("error") not in NOT_AN_ANSWER: break
        else: return None  # It says nothing about whether voice may look.
        if answer and "error" not in answer: return answer
        self.failures += 1
        self.refused = bool(answer)
        return None

    @property
    def wants_another(self):
        """Should it be looked at again? Also if it couldn't be read, unless that was refused."""
        return bool(self.possible and self.fetching and self.fetching.done() and not self.refused and time.monotonic() - self.at > OLD)


    @property
    def possible(self): return "get_context" in self.offered and self.failures < FAILURES

    async def ready(self):
        """What is on screen, if that is known in time."""
        if self.fetching and not self.fetching.done(): await asyncio.wait([self.fetching], timeout=WAIT)
        return self.now

    def add_to(self, message, messages):
        """Puts it before the user's words. It is written out again when it has changed, or when what it said before is forgotten."""
        if not self.now: return self.add_unread(message)
        line = self.now.line()
        same = self.last and self.last[1] == line and any(one is self.last[0] for one in messages)
        if not same: self.last = message, line
        message["content"] = f"{UNCHANGED if same else line}\n{message['content']}"

    def add_unread(self, message):
        """Without it Dory would not know that it has nothing to go by for "this agent"."""
        if "get_context" not in self.offered: return
        self.last = None
        message["content"] = f"{UNREAD}\n{message['content']}"
