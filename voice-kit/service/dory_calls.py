"""How Dory calls its tools: one line such as search("task", status="in review").

Dory writes about 37 tokens a second. A call in this form takes a quarter of the tokens of the one it was trained with, and Dory writes it
as reliably once it has seen a few (the examples in a profile).
"""
import ast, json, re
from typing import NamedTuple

import raw_text


class Form(NamedTuple):
    """What a call stands for: one of the seven tools, the names of its arguments in order, what else Dory calls them, and those that never change."""
    tool: str
    names: tuple
    also: dict = {}
    fixed: dict = {}


def also(**names): return {other: name for name, others in names.items() for other in others.split()}


FORMS = {
    "search": Form("search", ("kind", "status", "place", "words", "offset", "agent"), also(agent="who assignee owner", place="device environment project workspace", words="name title query text")),
    "read": Form("read", ("name", "what"), also(name="agent task project request title")),
    "open": Form("open", ("name", "kind"), also(name="agent task project request page title")),
    "send": Form("send_message", ("agent", "message"), also(agent="to name", message="text words")),
    "create": Form("create_task", ("task", "project"), also(task="title name text", project="place")),
    "answer": Form("answer_request", ("name", "answer"), also(name="request")),
    "approve": Form("submit_verdict", ("task",), also(task="name title"), {"verdict": "approve"}),
    "reject": Form("submit_verdict", ("task",), also(task="name title"), {"verdict": "reject"}),
    "change": Form("change_status", ("to", "task", "agent", "status", "project"), also(to="new_status", task="name title number tasks", agent="who assignee owner", status="now from", project="place")),
    "say": Form("say", ("text",)),
}
BEGINS = re.compile(rf"({'|'.join(FORMS)})\(")
SENTENCE = re.compile(r"(?<=[.?!])[\"')]*\s+|\n+")
# "You have six projects on Goblin:" can be said while Dory still writes the list. A question stays whole.
BEFORE_A_LIST = re.compile(r"(?!(?:do|did|does|which|what|who|should|would|could|can|is|are|or)\b)((?:[^\s.?!:]+\s+){3,}[^\s.?!:]+:)\s+", re.I)
LONG_PART = re.compile(r"(?:[^.?!\n]|[.?!](?=\S)){160,}?,(?=\s)")   # Of a sentence with a long list in it, so that nobody waits until all of it is written.
UNREADABLE = "Nothing was done, because the call could not be read. Write it again on one line, with double quotes around each argument."


class Wrong(ValueError):
    """An argument that the tool doesn't have, said in a way that Dory can put right."""


def parse(line):
    """What Dory called, the tool it stands for and its arguments; None instead of the arguments if they can't be read."""
    called = BEGINS.match(line)[1]
    form = FORMS[called]
    try: return called, form.tool, {**arguments(form, line), **form.fixed}
    except (SyntaxError, ValueError, AttributeError): return called, form.tool, None


def arguments(form, line):
    call = ast.parse(line.strip(), mode="eval").body
    known = ", ".join(form.names)
    if len(call.args) > len(form.names): raise Wrong(f"It has at most {len(form.names)} arguments: {known}.")
    given = dict(zip(form.names, map(value, call.args), strict=False))
    for one in call.keywords:
        name, said = one.arg if one.arg in form.names else form.also.get(one.arg), value(one.value)
        if name is None: raise Wrong(f"It has no argument {one.arg}. The only ones it has are {known}.")
        if name == "place" and name in given: said = said if said == given[name] else f"{given[name]} on {said}"
        elif name in given: raise Wrong(f"It was given {name} twice. The arguments it has are {known}, each once.")
        given[name] = said
    return given


def names_given(line):
    """The names of the arguments in a call, without what they say; None if it isn't even a call."""
    try: call = ast.parse(line.strip(), mode="eval").body
    except (SyntaxError, ValueError): return None
    return [one.arg for one in getattr(call, "keywords", ())]


def value(written):
    """Dory sometimes leaves out the quotes of a single word."""
    return written.id if isinstance(written, ast.Name) else ast.literal_eval(written)


def refusal(line):
    """What Dory is told about a call that `parse` can't read."""
    try: arguments(FORMS[BEGINS.match(line)[1]], line)
    except Wrong as wrong: return f"Nothing was done. {wrong} Write the call again."
    except (SyntaxError, ValueError, AttributeError): pass
    return UNREADABLE


def written(tool, arguments):
    """The line that stands for a tool with these arguments."""
    called, form = next((called, form) for called, form in FORMS.items() if form.tool == tool and form.fixed.items() <= arguments.items())
    given = {key: json.dumps(value, ensure_ascii=False) for key, value in arguments.items() if key not in form.fixed}
    in_order = [name for at, name in enumerate(form.names) if set(form.names[:at + 1]) <= set(given)]
    return f"{called}({', '.join([given[name] for name in in_order] + [f'{key}={value}' for key, value in given.items() if key not in in_order])})"


class Pieces:
    """Takes a reply apart while it is written: ("sentence", words), ("call", line), and ("raw", text) for what is neither."""

    def __init__(self): self.rest = ""

    def add(self, text):
        self.rest += text
        while piece := self.next(): yield piece

    def is_sentence(self):
        """Is this the beginning of something to be said?"""
        return len(self.rest.split()) > 1 and not BEGINS.match(self.rest.lstrip()) and not raw_text.waits(self.rest.lstrip())

    def is_call(self): return bool(BEGINS.match(self.rest.lstrip()))

    def next(self):
        self.rest = self.rest.lstrip()
        if BEGINS.match(self.rest): return self.taken("call", self.rest.split("\n", 1))
        line, *more = self.rest.split("\n", 1)
        self.rest = "\n".join([raw_text.unmarked(line), *more]).lstrip()
        if BEGINS.match(self.rest) or not line.startswith(self.rest[:1]): return self.next() if self.rest else None
        at = raw_text.begins(self.rest.split("\n", 1)[0])
        if at: return self.taken("sentence", self.first_sentence(self.rest[:at].rstrip() + "\n", self.rest[at:]))
        if at == 0: return self.taken("raw", raw_text.split(self.rest))
        if raw_text.waits(self.rest): return self.taken_line(self.rest.split("\n", 1))
        return self.taken("sentence", self.first_sentence(self.rest))

    def taken(self, kind, parts):
        if not parts or len(parts) < 2: return None
        self.rest = parts[1]
        return kind, raw_text.unmarked_at_end(parts[0]) if kind == "call" else parts[0]

    def taken_line(self, parts): return self.taken("raw" if raw_text.is_raw(parts[0]) else "sentence", parts)

    @staticmethod
    def first_sentence(text, after=""):
        """`after`: what follows the text, and isn't looked at."""
        part = BEFORE_A_LIST.match(text)
        found = [part[1], text[part.end():]] if part else None
        if not found and (part := LONG_PART.match(text)): found = [part[0], text[part.end():]]
        found = found or SENTENCE.split(text, 1)
        return [*found[:1], *(rest + after for rest in found[1:])]

    def last(self):
        """What is left when the reply has ended."""
        yield from self.add("\n")
        if self.rest.strip(): yield "raw", self.rest
        self.rest = ""
