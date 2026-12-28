"""What the user says when tasks are to get another status: "Close this task", "Move task 212 to in review", "Close all of Mira's tasks in Pear".

Every word has to be accounted for. A left-out "in review" or "except the login one" would change tasks that the user never meant, so words
that nothing here understands are handed back, and whoever asked for the change has to refuse.
"""
import re
from typing import NamedTuple

from build_side import ONLY_ONE, UNFINISHED, folded, letters
from status_asks import BACKLOG, CLOSED, CLOSES, MOVES, OPENING, SETS, STATUS, TICKS, as_asked, parts_of, status_of
from tells import LEAD, in_line

NOBODY, ANYONE, HERE, THIS_TASK = "nobody", "anyone", "this project", "this task"

# Which tasks.
THAT = r"(?:(?:that|which|who)(?:'s)? )?"
NOBODY_HAS = (rf"{THAT}(?:nobody|no one|no-one|no agent)(?:'s)?(?: (?:has|is|owns|is assigned to))?(?: (?:working on|on|got|taken|picked up|doing|assigned))?(?: yet)?"
              rf"|{THAT}(?:(?:are|is) )?(?:(?:are|is)?n't|not) assigned(?: to (?:anyone|anybody|an agent|any agent|someone))?(?: yet)?|{THAT}(?:(?:are|is) )?unassigned"
              rf"|(?:without|with no|{THAT}(?:have|has|got) no|{THAT}(?:don't|doesn't) have|{THAT}never got) (?:an |any )?(?:agent|owner)|{THAT}(?:have|has|with) (?:nobody|no one)(?: (?:on|assigned to) (?:it|them))?|unowned|{THAT}(?:don't|doesn't|do not) belong to (?:anyone|anybody|any agent|an agent)")
NOT_FINISHED = rf"{THAT}(?:(?:are|is) )?(?:(?:are|is)n't|not)(?: yet)? (?:done|finished|completed?)(?: yet)?|{THAT}(?:(?:are|is) )?(?:still )?(?:unfinished|open|outstanding|remaining)(?! project)|left to do"
IN_THIS = r"(?:(?:in|on|from|for|of|at) )?(?:this|the current|the open) project(?:'s)?|in this one|on this board|\b(?:in|over) here\b|\bhere\b"
HAS_NOW = rf"{THAT}(?:(?:are|is|was|were) )?(?:(?:still|currently|now|already|sitting|waiting|put|marked|up|with the status) )*(?:(?:in|on|from|for|as) )?(?P<status>{STATUS})(?![\w'])"
NUMBERS = re.compile(r"(?:\b(?:tasks?|tickets?|issues?|numbers?|task number) |(?<!\S)#)#?(?P<all>\d+(?:(?: and| or)? #?\d+)*)(?![\w'])", re.I)
ONLY_NUMBERS = re.compile(r"\W*#?(?P<all>\d+(?: and #?\d+)*)\W*", re.I)
POINTS = re.compile(r"\b(?:this (?:task|ticket|issue)|(?<!\bin )this one|the (?:open|current) (?:task|ticket|issue)|the (?:task|one) (?:i'm looking at|i have open|i've got open|(?:open |here )?on (?:my|the) screen))(?:'s)?(?![\w'])", re.I)
SPOKEN_OF = re.compile(r"\b(?:(?:those|these|them|their|they|its|it)|(?:his|her)(?= )|that (?:task|one|ticket|issue))(?! (?:are|is))(?![\w'])", re.I)
MANY = re.compile(r"\b(?:tasks|tickets|issues|items|jobs|assignments|stuff|work|everything|anything|whatever|all|every|each|any|things?|the lot|whole|entire|queue|pile|workload|what|what's|across the board|ones(?= (?:that|which|in|with|without|nobody|no one|assigned)\b))(?:'s)?(?![\w'])", re.I)
ONE = re.compile(r"\b(?:task|ticket|issue|the one(?= (?:about|called|named) ))(?![\w'])", re.I)

