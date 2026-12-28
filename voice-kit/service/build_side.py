"""Seven plain tools and `change_status`, and the rules that turn a call of one into calls of Build's own 19.

    side = Side(use)                 # use(tool, arguments) calls one of Build's tools and returns its answer
    side.learn(instructions)         # the bridge's instructions, which list the user's devices, environments and projects
    result = await side.do("send_message", {"agent": "Mira", "message": "..."}, said=None)

Build's app does most of the work: it knows what is on screen, finds things by name, number or ID, and refuses a name that is only
nearly right. A near name is picked here only to look something up or to open it, never to send or change anything, unless only the
spaces in it differ. The same goes
for the one of several that is in the project open on screen. A project's name, or "its agent", stands for the project's own agent.
`said` is everything the user said, when that is known. It is then sent in place of the model's own wording.
"""
import collections
import copy
import json
import re

from wording import spelled


def tool(name, description, required=(), /, **properties):
    return {"type": "function", "name": name, "description": description,
            "parameters": {"type": "object", "properties": properties, "required": list(required)}}


def text(description):
    return {"type": "string", "description": description}


def one_of(description, *values):
    return {"type": "string", "enum": list(values), "description": description}


SEARCH = tool("search", "List or find things in Build, with how many there are.", ["kind"],
    kind=one_of("What to list. A request is a question or approval waiting for the user.",
                "device", "environment", "project", "workspace", "agent", "task", "request"),
    place=text("Only in this device, environment or project. ID or name."),
    status=one_of("Only these. Working and idle are for agents, the others for tasks.",
                  "working", "idle", "backlog", "in progress", "in review", "done"),
    words=text("Words in the name or title."),
    offset={"type": "integer", "description": "next_offset from the last answer, to continue a list."})
READ = tool("read", "Read about one thing: a task's text and comments, an agent's status or messages, a review's changed files.",
    name=text("ID, name, or #number for a task. Leave out for what is open on screen."),
    what=one_of("What to read about it.", "status", "details", "messages", "review"))
OPEN = tool("open", "Show a page on the user's screen.", ["name"],
    name=text("ID, name, or #number for a task."),
    kind=one_of("The page.", "project", "workspace", "task", "review", "request", "chat"))
SEND = tool("send_message", "Send a message to one agent.", ["agent", "message"],
    agent=text('ID or name. "this agent" only when the user means the chat open on screen. If they did not say who, ask.'),
    message=text("Everything the user wants to tell the agent, in their own words."))
FILE = tool("create_task", "File a new task.", ["task"],
    task=text("Everything the user wants done, in their own words."),
    project=text("ID or name, only when the user names one."))
ANSWER = tool("answer_request", "Give the user's answer to a request.", ["name", "answer"],
    name=text("The request's ID, or its task's #number or title."), answer=text("The answer, in the user's own words."))
VERDICT = tool("submit_verdict", "Approve or reject a task's review.", ["task", "verdict"],
    task=text("ID, #number or title."), verdict=one_of("What the user decided.", "approve", "reject"))
SEVEN = [SEARCH, READ, OPEN, SEND, FILE, ANSWER, VERDICT]
# What can't be left out. `change_status` isn't among the seven: only Dory has it, because its mode checks each call against the user's words.
NEEDED = {**{one["name"]: one["parameters"]["required"] for one in SEVEN}, "change_status": ["to"]}

# Build's tools that each tool can't do without.
NEEDS = {"search": {"list_agents"}, "read": {"status"}, "open": {"navigate"}, "send_message": {"send_instruction"},
         "create_task": {"create_task"}, "answer_request": {"answer_request"}, "submit_verdict": {"submit_verdict", "read_review"},
         "change_status": {"change_task_status", "find_tasks"}}
# Build's tools that do something. Nothing more is asked of Build after one of these has worked.
CHANGES = {"send_instruction", "create_task", "answer_request", "submit_verdict", "change_task_status"}

# What nobody knows once a change has been dropped, and where the user can see it.
UNSURE = {"send_instruction": ("the message was sent", "the agent's chat"), "create_task": ("the task was filed", "the task list"),
          "answer_request": ("the answer was given", "the question's page"), "submit_verdict": ("the verdict was given", "the task's page"),
          "change_task_status": ("the tasks were changed", "the task list")}
# Where the thing that a tool is for may be called by a task's number and title at once, and whether the title alone will do.
CALLED = {"read": ("name", True), "open": ("name", True), "answer_request": ("name", False), "submit_verdict": ("task", False)}

# How each kind is listed: Build's tool, the places it can be in from narrow to wide, and what else narrows it.
WIDE = ("project", "environment", "device")
LISTS = {"device": ("list_devices", (), ()), "environment": ("list_environments", ("device",), ()),
         "project": ("list_projects", WIDE[1:], ("query",)), "workspace": ("list_workspaces", WIDE, ("query",)),
         "agent": ("list_agents", WIDE, ("query", "status")), "task": ("find_tasks", WIDE, ("query", "status", "agent")),
         "request": ("list_requests", WIDE, ())}
