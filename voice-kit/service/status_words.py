"""What the user says when tasks are to get another status: "Close this task", "Move task 212 to in review", "Close all of Mira's tasks in Pear".

Every word has to be accounted for. A left-out "in review" or "except the login one" would change tasks that the user never meant, so words
that nothing here understands are handed back, and whoever asked for the change has to refuse.
"""
import re
from typing import NamedTuple

from build_side import ONLY_ONE, folded, letters
from tells import LEAD, in_line

CLOSED, DONE, UNFINISHED, NOBODY, ANYONE, HERE, THIS_TASK = "Closed", "Done", "unfinished", "nobody", "anyone", "this project", "this task"
STATUSES = {CLOSED: r"closed|cancell?ed", DONE: r"done|finished|completed?", "In review": r"(?:in |under )?review|being reviewed",
            "In progress": r"(?:in )?progress|being worked on|under ?way", "Backlog": r"backlog", "Ready": r"ready(?! for| to)"}
STATUS = rf"(?:the )?(?:{'|'.join(STATUSES.values())})(?: column| status| list)?"

# How the change is asked for, and what the tasks get.
CLOSES = r"(?:close|cancel)(?: (?:out|off|up|down))?"
TICKS = r"(?:complete|tick off|check off)"
SETS = r"(?:mark|set|flag|change|switch|turn)"
MOVES = r"(?:move|put|send|bring|take|shift|push|return)"
BEGINS = re.compile(rf"{LEAD}(?:(?P<close>{CLOSES})|(?P<tick>{TICKS})|(?P<set>{SETS})|(?P<move>{MOVES}))\b(?P<rest> .+)", re.I)
MAY = r"(?:can|could|should|may)(?: (?:all|now|both|just|also))*"
PASSIVE = re.compile(rf"(?P<rest>.+?) {MAY} (?:be (?P<how>{CLOSES}d|cancell?ed|completed)|(?:be (?:marked|set|moved|put|sent|changed)|go)(?: back)? (?:(?:to|into|in|as) )?(?P<to>{STATUS}))(?: now)?", re.I)
TO_LAST = re.compile(rf"(?P<one>.*)\b(?:back )?(?:to|into|as|to be|as being) (?P<to>{STATUS})(?![\w'])(?P<two>.*)", re.I)
IN_LAST = re.compile(rf"(?P<one>.+?)(?: back)? (?:in|on) (?P<to>{STATUS})(?P<two>)", re.I)
AT_END = re.compile(rf"(?P<one>.+)(?<!\bare)(?<!\bis)(?<!'s)(?<!\bnot)(?<!n't) (?P<to>{STATUSES[DONE]}|{STATUSES[CLOSED]})(?P<two>)", re.I)
AT_FRONT = re.compile(rf"(?P<one>)(?:as )?(?P<to>{STATUSES[DONE]}|{STATUSES[CLOSED]})(?P<two> (?:all|every|each|the|my|task|this|that|everything|whatever)\b.*)", re.I)
IN_PLACE_FIRST = re.compile(rf"(?P<place>(?:in|on|for) .+?) (?P<asks>{LEAD}(?:{CLOSES}|{TICKS}|{SETS}|{MOVES})\b.+)", re.I)

# Which tasks.
THAT = r"(?:(?:that|which|who)(?:'s)? )?"
NOBODY_HAS = (rf"{THAT}(?:nobody|no one|no-one|no agent)(?:'s)?(?: (?:has|is|owns|is assigned to))?(?: (?:working on|on|got|taken|picked up|doing|assigned))?(?: yet)?"
              rf"|{THAT}(?:(?:are|is) )?(?:(?:are|is)?n't|not) assigned(?: to (?:anyone|anybody|an agent|any agent|someone))?(?: yet)?|{THAT}(?:(?:are|is) )?unassigned"
              rf"|(?:without|with no|{THAT}(?:have|has) no|{THAT}(?:don't|doesn't) have) (?:an |any )?agent")
