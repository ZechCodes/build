"""What the user may say to give tasks another status, from the first word to the last.

`GRAMMAR` is all of it. A sentence with one word more or less than that means nothing here, so a "don't", an "except" or a "he said" that nobody
thought of can't be passed over. Every way to read a sentence is found, with the names that Build has. Tasks are only changed if there is one.
"""
import functools, re
from typing import NamedTuple

NOBODY, ANYONE, HERE, THIS_TASK = "nobody", "anyone", "this project", "this task"
UNFINISHED = "unfinished"   # Every status before done.
LONGEST = 60                # Words and marks. Nobody says more to change a status.
NAME = 8                    # Words of an agent's or project's name.

# An order, for the tasks as they are called in it or, after they have been named, for "them".
ORDER = """(close | cancel) {0} {{to=Closed}}
        | mark {0} [as] <new>
        | (set | change | switch) [the status of] {0} to <new>
        | (move | send) {0} [back] (to | into) <new>
        | put {0} [back] (to | into | in) <new>"""

# <rule>, [optional], (one | or the other) and {what it means}. Names in capitals are looked up: see `Reading.named`.
GRAMMAR = f"""
said     = <open> [<place> [,]] <order> [<place>] <end>
         | <open> [<place> [,]] <ask> <order> [<place>] <end> [?]
         | <open> [<place> [,]] <told> <end>
         | <open> [<ask>] <them> <end> [?] {{which=one}}
open     = | (okay | ok | please | um | uh) [, | . | !] <open>
ask      = (can | could | would | will) you [please]
end      = [[, | .] please] [. | !]

order    = {ORDER.format("<tasks>")}
them     = {ORDER.format("(it | them | those | those tasks | all of it | all of them)")}
new      = (done | finished | complete | completed) {{to=Done}}
         | (closed | cancelled | canceled) {{to=Closed}}
         | [in | an | the | under] review {{to=In review}}
         | [in] progress {{to=In progress}}
         | [in] [the] backlog {{to=Backlog}}
         | ready {{to=Ready}}

tasks    = <this> | <numbers> [<place>] | <titled> [<place>] | <many> | <which one>
this     = this (task | one) {{task=this task; project=}}
numbers  = task [number] [#] <ONE NUMBER> | (number | #) <ONE NUMBER> | (task | tasks | numbers) <list>
list     = <item> [,] and <item> | <item> , <list>
item     = [task] [number] [#] <NUMBER>
titled   = [the] task (called | named | titled) <TITLE> | the <TITLE> task

many     = [all [of]] [the] <kinds> tasks <details>
         | every <kinds> task <details>
         | (everything | whatever) <detail> <details>
         | (everything | whatever) (is | 's) <state> <details>
         | [everything in | all of] (the | <owner>) backlog <details> {{status=Backlog}}
kinds    = | <kind> <kinds>
kind     = <owner> | <known agent> | <known project> | unassigned {{agent=nobody}}
         | [in] review {{status=In review}} | [in] progress {{status=In progress}} | backlog {{status=Backlog}} | ready {{status=Ready}}
         | (open | unfinished) {{status=unfinished}} | (done | finished) {{status=Done}} | closed {{status=Closed}}
owner    = (<agent> | <project>) <'s> | this project 's {{project=this project}}
's       = 's ['] | '
details  = | <detail> <details>
detail   = <place> | <at> | that (is | are | 's) <state> | that (isn't | aren't) (done | finished) {{status=unfinished}}
         | (assigned to | for | of) <agent> | [that] <agent> (<has> | put <at>)
         | [that] nobody has {{agent=nobody}} | [that are] (unassigned | assigned to nobody | without an agent) {{agent=nobody}}
has      = [still] has | is doing
state    = <at> | ready {{status=Ready}} | (done | finished) {{status=Done}} | closed {{status=Closed}} | not (done | finished) {{status=unfinished}}
at       = (in | under) review {{status=In review}} | in progress {{status=In progress}} | in the backlog {{status=Backlog}} | (open | unfinished) {{status=unfinished}}

which one = <some> <kinds> (task | tasks) <details> {{which=one}} | <some> of <many> {{which=one}} | (task | tasks | number | numbers) <either> {{which=one}}
some     = any [one] | one | some | either | another | a | an | most | half | a few | a couple | <COUNT> | the (first | last | next | other) [<COUNT>]
either   = <item> or <item> | <item> , <either> | <item> [,] and <either>

told     = <many> can [all] (be closed {{to=Closed}} | be (marked [as] | set to | moved [back] to) <new> | go [back] to <new>)
         | i don't need anything [that] <agent> <has> <details> (anymore | any more) [,] so close (it [all] | all of it | everything) {{to=Closed}}
         | <agent> has finished everything <place> <pause> <them>
         | <agent> is finished <place> <pause> close all (their | its | his | her) tasks {{to=Closed}}
         | <many> (is | are) (good | fine) <pause> <them>
         | clear out <project> <'s> backlog <pause> close everything in it {{to=Closed; status=Backlog}}
pause    = . | , | : | ;

place    = (in | on | from | for) <project> | (in | on | from | for) this project {{project=this project}} | here {{project=this project}}
project  = [the] <PROJECT> [project]
agent    = [the] <AGENT> [agent] | [the] project agent (for | of | in) <PROJECT'S AGENT> | <PROJECT'S AGENT> 's [project] agent | the <PROJECT'S AGENT> [project] agent
known agent = <KNOWN AGENT>
known project = <KNOWN PROJECT>

yes      = (yes | yeah | yep | yup | sure | right | correct | exactly | that 's (right | it)) <end>
answer   = [it 's | i mean] (<this> | <numbers> [<place>] | <NUMBER> [<place>] | <titled> [<place>] | <place> | <project> | this (one | project) {{project=this project}} | <agent>) <end>
"""
GROUPS = re.compile(r"[1-9]\d? \d\d|[1-9](?: (?:\d|oh|o)){2,3}")   # "Task 2 12" and "task 2 oh 9" are one number. No task is called by two.