STATUS = {"agent": {"in progress": "working"}, "task": {"working": "in progress"}}
INSIDE = {"device": "environment", "environment": "project"}
NOUNS = "device|computer|environment|project|workspace|agent|task|request|review|chat"
EVERYWHERE = re.compile(rf"(all|any|every|everywhere|anywhere)( (of )?(my |the )?({NOUNS})s?)?")
POINTING = re.compile(r"(?:this|the current|the open) (device|environment|project)")
NUMBERED = re.compile(r"#(\d+)[ :.,-]+(.+)")
# "The project agent on Harbor", "Harbor's agent" and "Harbor agent": the agent that every project has.
PROJECT_AGENT = re.compile(r"(?:project )?agent (?:for|on|in|of|at|from|with) (.+)|(.+?)(?:'s)? (?:project )?agent((?: (?:on|in|at|from) .+)?)")
WITH_PLACE = re.compile(r"(.+) (?:on|in|at|from) (.+)")
OPEN_TASK = re.compile(r"(?:this|the current|the open) task")
CUT_FROM = 117       # Bytes. Build cuts a longer title in its lists.
NUMBERS = re.compile(r"#?\d+(?:(?:,| and|, and) #?\d+)*")
PAGES = 5            # Of the tasks that a title may be found among.
GAPS = re.compile(r"may be missing|not loaded")   # What Build says of a list that it doesn't have all of.
NO_PROJECT = {"task_not_in_open_project", "missing_target"}   # Build doesn't know which project a task is in.
STOPPED = {"interrupted", "not_shared", "not_asked", "already_done", "not_heard", "cut_off", "not_known", *NO_PROJECT}
REASON_LEFT_OUT = "The reason is left out,"   # What Build says instead of its reason about a device that voice may not use any more.
FINISHED = {"Done", "Closed"}
UNFINISHED = "unfinished"   # Every other status. Build changes such tasks by this word, but its lists have none for them.
WITH_FINISHED = "The total counts finished tasks too. Each row says its status."
IDENTITY = re.compile(r"(device|environment|project|workspace|agent|task|request)-[a-z0-9]+")

NO_DESCRIPTION = "Filed with a title only. It has no description."

MOST_ROWS = 8
MOST_OF_ALL = 40   # Of a list that the user wants all of. More takes minutes to say.
NOT_TO_NAME = {"workspace", "task"}   # What a row of such a list can do without.
MOST_TEXTS = 3
TITLE_BYTES = 192
MORE = re.compile(r"\d+ more not shown\. Ask again with offset \d+\. ?")
OWN_NAMES = {"get_context": "read", "status": "read", "read_task": "read", "read_review": "read", "recent_messages": "read",
             "navigate": "open", "open_request": "open", "send_instruction": "send_message", "change_task_status": "change_status",
             **{lister: "search" for lister, _, _ in LISTS.values()}}
OWN_NAME = re.compile(r"\b(" + "|".join(name for name in OWN_NAMES if name != "status") + r")\b")


def folded(name):
    return " ".join(re.sub(r"[^\w#+' -]", " ", name.lower().replace("’", "'")).split())


def bare(name):
    """A name without "the", and without a word that only says what it is."""
    name = re.sub(r"^(the|my) ", "", folded(name))
    return re.sub(rf"^({NOUNS}) (?=.)|(?<=.) ({NOUNS})$", "", name)


def letters(name):
    """A name as it sounds: "Shop builder" and "Shopbuilder" are the same."""
    return re.sub(r"\W|_", "", bare(name))


def likeness(one, other):
    """How much two names share, from 0 to 1, in pairs of neighbouring letters."""
    one, other = ({name[i:i + 2] for i in range(len(name) - 1)} for name in (letters(one), letters(other)))
    return 2 * len(one & other) / (len(one) + len(other)) if one and other else 0


def closest(name, choices):
    """The choice that is clearly the most like the name."""
    ranked = sorted(choices, key=lambda choice: likeness(name, choice["name"]), reverse=True)
    scores = [likeness(name, choice["name"]) for choice in ranked[:2]] + [0, 0]
    return ranked[0] if scores[0] >= .5 and scores[0] - scores[1] >= .1 else None


def identity(name):
    """The kind of thing an ID from Build is for; None for a name."""
    found = IDENTITY.fullmatch(name or "")
    return found and found[1]