NOT_FINISHED = rf"{THAT}(?:(?:are|is) )?(?:(?:are|is)n't|not)(?: yet)? (?:done|finished|completed?)(?: yet)?|{THAT}(?:(?:are|is) )?(?:still )?(?:unfinished|open|outstanding|remaining)|left to do"
IN_THIS = r"(?:(?:in|on|from|for|of|at) )?(?:this|the current|the open) project(?:'s)?|\bin here\b|\bhere\b"
HAS_NOW = rf"{THAT}(?:(?:are|is|was|were) )?(?:(?:still|currently|now|sitting|put) )*(?:(?:in|on|from) )?(?P<status>{STATUS})(?![\w'])"
NUMBERS = re.compile(r"(?:\b(?:tasks?|tickets?|issues?|numbers?|task number) |(?<!\S)#)#?(?P<all>\d+(?:(?: and| or)? #?\d+)*)(?![\w'])", re.I)
ONLY_NUMBERS = re.compile(r"\W*#?(?P<all>\d+(?: and #?\d+)*)\W*", re.I)
POINTS = re.compile(r"\b(?:this (?:task|one|ticket|issue)|the (?:open|current) (?:task|ticket|issue)|the (?:task|one) (?:i'm looking at|i have open|on (?:my|the) screen))(?![\w'])", re.I)
SPOKEN_OF = re.compile(r"\b(?:(?:those|these|them|their|they|its|it)|(?:his|her)(?= )|that (?:task|one|ticket|issue))(?! (?:are|is))(?![\w'])", re.I)
MANY = re.compile(r"\b(?:tasks|tickets|issues|everything|anything|whatever|all|every|each|any|things)(?:'s)?(?![\w'])", re.I)
ONE = re.compile(r"\b(?:task|ticket|issue)(?![\w'])", re.I)

FILLER = set("""a an the of all every each any task tasks ticket tickets issue issues everything anything whatever things one ones that which are is 's still currently now right
 please just and then me for back in on from to there over entire whole completely up out off thanks thank you's""".split())
OF_AN_AGENT = set("has have had got holds owns is are doing working on assigned belonging belongs to by with for from of been put was gave given agent agents".split())
ANSWERS = set("yes no okay ok project it's one".split())
OF_A_TITLE = set("about called named titled regarding".split())
# What else can be closed, moved or put away. Without the word "task" these aren't the title of one.
NO_TITLE = re.compile(r"this|(?:.* )?(?:window|chat|panel|page|tab|app|menu|sidebar|dialog|question|conversation|screen|message|note|request|alert|call|voice|that)", re.I)
# Words that something still has to follow. "Close all tasks in" was cut short.
BREAKS_OFF = re.compile(r"\b(?<!\bworking )(in|on|for|of|from|by|with|at|the|and|or|but|except|that|which|to|into)\s*$", re.I)
# What may be said around it when Dory has understood that a change is wanted.
REASONS = re.compile(r"\b(?:i|we) (?:don't|do not|no longer) (?:need|want)\b|\b(?:is|are|'s|look|looks) (?:all )?(?:fine|good|okay|ok|great|approved)\b|\b(?:any ?more|any longer|clear out|clean up|so|because|since|ahead|go|okay|alright|hey)\b", re.I)
HAS_FINISHED = r"^(?:the )?{name} (?:is|has|'s)(?: all)? (?:finished|done)(?: with)?(?= (?:in|on|everything|all|the|its|their|with|close|mark|move|so|\w+ing)\b)"
IS_FINISHED = re.compile(rf"^(?!.*{MANY.pattern}.* (?:is|has)\b)(?:that|(?P<what>.+?))(?: (?:is|has)|'s)(?: (?:all|now|already))* (?:finished|done)(?: with)?(?![\w'])", re.I)   # No status that Build gave it.
QUESTION = re.compile(rf"(?:did|does|do|is|are|was|were|how|what|why|who|which|when|where|should|has|have|if|whether)\b", re.I)
NOT_THAT = re.compile(rf"(?:\b(?:don't|do not|never|not|no need to|without|stop|didn't|haven't|won't|shouldn't|can't)) (?:\w+ ){{0,2}}(?:{CLOSES}|{TICKS}|{SETS}|{MOVES}|clos\w+|mark\w+|mov\w+)\b", re.I)
OTHER_WISH = re.compile(r"\b(?:tell|ask|message|remind|let|create|file|add|make|write|say|open|show|read|approve|reject)\b", re.I)
AND_ALSO = re.compile(r"\b(?:and|then|also) (?:(?:then|also|please) )*(?=(?:tell|ask|message|remind|let|create|file|add|write|open|show|read|approve|reject)\b)", re.I)