class Meaning(NamedTuple):
    """One way to read what was said. `task`: what each single one is called, or none if it is for all that fit."""
    to: str = ""
    task: tuple = ()
    agent: str = ""
    status: str = ""
    project: str = ""
    which: str = ""      # Only some are meant, and the words don't say which.
    unknown: tuple = ()  # "agent" or "project", and a name that Build doesn't have.
    whole: tuple = ()    # What the task may be called as well: "Log in in Pear" is "Log in" in Pear, or a task of that title.

    @property
    def lacks_project(self): return not self.task and not self.project and self.agent in ("", NOBODY)

    def without(self, part): return self._replace(**{part: type(getattr(self, part))()}, **({"whole": ()} if part == "task" else {}))

    def of(self, part, name): return self.without(part)._replace(**{part: (name,) if part == "task" else name})

    def given(self):
        """What `change_status` needs. What wasn't said of all the tasks is said openly."""
        said = {key: value for key, value in (("agent", self.agent), ("status", self.status), ("project", self.project)) if value}
        if not self.task: return {"to": self.to, "agent": ANYONE, **said}
        return {"to": self.to, "task": ", ".join(self.task), **said, **({"whole": "\n".join(self.whole)} if self.whole else {})}


def rules(text):
    """The grammar as nested tuples: ("any", …), ("all", …), ("word", …), ("rule", …) and ("means", …)."""
    found = {}
    for name, body in re.findall(r"^(['\w][\w ]*?) *= (.*(?:\n +.*)*)", text, re.M):
        parts = re.findall(r"<[^>]+>|\{[^}]*\}|[\[\]()|]|[^\s\[\]()|<>{}]+", body)
        found[name] = one_of(parts)
        assert not parts, f"{name}: {parts}"
    return found