def places(instructions):
    """The devices, environments and projects that the bridge lists for the model."""
    start = instructions.find('{"devices":')
    if start < 0:
        return []
    try:
        tree, _ = json.JSONDecoder().raw_decode(instructions[start:])
    except ValueError:
        return []
    found = []
    for device in tree["devices"]:
        found.append(("device", device["name"]))
        for environment in device.get("environments", []):
            found.append(("environment", environment["name"]))
            found += [("project", p["name"] if isinstance(p, dict) else p) for p in environment.get("projects", [])]
    return [{"kind": kind, "name": name} for kind, name in dict.fromkeys(found)]


def unknown(answer):
    return answer.get("error") == "no_exact_match"


def only_row(answer, kind=""):
    """The one thing an answer is about, if it is of that kind."""
    rows = answer.get("rows") or []
    return rows[0] if len(rows) == 1 and str(rows[0].get("id", "")).startswith(kind) else None


def title_of(task):
    """The first sentence, within what Build takes for a title."""
    title = " ".join(re.split(r"(?<=[.?!:])\s", task.strip())[0].split()).rstrip(".:")
    if len(title.encode()) <= TITLE_BYTES:
        return title
    cut = title.encode()[:TITLE_BYTES - 3].decode(errors="ignore")
    return (cut.rsplit(" ", 1)[0] if " " in cut else cut) + "…"


def tidy(arguments):
    """What was given, as text, without what was left blank. A list starts at a number or not at all."""
    given = arguments if isinstance(arguments, dict) else {}
    given = {key: str(value).strip() for key, value in given.items() if isinstance(value, (str, int, float))}
    given = {key: value for key, value in given.items() if value}
    if "offset" in given:
        offset = given.pop("offset")
        if offset.isdecimal():
            given["offset"] = int(offset)
    return given


def missing(name, arguments):
    """The arguments that are needed and were not given."""
    return [argument for argument in NEEDED[name] if argument not in arguments]


# What the model is told
def in_own_names(words):
    return OWN_NAME.sub(lambda found: OWN_NAMES[found[0]], words)


def slim(row):
    return {key: value for key, value in row.items() if key not in NOT_TO_NAME and not (key == "environment" and "project" in row)}


def at_rest(row):
    """A row that doesn't make the task of an idle agent look like what it is doing. Dory said both in one breath."""
    if row.get("status") != "idle" or "task" not in row:
        return row
    return {**{key: value for key, value in row.items() if key != "task"}, "status": f"idle and not working on its task, which is {row['task']}"}


def whole_list(answer):
    """All that was found of a list that the user wants all of."""
    rows = answer["rows"][:MOST_OF_ALL]
    return {**answer, "rows": [slim(row) for row in rows] if len(rows) > MOST_ROWS else rows, "whole": True}


def cut_rows(answer, offset):
    """The first rows of a long list. One with requests stays whole, because Build counts each of those as heard."""
    rows = answer["rows"]
    if len(rows) <= MOST_ROWS or any("request" in row for row in rows):
        return answer
    following = offset + MOST_ROWS
    note = f"{answer['total'] - following} more not shown. Ask again with offset {following}. " + MORE.sub("", answer.get("note", ""))
    return {**answer, "rows": rows[:MOST_ROWS], "next_offset": following, "note": note.strip()}


def shared_places(answer):
    """The answer with a place that all of its rows share said once."""
    rows = answer["rows"]
    if len(rows) < 2:
        return answer
    shared = {key: rows[0][key] for key in WIDE if key in rows[0] and all(row.get(key) == rows[0][key] for row in rows)}
    return {**answer, **shared, "rows": [{k: v for k, v in row.items() if k not in shared} for row in rows]}


def in_each_project(rows):
    """How many of these open tasks each project has, the fewest first, if there are several projects. Dory miscounts a long list."""
    counts = collections.Counter(tuple(row.get(key) for key in WIDE) for row in rows)
    names = collections.Counter(place[0] for place in counts)
    each = {place[0] if names[place[0]] == 1 else " on ".join(filter(None, place)): count for place, count in reversed(counts.most_common())}
    return {"open_tasks_in_each_project": each} if len(each) > 1 else {}


def without_code(answer):
    """The same answer, with the code for a reason that Build leaves out taken out as well, so that nothing is made of it."""
    if REASON_LEFT_OUT in str(answer.get("hint", "")): return {**answer, "error": "not_shared"}
    first = answer.get("first_result")
    return {**answer, "first_result": without_code(first)} if isinstance(first, dict) else answer


def brief(answer, offset=0, whole=False):
    """An answer of Build short enough to talk about."""
    answer = dict(answer)
    if answer.get("rows"):
        answer = shared_places(whole_list(answer) if whole else cut_rows(answer, offset))
        answer["rows"] = [at_rest(row) for row in answer["rows"]]
    for key in ("comments", "messages"):
        if key in answer:
            answer[key] = answer[key][-MOST_TEXTS:]
    return {k: in_own_names(v) if k in ("hint", "note") else v for k, v in answer.items()}


