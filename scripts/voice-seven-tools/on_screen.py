"""What the user sees while they talk: Dory is told in one line, and "this task" goes to Build by its ID.

It is fetched at the first words of a request, so that nothing has to wait for it. All names and questions in it were written by others.
Dory reads them as information, without the square brackets that only the app's own words are in.
"""
import asyncio, json, re, time

from build_side import letters
from questions import Question, short

ANSWER = 3.0   # Longest wait for Build's answer. The user may have set lookups to Ask, and then every fetch puts a question on the screen...
FAILURES = 2   # ...so it isn't tried again after this many went unanswered.
TRIES = 3      # How often it is tried when the user talks over it.
WAIT = .2      # How long a request waits for it at most.
NAME, PATH = 80, 80  # Characters.
UNCHANGED = "[Screen unchanged]"
KINDS = ("agent", "task", "workspace", "project")
CHAT, PAGE = ("agent", "task"), ("task", "workspace", "project")
LEAD = r"(?:(?:and|so|now|then|okay|ok|well|hey|please|(?:can you |could you )?tell me) )*"
NOUN = rf"(?P<noun>(?:project )?agent|chat|{'|'.join(KINDS[1:])})"
# "This agent", "the open task" and "the task on screen".
THIS = re.compile(rf"\b(?:(?:this|the (?:current|open|currently open)) {NOUN}|(?:the )?{NOUN.replace('noun', 'shown')} (?:on (?:the |my )?screen|i'm looking at|i have open))\b", re.I)
HERE = re.compile(r"(?:this(?: one)?|it|here|the (?:current|open) one|)", re.I)
IN_HERE = re.compile(r"\b(?:here|in this(?: one)?)\b", re.I)
STATUS = re.compile(rf"{LEAD}(?:what(?:'s| is) (?:the )?(?:status|state|progress) (?:of|on|with)|what(?:'s| is) (?:going on|happening) (?:with|in|on)|how(?:'s| is)|where are we (?:on|with)) {THIS.pattern}"
                    r"(?: (?:going|doing|coming along|getting on))?(?: right now| now| at the moment)?", re.I)
GOING_ON = re.compile(rf"{LEAD}what(?:'s| is) (?:going on|happening)(?: over)? here(?: right now| now| at the moment)?", re.I)

WHAT_IS_THIS = re.compile(rf"{LEAD}(?:what(?:'s| is) (?:this|open|on (?:my|the|this) screen|open on (?:my|the) screen)|what am i (?:looking at|seeing)|what do (?:you|i) (?:see|have open)(?: on (?:my|the) screen)?|where am i)(?: here)?(?: right now| now| at the moment)?", re.I)


def tidy(words, most=NAME):
    """Someone else's words on one line, without what would make them look like the app's."""
    return short(" ".join(re.sub(r"[\[\]\s]+", " ", str(words)).split()), most)


def noun_in(found): return (found["noun"] or found["shown"]).lower()


def plain_question(words): return " ".join(re.sub(r"[,.?!]", " ", words).split())


def asks_status(words): return bool(STATUS.fullmatch(plain_question(words)))


def asks_what_goes_on(words): return bool(GOING_ON.fullmatch(plain_question(words)))


def asks_what_this_is(words): return bool(WHAT_IS_THIS.fullmatch(plain_question(words)))


def seen(part):
    """What the chat panel or the workspace area shows. A device that the user has hidden isn't spoken of."""
    return part if part and not part.get("hidden") else {}