def one_of(parts):
    """What stands between "|", up to the bracket that ends it."""
    ways = [[]]
    while parts and parts[0] not in ("]", ")"):
        part = parts.pop(0)
        if part == "|": ways.append([])
        elif part in "[(":
            inner = one_of(parts)
            parts.pop(0)
            ways[-1].append(("any", (inner, ("all", ()))) if part == "[" else inner)
        elif part[0] == "<": ways[-1].append(("rule", part[1:-1]))
        elif part[0] == "{": ways[-1].append(("means", tuple(tuple(map(str.strip, one.split("="))) for one in part[1:-1].split(";"))))
        else: ways[-1].append(("word", part))
    return ("any", tuple(("all", tuple(way)) for way in ways))


RULES = rules(GRAMMAR)
WORD = re.compile(r"'s\b|\d+(?:[.,]\d+)+|[^\W_]+(?:'(?!s\b)[^\W_]+)*|\S")
PLURAL = re.compile(r"\w.*[^\Ws]s")
ENDS = set(".!?:;…\"")                # No name or title goes on after these.
# Build takes these for the task on screen or for a number, so voice asks which task has such a title.
NO_TITLE = re.compile(r"#? ?\d+|this|(?:this|the current|the open) task|(?:task|agent|project)-\w+", re.I)
NO_NAME = set(re.findall(r"[a-z']+", re.sub(r"\{.*?\}|<.*?>", " ", GRAMMAR))) | set("everyone everybody anyone anybody no never but except unless if maybe perhaps said was were me my mine we our us or".split())   # In a name that Build doesn't have.


def squeezed(name):
    """A name as a listener may write it: "Shop builder" or "Shopbuilder"."""
    return re.sub(r"\W|_", "", re.sub(r"^the ", "", name.strip().lower()))


class Reading:
    """One sentence, read with the names that Build has. `guessing`: with names in it that Build doesn't have, only to say so."""

    def __init__(self, words, agents, projects, guessing=False):
        self.words, self.guessing = re.sub(r"(?<=\w)-(?=\w)", " ", words.replace("’", "'")), guessing
        # Parakeet may leave out the apostrophe: "builders" is that word, or "builder" and "'s". `cut`: where such a word was taken apart.
        found = [(one[0].lower(), *one.span()) for one in WORD.finditer(self.words)]
        parts = [part for word, start, end in found for part in ([(word[:-1], start, end - 1, word), ("s", end - 1, end, word)] if PLURAL.fullmatch(word) else [(word, start, end, word)])]
        self.marks, self.at, self.whole = [one[0] for one in parts], [one[1:3] for one in parts], [one[3] for one in parts]
        self.cut = {at for at, one in enumerate(parts) if one[0] != one[3] and one[0] == "s"}
        self.names = {"agent": self.by_letters(agents), "project": self.by_letters(projects)}
        self.of = functools.cache(self.of)

    @staticmethod
    def by_letters(names):
        found = {}
        for name in names: found.setdefault(squeezed(name), []).append(name)
        return found

    def meanings(self, rule):
        """Every way to read the whole of it."""
        if not self.marks or len(self.marks) > LONGEST: return set()
        return {self.meaning(said) for end, said in self.of(("rule", rule), 0) if end == len(self.marks)}

    @staticmethod
    def meaning(said):
        found = dict(said)
        task = found.pop("task", ())
        if not task and "to" in found and "which" not in found: found.setdefault("status", UNFINISHED)   # "All tasks" and "all open tasks" are the same.
        return Meaning(**found, task=tuple(dict.fromkeys((task,) if isinstance(task, str) else task)))

    def of(self, rule, start):
        """Where this rule may end if it begins at `start`, each with what it means."""
        kind, what = rule
        if kind == "word": return {(end, ()) for end in self.word(what, start)}
        if kind == "means": return {(start, what)}
        if kind == "any": return {one for way in what for one in self.of(way, start)}
        if kind == "rule": return self.of(RULES[what], start) if what in RULES else set(self.named(what, start))
        ends = {(start, ())}
        for part in what: ends = {(end, both) for at, before in ends for end, after in self.of(part, at) if (both := joined(before, after)) is not None}
        return ends

    def word(self, what, start):
        if start in self.cut: return [start + 1] if what == "'s" else []
        if start + 1 in self.cut and self.whole[start] == what: return [start + 2]
        return [start + 1] if self.marks[start:start + 1] == [what] else []

    def named(self, what, start):
        """The places where a number, a title or a name that begins at `start` may end."""
        if start in self.cut: return ()
        if "NUMBER" in what or what == "COUNT": return self.numbers(what, start)
        ends = range(start + 1, 1 + next((end for end in range(start, len(self.marks)) if self.marks[end] in ENDS), len(self.marks)))
        parts = [(end, self.words[self.at[start][0]:self.at[end - 1][1]]) for end in ends]
        if what == "TITLE": return ((end, (("which", "one") if NO_TITLE.fullmatch(said) else ("task", (said,)),)) for end, said in parts)
        return ((end, meant) for end, said in parts[:2 * NAME] for meant in self.called(what, said, set(self.whole[start:end])))

    def numbers(self, what, start):
        if what == "ONE NUMBER":
            for end in range(start + 2, start + 5):
                if GROUPS.fullmatch(" ".join(self.marks[start:end])): yield end, (("task", (f"#{re.sub('oh?', '0', ''.join(self.marks[start:end]))}",)),)
        if self.marks[start:start + 1] and self.marks[start].isdecimal(): yield start + 1, () if what == "COUNT" else (("task", (f"#{int(self.marks[start])}",)),)

    def called(self, what, said, words):
        """Who or what these words may name."""
        kind = "agent" if what in ("AGENT", "KNOWN AGENT") else "project"
        for name in self.names[kind].get(squeezed(said), ()): yield ("agent", f"Project agent for {name}") if what == "PROJECT'S AGENT" else (kind, name),
        if self.guessing and what in ("AGENT", "PROJECT") and len(words) <= 4 and not NO_NAME & words: yield ("unknown", (kind, said)), (kind, said)