# Refusals of a change of status whose reason is written for the user.
FOR_THE_USER = {"no_task_fits", "not_shared", "no_such_number", "task_is_not_that", "task_list_not_read", "task_not_there", "status_device_away", "status_not_changed", "tasks_not_described", "open_task_changed"}
LEFT_ALONE = {"not_tried", "interrupted", "declined", "denied", "cut_off", "not_heard"}
COUNTED = ("changed", "already_there", "failed", "unknown", "not_tried")
WHY = {**dict.fromkeys(NO_PROJECT, "It isn't in the project open on your screen."), "no_such_number": "Its project has no task with that number."}   # In an answer about several.


def first_answer(answer):
    """What came of it, if this only says that it was done before."""
    return answer.get("first_result") or {"error": "not_known"} if answer.get("repeated") else answer


def ended(answer):
    """How it ended for one task that gives no count of its own."""
    error = answer.get("error")
    return "not_tried" if error in LEFT_ALONE else "failed" if error and error != "not_known" else "unknown"


def why(answer):
    """The reason for the user; none if Build wrote it only for Dory."""
    error = answer.get("error")
    return WHY.get(error) or (re.sub(r"^Nothing was changed\. |\s*\bAsk .*", "", str(answer.get("hint", ""))) if error in FOR_THE_USER else "")


def together(answers, tasks, to):
    """One answer for several tasks that were named one by one. Those without an answer weren't tried."""
    answers = [first_answer(answer) for answer in answers]
    whole = {"status": "status_changed", "to": next((answer["to"] for answer in answers if "to" in answer), to), **dict.fromkeys(COUNTED, 0), "tasks": []}
    places, reasons = {str(answer.get("project", "")) for answer in answers}, []
    if len(places) == 1 and "" not in places: whole["project"] = places.pop()
    for number, task in enumerate(tasks):
        answer = answers[number] if number < len(answers) else {"error": "not_tried"}
        if any(answer.get(key) for key in COUNTED):
            for key in COUNTED: whole[key] += answer.get(key) or 0
            whole["tasks"] += answer.get("tasks") or [{"task": f"task {task.lstrip('#')}", "outcome": key} for key in COUNTED if answer.get(key) == 1]
            reasons.append(answer.get("reason"))
            continue
        whole[ended(answer)] += 1
        whole["tasks"].append({"task": f"task {task.lstrip('#')}", "outcome": ended(answer), "reason": why(answer)})
    if said := " ".join(dict.fromkeys(filter(None, reasons))): whole["reason"] = said
    return whole if whole["changed"] or whole["already_there"] or whole["unknown"] else {**whole, "error": "status_not_changed"}


def not_one(why, found): return {"error": "ambiguous", "hint": f"Nothing was changed. {why}. Ask which one.", "choices": [row for row, _ in found]}


def by_number(row):
    """What Build knows a listed task by. Its title may read as something else, and voice says no IDs."""
    return {"task": f"#{row['number']}", "project": row["project"]} if row.get("number") and row.get("project") else None


def has_title(row, ways): return len(row["name"].encode()) < CUT_FROM and titled(row["name"]) in map(titled, ways)


def apart(words): return re.sub(r"(?<=\w)-(?=\w)", " ", words)


def titled(name): return " ".join(apart(folded(name)).split())