def plainly(part):
    """A part of the line in words to say."""
    part = re.sub(r" \((?:behind the page)\)|, behind the chat", "", part)
    part = re.sub(r"the chat with agent \"Project agent\" of (.*)", r"the project agent's chat in \1", part)
    part = re.sub(r"the (.+?) page of (project|workspace|branch) \"([^\"]*)\"", r"the \1 page of \3", part)
    part = re.sub(r"the Task page of (?=task)", "", part)
    return re.sub(r"\b(agent|task #\d+|workspace|project) \"([^\"]*)\"", lambda found: found[2] if found[1] == "agent" else f"{found[1].replace('#', '')}, {found[2]}" if "#" in found[1] else f"the {found[1]} {found[2]}", part)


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
    def names(self): return {row["id"]: row["name"] for row in self.rows.values() if row.get("name")}

    def unsure(self, kind):
        """Has more than one been open since the user began to speak?"""
        return len(self.open_as_they_spoke(kind)) > 1

    def open_as_they_spoke(self, kind):
        """Build lists them if what is open changed as the user spoke, also if there was nothing open before."""
        return self.context.get(f"{kind}s_open_while_user_spoke") or []

    def only_one(self, kind):
        found = self.open_as_they_spoke(kind)
        return found[0] if len(found) == 1 else None

    def row(self, kind): return None if self.unsure(kind) else self.rows.get(kind)

    def kind_is_shown(self, kind):
        """The app shows one, though it doesn't say which."""
        return self.chat.get("shows") == {"agent": "agent_chat", "task": "task_chat"}.get(kind) and bool(self.chat.get("name")) or self.page.get("of") == kind

    def in_front(self):
        """The kind of thing that "What's going on here?" is about."""
        order = {"chat": (*CHAT, *PAGE), "workspace": (*PAGE, *CHAT)}.get(self.front, KINDS)
        return next((kind for kind in order if kind in self.rows or self.unsure(kind)), None)

    def meant(self, words):
        """The kind of thing that the words point at, such as "this task"; None if they point at nothing."""
        found = THIS.search(words)
        return found and self.kind(noun_in(found))

    def points_at_place(self, words): return bool(THIS.search(words) or IN_HERE.search(words))

    def is_place(self, name):
        """Is it the open project, or where that is?"""
        project = self.rows.get("project") or {}
        known = [letters(str(project[key])) for key in ("id", "name", "environment", "device") if project.get(key)]
        return any(letters(part) in known for part in [name, *re.split(r" on |, ", name)])

    def kind(self, noun):
        if noun != "chat": return "agent" if noun.endswith("agent") else noun
        return "task" if self.chat.get("shows") == "task_chat" or "agent" not in self.rows and "task" in self.rows else "agent"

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
        if not row: return f"the {kind} changed while the user spoke" if self.unsure(kind) else None
        number = f"#{row['number']} " if row.get("number") else ""
        where = f" on {tidy(row['device'])}" if kind == "project" and row.get("device") else ""
        if row.get("name") == "Project agent" and row.get("project"): where = f" of {tidy(row['project'])}"
        return f"{kind} {number}\"{tidy(row.get('name', ''))}\"{where}"

    def about_chat(self):
        """Whose chat is open. An agent's and a task's chat are both in the chat panel."""
        behind = " (behind the page)" if self.front == "workspace" else ""
        if self.unsure("agent"): return self.about("agent")
        kind = {"task_chat": "task"}.get(self.chat.get("shows"), "agent")
        if kind in self.rows: return f"the chat with {self.about(kind)}{behind}" if kind == "agent" else f"the chat of {self.about(kind)}{behind}"
        return f"the chat with \"{tidy(self.chat['name'])}\"{behind}" if self.chat.get("name") else None

    def about_page(self):
        if not self.page: return "; ".join(filter(None, map(self.about, ("task", "workspace")))) or None
        page, of, name = tidy(self.page.get("page", "")), self.page.get("of"), tidy(self.page.get("name", ""))
        whose = self.about(of) if of in self.rows else f"{of} \"{name}\"" if of and name else None
        file = self.page.get("file") and f"file {tidy(self.page['file'], PATH)}" + (f" at line {self.page['line']}" if self.page.get("line") else "")
        behind = "behind the chat" if self.front == "chat" else None
        return ", ".join(filter(None, [f"the {page} page" + (f" of {whose}" if whose else ""), file, behind]))

    def described(self):
        """The answer to "What's this?"."""
        chat, page = (part and plainly(part) for part in (self.about_chat(), self.about_page()))
        first, second = (chat, page) if self.front == "chat" else (page, chat)
        if self.list_of_chats: first = "the list of chats"
        if not (first or second or self.about("project")): return "You've hidden that from me." if self.hidden else "I see nothing open on your screen."
        if first and second and self.front == "both": first = f"{first}, with {second} next to it"
        said = [f"That's {first or second or plainly(self.about('project'))}."]
        if len(self.questions) + self.more == 1: said.append(f"There's a question on it from {tidy(self.questions[0].by) or 'an agent'}.")
        elif self.questions: said.append(f"There are {len(self.questions) + self.more} questions on it.")
        return " ".join(said)

    @staticmethod
    def about_question(question):
        who = " about ".join(filter(None, [tidy(question.by), f'"{tidy(question.about)}"' if question.about else ""]))
        options = "; ".join(f"{at}. {tidy(option)}" for at, option in enumerate(question.options, 1))
        return f"Question on screen from {who}: \"{tidy(question.text, question.SHOWN)}\"" + (f" Options: {options}." if options else "")


NOTHING = Screen({})


class OnScreen:
    """Fetches what is on screen for each request. `use`: calls one of Build's tools; None means no answer."""

    def __init__(self, use, note):
        self.use, self.note, self.offered = use, note, set()
        self.now, self.fetching, self.failures = None, None, 0
        self.last = None   # The message with the line that "unchanged" is about, and that line.

    async def fetch(self):
        self.now, begun = None, time.monotonic()
        context = await self.ask("get_context")
        if not context: return self.note("screen", seconds=time.monotonic() - begun, failed=True, given_up=self.failures >= FAILURES)
        self.now = Screen(context)
        if not self.now.told and "list_requests" in self.offered:
            found = await self.ask("list_requests") or {}
            self.now = Screen(context, found.get("rows") or [])
        self.note("screen", seconds=time.monotonic() - begun, open=len(self.now.rows), questions=len(self.now.questions), told=self.now.told)

    async def ask(self, tool, arguments=None):
        for _ in range(TRIES):
            answer = await self.use(tool, json.dumps(arguments or {}), ANSWER)
            if answer is None or answer.get("error") != "dropped": break
        else: return None  # The user went on talking over a reply, which says nothing about Build.
        if answer and "error" not in answer: return answer
        self.failures += 1
        return None

    @property
    def possible(self): return "get_context" in self.offered and self.failures < FAILURES

    async def ready(self):
        """What is on screen, if that is known in time."""
        if self.fetching and not self.fetching.done(): await asyncio.wait([self.fetching], timeout=WAIT)
        return self.now

    def add_to(self, message, messages):
        """Puts it before the user's words. It is written out again when it has changed, or when what it said before is forgotten."""
        if not self.now: return
        line = self.now.line()
        same = self.last and self.last[1] == line and any(one is self.last[0] for one in messages)
        if not same: self.last = message, line
        message["content"] = f"{UNCHANGED if same else line}\n{message['content']}"
