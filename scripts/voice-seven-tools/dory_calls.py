"""How Dory calls its tools: one line such as search("task", status="in review").

Dory writes about 37 tokens a second. A call in this form takes a quarter of the tokens of the one it was trained with, and Dory writes it
as reliably once it has seen a few (`EXAMPLES` in dory_words.py).
"""
import ast, json, re
from typing import NamedTuple


class Form(NamedTuple):
    """What a call stands for: one of the seven tools, the names of its arguments in order, and those that never change."""
    tool: str
    names: tuple
    fixed: dict = {}


FORMS = {
    "search": Form("search", ("kind", "status", "place", "words", "offset")),
    "read": Form("read", ("name", "what")),
    "open": Form("open", ("name", "kind")),
    "send": Form("send_message", ("agent", "message")),
    "create": Form("create_task", ("task", "project")),
    "answer": Form("answer_request", ("name", "answer")),
    "approve": Form("submit_verdict", ("task",), {"verdict": "approve"}),
    "reject": Form("submit_verdict", ("task",), {"verdict": "reject"}),
    "say": Form("say", ("text",)),
}
ALIASES = {"request": "name"}  # The name that Dory is given for an argument, where it is clearer.
BEGINS = re.compile(rf"({'|'.join(FORMS)})\(")
SENTENCE = re.compile(r"(?<=[.?!])[\"')]*\s+|\n+")
UNREADABLE = "Nothing was done, because the call could not be read. Write it again on one line, with double quotes around each argument."


def parse(line):
    """What Dory called, the tool it stands for and its arguments; None instead of the arguments if they can't be read."""
    called = BEGINS.match(line)[1]
    form = FORMS[called]
    try:
        call = ast.parse(line.strip(), mode="eval").body
        given = dict(zip(form.names, (ast.literal_eval(value) for value in call.args), strict=False))
        given |= {ALIASES.get(one.arg, one.arg): ast.literal_eval(one.value) for one in call.keywords}
    except (SyntaxError, ValueError, AttributeError): return called, form.tool, None
    if len(call.args) > len(form.names) or set(given) - set(form.names): return called, form.tool, None
    return called, form.tool, {**given, **form.fixed}


def written(tool, arguments):
    """The line that stands for a tool with these arguments."""
    called, form = next((called, form) for called, form in FORMS.items() if form.tool == tool and form.fixed.items() <= arguments.items())
    given = {key: json.dumps(value, ensure_ascii=False) for key, value in arguments.items() if key not in form.fixed}
    in_order = [name for at, name in enumerate(form.names) if set(form.names[:at + 1]) <= set(given)]
    return f"{called}({', '.join([given[name] for name in in_order] + [f'{key}={value}' for key, value in given.items() if key not in in_order])})"


class Pieces:
    """Takes a reply apart while it is written: ("sentence", words) and ("call", line)."""

    def __init__(self): self.rest = ""

    def add(self, text):
        self.rest += text
        while piece := self.next(): yield piece

    def is_sentence(self):
        """Is this the beginning of something to be said?"""
        return len(self.rest.split()) > 1 and not BEGINS.match(self.rest.lstrip())

    def next(self):
        self.rest = self.rest.lstrip()
        call = BEGINS.match(self.rest)
        parts = self.rest.split("\n", 1) if call else SENTENCE.split(self.rest, 1)
        if len(parts) < 2: return None
        self.rest = parts[1]
        return ("call" if call else "sentence"), parts[0]

    def last(self):
        """What is left when the reply has ended."""
        yield from self.add("\n")