class Asked(NamedTuple):
    """A change as the user's words give it. `tasks`: what each single one is called, or none if it is for all that fit."""
    to: str
    tasks: tuple = ()
    agent: str = ""
    status: str = ""
    project: str = ""
    spoken_of: bool = False   # "Those", "it": the words before say which.
    rest: str = ""            # What nothing here understands.

    @property
    def lacks_project(self): return not self.tasks and not self.project and self.agent in ("", NOBODY)

    def given(self):
        """What `change_status` needs. What wasn't said of all the tasks is said openly."""
        said = {key: value for key, value in (("agent", self.agent), ("status", self.status), ("project", self.project)) if value}
        return {"to": self.to, "task": ", ".join(self.tasks), **said} if self.tasks else {"to": self.to, "agent": ANYONE, "status": UNFINISHED, **said}


def status_of(words):
    """Build's name for a status."""
    bare = re.sub(r"^the | (?:column|status|list)$", "", folded(words))
    return next((name for name, ways in STATUSES.items() if re.fullmatch(ways, bare)), None)


def destination(found):
    """What the tasks get, and the words that say which tasks; None if no status is named."""
    rest = found["rest"].strip()
    if found["close"]: return CLOSED, rest
    if found["tick"]: return DONE, rest
    ways = (TO_LAST, IN_LAST) if found["move"] else (TO_LAST, AT_END, AT_FRONT)
    for way in ways:
        if to := way.fullmatch(rest): return status_of(to["to"]), f"{to['one']} {to['two']}".strip()
    return None


def as_asked(line):
    """The new status and which tasks, from a request that begins with the change or ends with it; None for any other words."""
    if found := BEGINS.fullmatch(line): return destination(found)
    if found := PASSIVE.fullmatch(line):
        how = found["how"] and folded(found["how"])
        return (DONE if how.startswith("complete") else CLOSED) if how else status_of(found["to"]), found["rest"]
    if (first := IN_PLACE_FIRST.fullmatch(line)) and (found := as_asked(first["asks"])): return found[0], f"{found[1]} {first['place']}"
    return None


class Named:
    """The words that are left while one part after another is taken out of them."""

    def __init__(self, words): self.words = f" {words} "

    def take(self, pattern):
        """The first place where this is said, taken out."""
        found = re.search(rf"(?<![\w'])(?:{pattern})(?![\w'])", self.words, re.I)
        if found: self.words = f"{self.words[:found.start()]} ; {self.words[found.end():]}"
        return found

    def left(self, but=()): return [word for word in re.findall(r"[\w#'-]+", self.words) if re.sub(r"'s$", "", word.lower()) not in FILLER and word.lower() not in but]


def spelled(name):
    """A name as a listener may write it: "Shop builder" or "Shopbuilder"."""
    return r"[ -]?".join(re.escape(part) for part in re.sub(r"^the ", "", folded(name)).split())