FILLER = set("""a an the of all every each any task tasks ticket tickets issue issues everything anything whatever things one ones that which are is 's still currently now right
 please just and then me for back in on from to there over entire whole completely up out off thanks thank you's stuff work items item jobs job thing workload desk what what's across
 assignments pile plate queue list lot bits set complete single down left too as well down's else's tasks's stuff's list's it'll they'll status mean i i'm we've board""".split())
OF_AN_AGENT = set("""has have had got holds owns is are doing working on assigned belonging belongs to by with for from of been put was were gave given agent agents
 under responsible holding held carrying owned name sitting we""".split())
ANSWERS = set("yes no okay ok project it's one".split())
OF_A_TITLE = set("about called named titled regarding".split())
# What else can be closed, moved or put away. Without the word "task" these aren't the title of one.
NO_TITLE = re.compile(r"this|(?:.* )?(?:window|chat|panel|page|tab|app|menu|sidebar|dialog|question|conversation|screen|message|note|request|alert|call|voice|that)", re.I)
# Words that something still has to follow. "Close all tasks in" was cut short.
BREAKS_OFF = re.compile(r"\b(?<!\bworking )(?<!\bresponsible )(in|on|for|of|from|by|with|at|the|and|or|but|except|that|which|to|into)\s*$", re.I)
# Whatever of these is said, only a part is meant, or not now, or it is taken back. No title is looked for in such words, and no reason is given in them.
VAGUE = re.compile(r"\b(?:except|excluding|but|apart|besides|others?|than|rather|instead|only|especially|unless|if|until|till|when|once|while|after|before|later|soon|tomorrow|tonight"
                   r"|first|last|next|previous|rest|some|few|couple|half|most|many|several|older|oldest|newer|newest|latest|recent|small|big stuff|biggest|smallest|easiest|hardest|longest|shortest|urgent|important|wait|hold|actually|sorry|maybe|perhaps|or"
                   r"|leave|keep|skip|stop|ones|(?:two|three|four|five|six)(?= (?:of|tasks|tickets|issues|things|more)\b)|(?<!no )(?<!every )(?<!each )(?<!this )(?<!that )one of|imagine|suppose|says?|said|thinks?|told)\b", re.I)
# Not all of them, though every other word fits.
A_PART = re.compile(r"(?<!\bevery )(?<!\beach )(?<!\bno )\bone of\b|\bthe (?:left|right|top|bottom)\b|\bno (?:tasks?|tickets?|issues?|items|work)\b", re.I)
# What may be said around it: why it is time to do it.
OVER = (r"(?:finished|done|through|wrapped up|cancell?ed|complete|completed|retired|dropped|scrapped|shipped|good|fine|okay|ok|great|approved|ready to go|ready for review|ready(?: for (?:me|us))? to (?:look at|check|review|test|merge|try)|not needed|no longer needed)"
        r"(?: up)?(?: (?:with|for|now|today|this (?:morning|week|afternoon)))*(?![\w'])(?! (?:tasks?|tickets?|issues?|ones?|stuff|work|things?|items?|jobs?)\b)")
VERY = r"(?: (?:all|now|already|been|completely|really|pretty much|just))*"
IS = r"(?<!\bthat)(?<!\bwhich)(?<!\bwhat)(?<!\bwho)(?<!ever)(?: is| are|'s)"   # "Those that are done" says which ones.
REASONS = re.compile(rf"\b(?:(?:i|we) (?:are|am)|we're|i'm){VERY} {OVER}|^{OVER}(?: with)?(?! (?:in|on|from|for|by)\b)|{IS}(?: all)? {OVER}(?: to me)?|\blooks?(?: all)? {OVER}(?: to me)?"
                     rf"|{IS}(?: not|n't) (?:needed|happening)\b"
                     r"|\b(?:any ?more|any longer|clear out|clean up|so|because|since|ahead|go|okay|alright|hey|now that|there's|there is|i mean|no point (?:in )?keeping|around)\b"
                     r"|\bget\b(?=.* off (?:the|my) board\b)|\boff (?:the|my) board\b|(?<=\bgot )a (?:couple|few|bunch) of(?= things| tasks)", re.I)