class Side:
    several = staticmethod(lambda name: False)  # Whether several of the user's agents sound like a name, so that none is picked.
    whole = False  # Whether the user wants all of a list, not only the first few.
    project_alone = True  # Whether a message to a project's name goes to its agent. Only so if the user called the agent that.

    def __init__(self, use):
        self.names = {}  # What each ID that Build has listed in this conversation is the name of.
        self.use = self.remembering(use)
        self.places = []
        self.revisions = {}  # The revision of each review as last read in this conversation, by task.

    def learn(self, instructions):
        self.places = places(instructions)

    def with_use(self, use):
        """The same side, with what it remembers, for a call that reaches Build in its own way."""
        side = copy.copy(self)
        side.use = self.remembering(use)
        return side

    def remembering(self, use):
        async def remembered(called, arguments):
            answer = without_code(await use(called, arguments))
            listed = [*(answer.get("rows") or []), *(answer.get("choices") or [])]
            self.names.update({row["id"]: row["name"] for row in listed if isinstance(row, dict) and "id" in row and "name" in row})
            return answer
        return remembered

    async def do(self, name, arguments, said=None):
        """What one of the tools finds or does, as a short answer for the model."""
        if name not in NEEDS:
            return {"error": "invalid_arguments", "hint": "There is no such tool."}
        given = tidy(arguments)
        lacking = missing(name, given)
        if lacking:
            return {"error": "incomplete", "hint": f"Nothing was done, because {' and '.join(lacking)} was left out. If the user did not say it, ask."}
        key, near = CALLED.get(name, (None, False))
        if key in given:
            given[key] = await self.numbered(given[key], near)
        return brief(await getattr(self, name)(given, said), given.get("offset", 0), self.whole)

    async def numbered(self, name, near):
        """The ID of a task called "#3 Fix the gate", as Build lists it. Any other name stays as it is, for Build to look up or refuse."""
        parts = NUMBERED.fullmatch(name)
        if not parts:
            return name
        answer = await self.use("status", {"name": parts[2]})
        tasks = [row for row in answer.get("rows") or answer.get("choices") or []
                 if str(row.get("id", "")).startswith("task-") and folded(row["name"]) == folded(parts[2])]
        right = [task for task in tasks if task.get("number") == int(parts[1])] or (tasks if near else [])
        return right[0]["id"] if len(right) == 1 else name

    # Looking up
    async def looked_up(self, called, key, name, **more):
        """Build's answer about one thing, which may be called something close to its name."""
        answer = await self.use(called, {key: name, **more} if name else more)
        own = name and unknown(answer) and (self.project_agent(name, by_project=key == "agent", near=True) or await self.open_projects_agent(name))
        if own:
            answer = await self.use(called, {key: own, **more})
        pick = name and (await self.in_open_project(answer) or unknown(answer) and self.clearly_meant(name, answer.get("choices", [])))
        if not pick:
            return answer
        answer = await self.use(called, {key: pick["id"], **more})
        return answer if "error" in answer else {"name": pick["name"], **({"device": pick["device"]} if "device" in pick else {}), **answer}

    def clearly_meant(self, name, choices): return None if self.several(name) else closest(name, choices)

    async def in_open_project(self, answer):
        """The only one of several things with the same name that is in the project open on screen."""
        choices = answer.get("choices") or []
        if answer.get("error") != "ambiguous" or len({tuple(map(choice.get, WIDE)) for choice in choices}) < 2:
            return None
        project = await self.open_project()
        if not project:
            return None
        there = {**project, "project": project["name"]}
        here = [choice for choice in choices if choice["id"] == project["id"] or all(choice.get(key) == there.get(key) for key in WIDE)]
        return here[0] if len(here) == 1 else None

    async def open_project(self):
        return only_row(await self.use("status", {"name": "this project"}), "project-")

    async def open_projects_agent(self, name):
        """ "The project agent" alone is the one of the project open on screen."""
        project = re.fullmatch("(the )?project agent", folded(name)) and await self.open_project()
        return project and f"Project agent for {project['name']} on {project['device']}"

    def project_agent(self, name, by_project, near=False):
        """What Build calls the agent of a project; None if the name is not for one. `by_project`: the project's name alone will do."""
        name = re.sub(r"^the ", "", folded(name))
        said = PROJECT_AGENT.fullmatch(name)
        where = (said[1] or self.owner(said[2]) + said[3]) if said else by_project and name
        if not where:
            return None
        parts, near = WITH_PLACE.fullmatch(where), near and said
        project, device = self.known(where, "project"), ""
        if not project and parts:
            project, device = self.known(parts[1], "project", near), self.known(parts[2], "device", near)
        project = project or self.known(where, "project", near)
        return f"Project agent for {project}{device and f' on {device}'}" if project and device is not None else None

    def agent_called_for(self, name):
        """The name or ID of an agent, also when it went by the name of its project."""
        return name if identity(name) else self.project_agent(name, by_project=True) or name

    def owner(self, name):
        """The project in "orchards agent", which is how a listener writes "Orchard's agent"."""
        return name if self.known(name, "project") else name.removesuffix("s")

    def project_agent_in(self, words):
        """The project's agent that a sentence is about, such as "What did Pear's agent say?"; None if it is about none or several."""
        words, found = folded(words), set()
        projects = (re.sub("^the ", "", folded(place["name"])) for place in self.places if place["kind"] == "project")
        for project in sorted(projects, key=len, reverse=True):
            name = rf"(?:the )?{re.escape(project)}"
            phrase = re.compile(rf"\bagent (?:for|on|in|of|at|from) {name}\b|\b{name}(?:'?s)? (?:project )?agent\b")
            found |= {self.project_agent(said[0] + self.device_after(words[said.end():]), by_project=False) for said in phrase.finditer(words)}
            words = phrase.sub(" ", words)  # "The agent for Pear Tree" isn't about Pear.
        return found.pop() if len(found) == 1 else None

    def device_after(self, words):
        """ " on laptop", if that is what comes next."""
        devices = (folded(place["name"]) for place in self.places if place["kind"] == "device")
        return next((f" on {device}" for device in devices if re.match(rf" (?:on|in|at) (?:the )?{re.escape(re.sub('^the ', '', device))}\b", words)), "")

    def other_project(self, sentence, words):
        """Does a sentence name a project that the user's words don't?"""
        return any(place["kind"] == "project" and self.gives(place["name"], sentence) and not self.gives(place["name"], words) for place in self.places)

    def split(self, name):
        """The name of an agent, and the device in it if there is one."""
        parts = WITH_PLACE.fullmatch(name)
        device = parts and self.known(parts[2], "device")
        return (parts[1], device) if device else (name, "")

    @staticmethod
    def gives(device, words): return bool(re.search(rf"\b{re.escape(re.sub('^the ', '', folded(device)))}\b", folded(words)))

    def only_gives(self, device, words):
        """Is it the one device that the words name?"""
        return self.devices_in(words) == [device]

    def devices_in(self, words): return [place["name"] for place in self.places if place["kind"] == "device" and self.gives(place["name"], words)]

    def as_named(self, name, words, named, sure=True):
        """The agent that a message is for, as the user's words name it, and a device in `name` that they don't give. `named`: they say who it is for. `sure`: and say it only once."""
        agent, device = self.split(self.project_agent(name, by_project=True) or name)
        meant, where = self.split(sure and self.project_agent_in(words) or "")
        if meant == agent and where: return f"{agent} on {where}", ""
        return (name, "") if not device or self.gives(device, words) or not named and meant != agent and folded(agent) not in folded(words) else (agent, device)

    def known(self, name, kind, near=False):
        """The name that Build has for a place."""
        known = [place for place in self.places if place["kind"] == kind]
        same = next((place for place in known if re.sub("^the ", "", folded(place["name"])) in (re.sub("^the ", "", folded(name)), bare(name))), None)
        found = same or near and closest(name, known)
        return found["name"] if found else None

    def place(self, name, within):
        """Which of Build's places a name is for, and the name Build has for it. An unknown one is left for Build to refuse."""
        if identity(name) in within:
            return {identity(name): name}
        pointing = POINTING.fullmatch(folded(name))
        if pointing:
            return {pointing[1]: name}
        known = [place for kind in within for place in self.places if place["kind"] == kind]
        same = next((place for place in known if folded(place["name"]) in (folded(name), bare(name))), None)
        found = same or closest(name, known) or {"kind": within[0], "name": name}
        return {found["kind"]: found["name"]}

    def where(self, name, within):
        """The places that a lookup is limited to: "Garden" is one of them, and "Garden on Laptop" is two."""
        if not name or not within or EVERYWHERE.fullmatch(folded(name)):
            return {}
        parts = WITH_PLACE.fullmatch(name)
        if not parts or self.is_place(name, within) or not self.is_place(parts[2], within):
            return self.place(name, within)
        outer = self.place(parts[2], within)
        return {**self.where(parts[1], [kind for kind in within if kind not in outer]), **outer}

    def is_place(self, name, kinds):
        return any(place["kind"] in kinds and folded(place["name"]) in (folded(name), bare(name)) for place in self.places)

    async def search(self, given, _=None):
        kind, place, words = given["kind"], given.get("place"), given.get("words")
        if kind not in LISTS:
            return {"error": "invalid_arguments", "hint": f"The kind has to be one of: {', '.join(LISTS)}."}
        called, within, narrowing = LISTS[kind]
        if place and not words and kind == "project" and self.is_place(place, ["project"]) and not self.is_place(place, within):
            place, words = None, place
        status = STATUS.get(kind, {}).get(given.get("status"), given.get("status"))
        agent = given.get("agent") and (self.project_agent(given["agent"], by_project=False) or given["agent"])
        wanted = {key: value for key, value in (("query", words), ("status", status), ("agent", agent)) if value and key in narrowing}
        if "offset" in given:
            wanted["offset"] = given["offset"]
        where = self.where(place, within)
        answer = await self.listed(called, {**wanted, **where})
        if answer.get("error") == "unknown_status" and str(status).lower().startswith("waiting"):  # on the user: a request
            answer = await self.use("list_requests", where)
        if words and not where and not answer.get("rows") and self.is_place(words, within):
            wanted.pop("query", None)
            return await self.listed(called, {**wanted, **self.place(words, within)})
        return kind == "task" and words and not answer.get("rows") and await self.agent_called(words) or answer

    async def listed(self, called, wanted):
        if wanted.get("status") != UNFINISHED: return await self.pages(called, wanted, self.whole)
        start, wanted = wanted.get("offset", 0), {key: value for key, value in wanted.items() if key not in ("status", "offset")}
        answer = await self.pages(called, wanted, True)
        if answer.get("next_offset"):   # Too many to sort out here.
            answer = await self.pages(called, {**wanted, "offset": start}, self.whole)
            return {**answer, "note": f"{WITH_FINISHED} {answer.get('note', '')}".strip()}
        rows = [row for row in answer.get("rows") or [] if row.get("status") not in FINISHED]
        return {**answer, "total": len(rows), **in_each_project(rows), "rows": rows[start:]} if "rows" in answer else answer

    async def pages(self, called, wanted, whole):
        """What Build lists, with the pages after the first if the user wants all of it."""
        answer = await self.use(called, wanted)
        while whole and answer.get("next_offset") and len(answer["rows"]) < MOST_OF_ALL:
            more = await self.use(called, {**wanted, "offset": answer["next_offset"]})
            if not more.get("rows"): break
            answer = {**answer, "rows": [*answer["rows"], *more["rows"]], "next_offset": more.get("next_offset"), "note": more.get("note", "")}
        return {key: value for key, value in answer.items() if key != "next_offset" or value}

    async def agent_called(self, name):
        """What an agent with this name is doing, if there is one: "Has Relay fixer finished?" sounds like a question about a task."""
        answer = await self.looked_up("status", "name", name)
        agent = only_row(answer, "agent-")
        return answer if agent and letters(agent["name"]) == letters(name) else None

    async def read(self, given, _=None):
        name, what = given.get("name"), given.get("what", "details")
        if what == "messages":
            return await self.looked_up("recent_messages", "agent", name)
        if what == "review":
            return (await self.review(name))[1]
        if identity(name) in ("task", "request"):
            return await self.looked_up("read_task", "task", name)
        wide = name and next((kind for kind in INSIDE if identity(name) == kind or self.is_place(name, [kind])), None)
        if wide and not self.is_place(name, ["project"]):
            return await self.search({"kind": INSIDE[wide], "place": name})
        answer = await self.looked_up("status", "name", name)
        task = only_row(answer, "task-")
        if not task or what == "status":
            return answer
        details = await self.use("read_task", {"task": task["id"]})
        return answer if "error" in details else {**task, **details}

    async def task_id(self, name, near):
        """The ID of the task that has this name, or None. A workspace may well have the same name as its task."""
        if identity(name) == "task":
            return name
        answer = await (self.looked_up("status", "name", name) if near else self.use("status", {"name": name}))
        found = [row for row in answer.get("rows") or answer.get("choices") or [] if str(row.get("id", "")).startswith("task-")]
        return found[0]["id"] if len(found) == 1 and answer.get("error") in (None, "ambiguous") else None

    async def review(self, name):
        """A task's ID, or its name when Build has none for it, and its review."""
        task = await self.task_id(name, near=True) or name
        return task, await self.review_of(task, near=True)

    async def review_of(self, task, near):
        """A task's review. Its revision is kept for a verdict."""
        answer = await (self.looked_up("read_review", "task", task) if near else self.use("read_review", {"task": task}))
        if answer.get("revision") is not None:
            self.revisions[task] = answer["revision"]
        return answer

    # Opening
    async def open(self, given, _=None):
        """Says the name of what was opened by its ID, because the model may have picked another's."""
        kind = {"chat": "agent"}.get(given.get("kind"), given.get("kind"))
        wanted = given["name"]
        if kind not in ("request", "review") and not identity(wanted) and not wanted.lstrip("#").isdecimal():
            wanted = await self.nearest(wanted, kind)
        answer = await self.opened(wanted, kind)
        name = self.names.get(wanted)
        return {**answer, "name": name} if name and "error" not in answer else answer

    async def nearest(self, name, kind):
        """The ID of what is clearly meant by a name that is only nearly right. Build's app would make the user pick it from a list."""
        def fitting(rows):
            return [row for row in rows or [] if kind in (None, identity(row.get("id")))]
        answer = await self.use("status", {"name": name})
        exact = not unknown(answer) and fitting(answer.get("rows") or answer.get("choices"))
        own = not exact and self.project_agent(name, by_project=kind == "agent", near=True)
        if own:
            name, answer = own, await self.use("status", {"name": own})
        choices = fitting(answer.get("choices"))
        pick = self.clearly_meant(name, choices) if unknown(answer) else await self.in_open_project({**answer, "choices": choices})
        return pick["id"] if pick and (unknown(answer) or identity(pick["id"]) != "project") else name

    async def opened(self, name, kind):
        if kind == "request" or identity(name) == "request":
            return await self.looked_up("open_request", "request", name)
        if kind == "review":
            task, answer = await self.review(name)
            if answer.get("revision") is None:
                return answer
            return await self.use("navigate", {"name": task, "kind": kind, "revision": answer["revision"]})
        return await self.use("navigate", {"name": name, **({"kind": kind} if kind else {})})

    # Sending and changing
    async def send_message(self, given, said):
        text = said or given["message"]
        answer = await self.use("send_instruction", {"agent": given["agent"], "text": text})
        if not unknown(answer):
            return answer
        same = [choice for choice in answer.get("choices") or [] if letters(choice["name"]) == letters(given["agent"])]
        meant = same[0]["id"] if len(same) == 1 else self.project_agent(given["agent"], by_project=self.project_alone)
        return await self.use("send_instruction", {"agent": meant, "text": text}) if meant else answer

    async def create_task(self, given, said):
        title, body = title_of(given["task"]), said or given["task"]
        wanted = {"title": title, "body": body} if body != title else {"title": title}
        answer = await self.use("create_task", {**wanted, **({"project": given["project"]} if "project" in given else {})})
        return {key: value for key, value in answer.items() if value != NO_DESCRIPTION}

    async def change_status(self, given, _=None):
        """Build only gets the numbers of tasks, "this task" or what all of them have in common. It takes one task at a time.
        After one that was never sent, or whose end isn't known, the others are left alone."""
        given, whole = {key: value for key, value in given.items() if key != "whole"}, given.get("whole", "").splitlines()
        if "agent" in given: given["agent"] = self.project_agent(given["agent"], by_project=False) or given["agent"]
        if "task" in given and not NUMBERS.fullmatch(given["task"]) and not OPEN_TASK.fullmatch(folded(given["task"])): given["title"] = given.pop("task")
        if "title" in given: given = await self.task_called(given, whole)
        if "error" in given: return given
        tasks = re.findall(r"\d+", given.get("task", ""))
        if len(tasks) < 2: return await self.use("change_task_status", given)
        answers = []
        for task in tasks:
            answers.append(await self.use("change_task_status", {**given, "task": f"#{task}"}))
            if answers[-1].get("error") in STOPPED or first_answer(answers[-1]).get("unknown"): break
        return answers[0] if answers[0].get("error") in STOPPED - {"not_known"} else together(answers, tasks, given.get("to"))

    async def task_called(self, given, whole):
        """The change for the number of the only task that has this title. `whole`: what the title may be instead, if the project that was named is part of it.
        Titles that are only like it are asked about."""
        exact, near = {}, {}
        for title, wanted in [(given["title"], given), *((title, {key: value for key, value in given.items() if key != "project"}) for title in whole)]:
            ways = dict.fromkeys((title, apart(title), spelled(title)))
            for words in ways:
                rows, answer = await self.every_task({**{key: wanted[key] for key in ("project", "agent", "status") if key in wanted}, "query": words})
                if "error" in answer: return answer
                for row in rows: (exact if has_title(row, ways) else near)[row["id"]] = row, wanted
        if len(exact) == 1: return await self.as_numbered(*next(iter(exact.values())))
        if exact: return not_one("Several tasks fit", exact.values())
        return {"error": "no_exact_match", "hint": "Nothing was changed. No task has that title. Ask which task they mean.", "choices": [row for row, _ in near.values()]}

    async def every_task(self, wanted):
        """All tasks that Build finds, and its last answer, or why some of them can't be seen. Another one may have the same title."""
        rows, offset = [], {}
        for _ in range(PAGES):
            answer = await self.use("find_tasks", {**wanted, **offset})
            rows += answer.get("rows") or []
            if "error" in answer: return rows, answer
            if GAPS.search(str(answer.get("note", ""))): break
            if not answer.get("next_offset"): return rows, answer
            offset = {"offset": answer["next_offset"]}
        return rows, {"error": "task_list_not_read", "hint": "Nothing was changed, because I can't see every task right now, so another one may be called that. You can still say the task's number."}

    async def as_numbered(self, row, given):
        """Its number and its project, because a title may also read as a number. If no project was said, it has to be in the open one."""
        numbered = by_number(row)
        if not numbered: return not_one("That task has no number here", ())
        given = {key: value for key, value in given.items() if key != "title"}
        if identity(given.get("project")) == "project": return {**given, "task": numbered["task"]}
        if "project" not in given:
            here = await self.open_project()
            if not here: return {"error": "missing_target", "hint": "Nothing was changed. Ask which project the task is in.", "choices": [row]}
            if (here["name"], here.get("device")) != (row["project"], row.get("device", here.get("device"))):
                return {"error": "task_not_in_open_project", "hint": "Nothing was changed. Ask which project the task is in.", "choices": [row]}
        return {**given, **numbered}

    async def answer_request(self, given, _):
        return await self.use("answer_request", {"request": given["name"], "text": given["answer"]})

    async def submit_verdict(self, given, _):
        task = await self.task_id(given["task"], near=False) or given["task"]
        if task not in self.revisions:
            answer = await self.review_of(task, near=False)
            if answer.get("revision") is None:
                return answer
        return await self.use("submit_verdict", {"task": task, "revision": self.revisions[task], "verdict": given["verdict"]})