def names_in(said, agents, projects):
    """The agent and the project in the words. The longest name goes first: "Pear builder" isn't about Pear."""
    agent, project, both = "", "", {letters(name) for name in agents} & {letters(name) for name in projects}
    for name, kind in sorted({(name, kind) for kind, names in (("agent", agents), ("project", projects)) for name in names}, key=lambda one: (-len(one[0]), one)):
        way = rf"(?:the )?{spelled(name)}"
        if kind == "project" and not agent and said.take(rf"(?:the |(?:the )?project )agent (?:for|on|in|of|at) {way}(?:'?s)?|{way}(?:'?s)? (?:project )?agent(?:'?s)?"): agent = f"Project agent for {name}"
        elif letters(name) in both: continue
        elif kind == "agent" and not agent and said.take(rf"{way}(?:'?s|')?(?: agent(?:'?s)?)?"): agent = name
        elif kind == "project" and not project and said.take(rf"(?:(?:in|on|from|for|of|at|inside|within) )?(?:the )?(?:project )?{way}(?:'?s|')?(?: project(?:'s)?)?"): project = name
    if project and not agent and said.take(r"(?:the )?project agent(?:'?s)?"): agent = f"Project agent for {project}"
    return agent, project


# Someone who isn't among the agents known here. Build refuses a name that it doesn't know, so nothing is lost by taking the words for one.
SOMEONE = re.compile(r"(?:.*\b(?:of|all|for) )?(?:the |my )?(?P<own>[\w-]+(?: [\w-]+){0,3})'s\b(?=.*\b(?:tasks|everything|; tasks))"
                     r"|\b(?:tasks|everything|anything|whatever|all) (?:; )*(?:for|of|from|by|with|assigned to|belonging to|that) (?:the |my )?(?P<theirs>[\w-]+(?: [\w-]+){0,3}?)(?: (?:has|is doing|is working on|owns)(?: ;)*)? *(?:;.*)?$"
                     r"|\b(?:tasks|everything|anything|whatever) (?:that )?(?:the )?(?P<has>[\w-]+(?: [\w-]+){0,3}?) (?:has|is doing|is working on|owns)\b", re.I)
NO_ONE = set("""i me my mine we us our you your he she it they them their this that these those than but except not older newer last first next only with without if when until
 yesterday today week month day days weeks old new oldest newest some most half other others both and or done same about""".split())