# These say why only before the tasks are named. "The tasks that we don't need" are some of them.
FIRST_WHY = re.compile(r"^(?P<who>.*?)(?:\b(?:i|we)(?:'re|'m| are| am)? (?:don't|do not|no longer|won't) (?:need|want|be needing)\b|\b(?:doesn't|no longer) needs?\b|\bwe're ready for\b"
                       r"|\b(?:i|we)(?:'ve| have)? (?:just )?(?:looked|been|gone|went|checked|read)(?: it| them| this| that| everything)?(?: all)?(?: over| through| at)?(?: all)?(?: the reviews)?(?![\w']))", re.I)
HAS_FINISHED = rf"^(?:i|we)(?:'ve| have)?(?: just)? (?:cancell?ed|scrapped|dropped|stopped|retired|finished with) (?:the )?{{name}}(?![\w'])|^(?:the )?{{name}}(?: (?:is|has|got|was|has been)|'s|'s been)?{VERY} {OVER}(?= (?:in|on|over|everything|all|the|its|their|with|close|mark|move|so|\w+ing)\b|$)"
IS_FINISHED = re.compile(rf"^(?!.*{MANY.pattern})(?:that|(?P<what>.+?))(?:(?: (?:is|has|got|was)|'s){VERY} {OVER})(?![\w'])", re.I)   # No status that Build gave it.
ARE_FINISHED = re.compile(rf"(?P<what>\b{MANY.pattern}.*?)(?<!\bthat)(?<!\bwhich)(?<!\bwhat)(?<!\bwho)(?<!ever) (?:is|are){VERY} {OVER}(?![\w'])", re.I)
# A sentence of nothing but such words is no more than "yes, do it".
PLAIN = set("""i we you it it's this that that's these those they they're he she i'm we're is are isn't aren't was be been do does doing don't need needed want not no never happening going to works working work all
 looks look looked good fine great ok okay nice perfect approved done finished complete ready shipped cancelled canceled dropped any more anymore longer now already for me us of with and at since because as yep yes sure thanks everything there's nothing left the a one just
 through over good's think""".split())
# "Task 64 is all set. Put it down as done": what a sentence about one task may say, so that "it" can only be that task.
ONE_IS = re.compile(rf"(?:(?:the )?{NUMBERS.pattern}|(?P<this>this)(?P<task> one| task| ticket)?)(?P<so>(?: |').+)", re.I)
IS_SO = PLAIN - set("those these they they're them everything there's and a one nothing with that that's this it it's he she i i'm we we're you".split()) | set("all set got started begun s".split())
IT = re.compile(r"(?:it|that)(?: (?:down|back|over))?", re.I)
THOSE_THAT = re.compile(rf"{MANY.pattern} (?:that|which)\b", re.I)
A_SENTENCE = re.compile(r"\b(?:is|are|was|were|has|have|had|did|got|can|won't|will|isn't|aren't|don't|gave|made|went|came|\w+ed)\b|'(?:s|re|ve|m)\b", re.I)
WHOSE = re.compile(r"\b(?:its|their|his|her|(?:it|they|he|she)(?:'s| (?:is|was|were|are|has|have|had|got)))(?![\w'])", re.I)
THIS = re.compile(r"(?:(?:this|this one)(?:'s status)?|(?:the )?status of this)(?: all)?", re.I)
QUESTION = re.compile(r"(?:did|does|do|is|are|was|were|how|what|why|who|which|when|where|should|has|if|whether|have (?:i|you|we|they)|have\b.*\bbeen)\b", re.I)
TAG = re.compile(r"(?:(?:would|will|could|can) you|if you (?:can|could|don't mind)|thank you)(?: please)?", re.I)
NOT_THAT = re.compile(rf"(?:\b(?:don't|do not|never|not|no need to|without|stop|didn't|haven't|won't|shouldn't|can't)) (?:\w+ ){{0,2}}(?:{CLOSES}|{TICKS}|{SETS}|{MOVES}|clos\w+|mark\w+|mov\w+)\b", re.I)
OTHER_WISH = re.compile(r"\b(?:tell|ask|message|remind|let|create|file|add|make|write|say|(?<!\btasks )(?<!\bis )(?<!\bare )open|show|read|approve|reject)\b", re.I)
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
NO_ONE = set("""are is whoever agents that look looks its his her i me my mine we us our you your he she it they them their this that these those than but except not older newer last first next only with without if when until
 yesterday today week month day days weeks old new oldest newest some most half other others both and or done same about""".split())