def joined(before, after):
    """What two parts mean together; None if they say the same thing twice, except for several numbers."""
    if not before or not after: return before or after
    both, more = dict(before), dict(after)
    if "task" in both and "task" in more and isinstance(both["task"], tuple) and isinstance(more["task"], tuple): both["task"] += more.pop("task")
    if both.keys() & more.keys(): return None
    return tuple(sorted({**both, **more}.items()))


def readings(words, agents=(), projects=()):
    """Every meaning of a request for another status; none if it is anything else. Whatever a title may include is one meaning, because Build has the titles."""
    return as_one_title(Reading(words, agents, projects).meanings("said"))


def as_one_title(found):
    """Titles that may go on to different ends are one task called this or that. It is for Build's list to say which there is."""
    if len(found) < 2 or not all(one.task and not one.task[0].startswith("#") and one.task != (THIS_TASK,) and not one.which for one in found): return found
    first, *others = sorted(found, key=lambda one: (not one.project, len(one.task[0])))
    if any(one.project or one.to != first.to or not one.task[0].startswith(first.task[0]) for one in others): return found
    return {first._replace(whole=tuple(one.task[0] for one in others))}


def unknown_names(words, agents, projects):
    """Every way to read it with one name that Build doesn't have; none if it makes sense without."""
    found = Reading(words, agents, projects, guessing=True).meanings("said")
    return found if all(one.unknown for one in found) else set()


def tests_for_tasks(words, agents, projects):
    """ "Close all tests" may be how "tasks" was heard. That is only good for a question."""
    other = re.sub(r"\btest(s?)\b", r"task\1", words, flags=re.I)
    return readings(other, agents, projects) if other != words else set()


def agrees(words): return bool(Reading(words, (), ()).meanings("yes"))


def answers(words, lacks, agents=(), projects=()):
    """What an answer names of what the question was for: "agent", "project" or "task". A task may come with its project."""
    found = Reading(words, agents, projects).meanings("answer")
    return as_one_title({one for one in found if getattr(one, lacks) and (lacks == "task" or not one.task)})