def someone(said):
    """The name of an agent that isn't known here."""
    line = " ".join(said.words.split())
    found = SOMEONE.search(line)
    name = found and next(filter(None, found.groupdict().values()))
    if not name or set(name.lower().split()) & NO_ONE or all(word in FILLER for word in name.lower().split()): return ""
    said.words = f" {line.replace(found[0], re.sub(rf"{re.escape(name)}(?:'s)?", " ; ", found[0], count=1), 1)} "
    return re.sub(r"'s$", "", name)


def told(to, words, agents=(), projects=()):
    """Which tasks the words mean, with whatever in them is not understood."""
    said = Named(words)
    numbers = NUMBERS.search(said.words) or ONLY_NUMBERS.fullmatch(said.words)
    if numbers: said.words = said.words.replace(numbers[0], " ; ", 1)
    points = not numbers and POINTS.search(said.words)
    if points: said.words = said.words.replace(points[0], " ; ", 1)
    here = said.take(IN_THIS)
    agent, project = names_in(said, agents, projects)
    if not agent and said.take(NOBODY_HAS): agent = NOBODY
    status = said.take(NOT_FINISHED) and UNFINISHED or ""
    if not status and (now := said.take(HAS_NOW)): status = status_of(now["status"])
    the_backlog = status == "Backlog" and not ONE.search(words)
    many = bool(MANY.search(words)) or the_backlog
    if many and not agent and not numbers and not points: agent = someone(said)
    spoken_of = not numbers and not points and bool(SPOKEN_OF.search(said.words))
    if spoken_of: said.words = SPOKEN_OF.sub(" ; ", said.words)
    left = said.left(OF_AN_AGENT if agent else {"put"} if status else ())
    if cut_short := BREAKS_OFF.search(said.words): left.append(cut_short[1])
    known = Asked(to, (), agent, status, project or (HERE if here else ""), spoken_of)
    if project and here: left.append(HERE)
    if (numbers or points) and MANY.search(re.sub(r"\ball (?:of )?\s*(?=;)", "", said.words)): left.append("all")   # "This task and all of Mira's."
    if numbers: return known._replace(tasks=tuple(f"#{number}" for number in dict.fromkeys(re.findall(r"\d+", numbers["all"]))), rest=" ".join(left))
    if points: return known._replace(tasks=(THIS_TASK,), rest=" ".join(left))
    if many or spoken_of and not ONE.search(words): return known._replace(rest=" ".join(left))
    title = " ".join(word for word in left if word.lower() not in OF_A_TITLE)
    if title and not ONE.search(words) and (NO_TITLE.fullmatch(title) or " " not in title): return known._replace(rest=title)
    if title: return known._replace(tasks=(title,))
    return known._replace(tasks=() if spoken_of else (ONLY_ONE,), rest="" if spoken_of or agent or status else "which task")


def project_in(words, projects):
    """The project that a short answer names, such as "Pear", "in this one" or "the Pear project"; None if it says anything else."""
    said = Named(in_line(words))
    here = said.take(IN_THIS) or re.fullmatch(r"\W*(?:in )?this one\W*", words, re.I) and said.take("(?:in )?this one")
    _, project = names_in(said, (), projects)
    return None if said.left(ANSWERS) or bool(here) == bool(project) else project or HERE


def asked(words, agents=(), projects=()):
    """The change that the user asks for in so many words; None if they ask for anything else or more, or if part of it isn't clear."""
    if "?" in words and not re.match(rf"\W*{LEAD}(?:can|could|would|will) you\b|\W*(?:can|could|would|will) you\b", in_line(words), re.I): return None
    found = as_asked(in_line(words))
    change = found and told(*found, agents, projects)
    return change if change and not change.rest else None


def asks(words):
    """Do they ask for another status of a task at all?"""
    line = in_line(words)
    found = not NOT_THAT.search(line) and as_asked(line)
    return bool(found) and (bool(ONE.search(line)) or not re.fullmatch(rf"(?:the |my )?(?:{NO_TITLE.pattern}|it|\S+)", found[1].strip(), re.I))


def may_ask(words):
    """Do they ask for it, or say it so loosely that only the names of the agents tell, as in "Mira is finished in Pear. Close all her tasks."?"""
    return asks(words) or understood(words) is not None


def asks_more(words):
    """Do they ask for something else as well, as in "Close task 62 and tell Mira"?"""
    return bool(AND_ALSO.search(in_line(words)) or any(OTHER_WISH.match(re.sub(rf"^{LEAD}", "", in_line(part))) for part in re.split(r"[.?!;:,]+(?=\s|$)", words)))


def understood(words, agents=(), projects=()):
    """The change in a longer or looser request that Dory takes for one, such as "Mira is finished in Pear. Close all her tasks."; None if there is none in it."""
    parts = [in_line(part) for part in re.split(r"[.?!;:,]+(?=\s|$)", words) if in_line(part)]
    at = next((at for at in reversed(range(len(parts))) if as_asked(AND_ALSO.split(parts[at])[0].strip())), None)
    if at is None or any(NOT_THAT.search(part) for part in parts): return None
    asks_for, before, after = AND_ALSO.split(parts[at])[0].strip(), parts[:at], parts[at + 1:]
    if any(QUESTION.match(part) or OTHER_WISH.search(part) for part in before): return None
    after = after[:next((n for n, part in enumerate(after) if OTHER_WISH.match(re.sub(rf"^{LEAD}", "", part))), len(after))]
    to, which = as_asked(asks_for)
    around = []
    for part in before:
        for name in agents: part = re.sub(HAS_FINISHED.format(name=spelled(name)), name, part, flags=re.I)
        around.append(REASONS.sub(" ", IS_FINISHED.sub(r"\g<what>", part)))
    after = [IS_FINISHED.sub(r"\g<what>", part) for part in after]
    if any(NUMBERS.search(part) or POINTS.search(part) for part in around): which = SPOKEN_OF.sub(" ", which)
    if NUMBERS.search(which) or POINTS.search(which): after = [SPOKEN_OF.sub(" ", part) for part in after]
    change = told(to, " ".join([which, *around, *after]), agents, projects)
    if change.spoken_of and around and (change.agent or change.project): change = change._replace(spoken_of=False)
    return change