def someone(said):
    """The name of an agent that isn't known here."""
    line = " ".join(said.words.split())
    found = SOMEONE.search(line)
    name = found and next(filter(None, found.groupdict().values()))
    if not name or set(name.lower().split()) & NO_ONE or all(word in FILLER for word in name.lower().split()): return ""
    said.words = f" {line.replace(found[0], re.sub(rf"{re.escape(name)}(?:'s)?", " ; ", found[0], count=1), 1)} "
    return re.sub(r"'s$", "", name)


TASKS = r"(?:tasks|tickets|issues|items|jobs|assignments|stuff|work|everything|anything|whatever)"
HOLDS = (rf"{{name}}(?:'s|') (?:[\w-]+ ){{{{0,3}}}}?{TASKS}|{{name}} (?:(?:still|now|currently|already|all) )*(?:has|have|got|owns|is (?:still )?(?:doing|working on)|working on|doing)"
         rf"|(?:assigned to|belong(?:s|ing)? to|{TASKS} (?:for|of|from|with)) (?:the )?{{name}}")
DENIED = re.compile(r"n't\b|\b(?:not|never|nobody|no|without|except|but|besides)\b", re.I)


def whose_list(words, agents=(), projects=()):
    """The agent whose tasks the words are about, as in "Which tasks does Mira have?"; "" if it is none that is known here, or several."""
    line = in_line(words)
    said = Named(line)
    first, second = (names_in(said, agents, projects)[0] for _ in range(2))
    holds = first in agents and not second and not DENIED.search(line) and re.search(rf"(?<![\w'])(?:{HOLDS.format(name=spelled(first))})(?![\w'])", line, re.I)
    return first if holds else ""


def asks_for_open(words):
    """Do they ask for the tasks that aren't finished, and for no status in particular?"""
    said = Named(in_line(words))
    return bool(MANY.search(said.words) and said.take(NOT_FINISHED) and not said.take(HAS_NOW))


def pointed_at(said):
    """The tasks that are named by number, or the one they are looking at."""
    found = NUMBERS.search(said.words) or ONLY_NUMBERS.fullmatch(said.words)
    tasks = tuple(f"#{number}" for number in dict.fromkeys(re.findall(r"\d+", found["all"]))) if found else (THIS_TASK,)
    found = found or POINTS.search(said.words)
    if not found: return ()
    said.words = said.words.replace(found[0], " ; ", 1)
    return tasks


def status_now(said):
    """The status that the tasks have now, if they said it."""
    if said.take(NOT_FINISHED): return UNFINISHED
    now = said.take(HAS_NOW)
    return status_of(now["status"]) if now else ""


def one_task(known, left, words):
    """The one task that they mean by its title, or as the only one."""
    title = " ".join(word for word in left if word.lower() not in OF_A_TITLE)
    if VAGUE.search(words): return known._replace(rest=title or "which task")
    if title and not ONE.search(words) and (NO_TITLE.fullmatch(title) or " " not in title): return known._replace(rest=title)
    if title: return known._replace(tasks=(title,), spoken_of=known.spoken_of and not known.agent)
    if known.spoken_of: return known
    return known._replace(tasks=(ONLY_ONE,), rest="" if (known.agent or known.status) and ONE.search(words) else "which task")


def told(to, words, agents=(), projects=()):
    """Which tasks the words mean, with whatever in them is not understood."""
    said = Named(re.sub(r"(?<='s) name on (?:it|them)\b", "", words, flags=re.I))
    tasks = pointed_at(said)
    here = said.take(IN_THIS)
    agent, project = names_in(said, agents, projects)
    if not agent and said.take(NOBODY_HAS): agent = NOBODY   # Before the status: "that aren't assigned" is none.
    status = status_now(said)
    many = bool(MANY.search(words)) or status == BACKLOG and not ONE.search(words)
    if many and not agent and not tasks: agent = someone(said)
    spoken_of = not tasks and bool(SPOKEN_OF.search(said.words))
    if spoken_of: said.words = SPOKEN_OF.sub(" ; ", said.words)
    left = said.left(OF_AN_AGENT if agent else {"put"} if status else ())
    if cut_short := BREAKS_OFF.search(said.words): left.append(cut_short[1])
    if project and here: left.append(HERE)
    if tasks and MANY.search(re.sub(r"\ball (?:of )?\s*(?=;)", "", said.words)): left.append("all")   # "This task and all of Mira's."
    known = Asked(to, tasks, agent, status, project or (HERE if here else ""), spoken_of)
    if tasks or many or spoken_of and not ONE.search(words): return known._replace(rest=" ".join(left))
    return one_task(known, left, words)


def project_in(words, projects):
    """The project that a short answer names, such as "Pear", "in this one" or "the Pear project"; None if it says anything else."""
    said = Named(in_line(words))
    here = said.take(IN_THIS) or re.fullmatch(r"\W*(?:in )?this one\W*", words, re.I) and said.take("(?:in )?this one")
    _, project = names_in(said, (), projects)
    return None if said.left(ANSWERS) or bool(here) == bool(project) else project or HERE


def asked(words, agents=(), projects=()):
    """The change that the user asks for in so many words; None if they ask for anything else or more, or if part of it isn't clear."""
    change = len(parts_of(words)) and not asks_more(words) and understood(words, agents, projects)
    return change if change and not change.rest else None


def asks(words):
    """Do they ask for another status of a task at all?"""
    line = in_line(words)
    found = not NOT_THAT.search(line) and not QUESTION.match(line) and as_asked(line)
    return bool(found) and (bool(ONE.search(line)) or not re.fullmatch(rf"(?:the |my )?(?:{NO_TITLE.pattern}|it|\S+)", found[1].strip(), re.I))


def may_ask(words):
    """Do they ask for it, or say it so loosely that only the names of the agents tell, as in "Mira is finished in Pear. Close all her tasks."?"""
    return asks(words) or understood(words) is not None


def asks_more(words):
    """Do they ask for something else as well, as in "Close task 62 and tell Mira"?"""
    return bool(AND_ALSO.search(in_line(words)) or any(OTHER_WISH.match(re.sub(rf"^{LEAD}", "", in_line(part))) and not as_asked(in_line(part)) for part in re.split(r"[.?!;:,]+(?=\s|$)", words)))


def tasks_for_tests(words):
    """ "Close all tests for Mira" is how "tasks" is heard. Build has no tests that could be closed."""
    return words if re.search(r"\btasks?\b", words, re.I) else re.sub(r"\b((?:all|the|these|those|this|any|every|'s|s) (?:\w+ )?)test(s?)\b", r"\1task\2", words, flags=re.I)


class Request(NamedTuple):
    """What asks for the change, and the sentences around it."""
    to: str
    which: str
    before: list
    after: list
    other: str = ""    # Another change that is asked for as well.


def request_in(words):
    """The last request for a status in the words; None if there is none, or if it is a question or taken back."""
    parts = parts_of(words)
    found = [(at, asks_for) for at, part in enumerate(parts) if (asks_for := as_asked(AND_ALSO.split(part)[0].strip()))]
    if not found or any(NOT_THAT.search(part) for part in parts): return None
    at, (to, which) = found[-1]
    before, after = [part for part in (OPENING.sub("", part + " ").strip() for part in parts[:at]) if part], parts[at + 1:]
    if any(QUESTION.match(part) or OTHER_WISH.search(part) for part in before) or QUESTION.match(OPENING.sub("", parts[at])): return None
    after = after[:next((n for n, part in enumerate(after) if OTHER_WISH.match(OPENING.sub("", part))), len(after))]
    for earlier, (first_to, first_which) in found[:-1]: before[before.index(OPENING.sub("", parts[earlier]))] = first_which if first_to == to else first_to
    return Request(to, which, before, after, " ".join(first[0] for _, first in found[:-1] if first[0] != to))


def names_only(part, agents, projects):
    """Of a sentence that only gives a reason, who and where it is about: "We scrapped the Mira idea". None if it could be about certain tasks."""
    if MANY.search(part) or ONE.search(part) or NUMBERS.search(part) or VAGUE.search(part) or not A_SENTENCE.search(part): return None
    said = Named(part)
    here = said.take(IN_THIS)
    agent, project = names_in(said, agents, projects)
    if said.take(HAS_NOW) or any(names_in(said, agents, projects)) or agent.startswith("Project agent"): return None
    return " ; ".join(filter(None, (agent, project and f"in {project}", here and HERE)))


def reason(part, agents):
    """The sentence without what only says that it is time to do it."""
    if TAG.fullmatch(part) or all(word in PLAIN for word in part.lower().split()) and not THOSE_THAT.search(part): return ""
    for name in agents: part = re.sub(HAS_FINISHED.format(name=spelled(name)), name, part, flags=re.I)
    if (why := FIRST_WHY.search(part)) and not MANY.search(why["who"]) and not ONE.search(why["who"]): part = f"{why['who']} {part[why.end():]}"
    part = ARE_FINISHED.sub(r"\g<what>", part)
    return REASONS.sub(" ", IS_FINISHED.sub(r"\g<what>", part))


def the_one_before(to, before):
    """The one task that the sentences before "it" are about, and the sentences that are left; two of them if it could be either."""
    about = {}
    for part in before:
        found = ONE_IS.fullmatch(re.sub(r" after all$", "", part))
        if not found or not (found["this"] or found["all"].isdigit()) or not all(word in IS_SO for word in re.findall(r"[\w']+", found["so"].lower().replace("'s", " s"))): continue
        if found["this"] and not found["task"] and to == CLOSED: continue   # "This isn't needed. Close it" may be a window.
        about[part] = THIS_TASK if found["this"] else f"#{found['all']}"
    return " ; ".join(dict.fromkeys(about.values())), [part for part in before if part not in about]


def says_whose(which, agents, projects):
    """Do the words of the request say by themselves whose tasks are meant?"""
    if NUMBERS.search(which) or POINTS.search(which): return True
    return bool(MANY.search(which) and (WHOSE.search(which) or names_in(Named(which), agents, projects)[0]))


def understood(words, agents=(), projects=()):
    """The change that the user asks for, with the reasons they give, such as "Mira is finished in Pear. Close all her tasks."; None if they ask for none."""
    request = request_in(tasks_for_tests(words))
    if not request: return None
    to, which, before, after, other = request
    if THIS.fullmatch(which) and not re.match(rf"{LEAD}cancel", in_line(words), re.I): which = THIS_TASK
    if IT.fullmatch(which):
        one, others = the_one_before(to, before)
        if one: which, before = one, others
    whose = says_whose(which, agents, projects)
    around = []
    for part in before:
        named = names_only(part, agents, projects) if whose else None
        around.append(reason(part, agents) if named is None else named)
    after = [reason(part, agents) for part in after]
    if any(NUMBERS.search(part) or POINTS.search(part) for part in around): which = SPOKEN_OF.sub(" ", which)
    if whose or NUMBERS.search(which) or POINTS.search(which): after = [re.sub(r"\b(?:it|they|he|she)\b", " ", SPOKEN_OF.sub(" ", re.sub(r"\bof (?=them|those|these)", "", part, flags=re.I)), flags=re.I) for part in after]
    change = told(to, " ".join([which, *around, *after]), agents, projects)
    if change.spoken_of and (around or after) and (change.agent or change.project or change.status) and MANY.search(" ".join([which, *around, *after])): change = change._replace(spoken_of=False)
    none = A_PART.search(words) if not change.rest else None   # "No tasks can be closed" lost its "no" as a mere sound.
    return change._replace(rest=" ".join(filter(None, (change.rest, other, none and none[0]))))
