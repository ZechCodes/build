"""What Dory is told, from a JSON file: a profile. It has the rules, the tools' descriptions, a conversation that shows how it is done, and
the notes that Dory is given while it works. The program decides when a note is given, what a tool can do, and what is allowed.

    {"format": 1, "name": "Standard", "about": "...",
     "prompt": [{"id": "how-to-talk", "title": "How to talk", "text": "..."}],      joined in order; the tools follow the text of "tools"
     "tools": [{"name": "open", "arguments": "name, kind", "description": "..."}],
     "examples": [{"user": "...", "agent": "..."}],
     "notes": [{"id": "started", "title": "...", "text": "{called} has started."}]}   the words in braces are filled in here
"""
import hashlib, itertools, json, re
from dataclasses import dataclass, replace
from pathlib import Path

from dory_calls import BEGINS, parse
from dory_words import NO_NAME, folded

HERE = Path(__file__).resolve().parent
FORMAT = 1
MOST_BYTES = 1 << 16
MOST_TOKENS = 4_000       # Of everything in a profile. Standard has 2,352.
CONTEXT, SPARE = 8_192, 1_000  # Tokens that Dory can hold in each of its places, and what the user's devices and Dory's answer may take of them.
CHARACTERS = 3.7          # To a token, in what is found in Build. Plain English has more.
MOST_ROOM = 16_000        # Characters of a conversation before the oldest part is forgotten.
TOOLS = {"search": "kind, status, place, words, offset", "read": "name, what", "open": "name, kind", "send": "agent, message", "create": "task, project",
         "answer": "request, answer", "approve": "task", "reject": "task", "set_status": "task, status", "say": "text"}
# The notes, each with the word that it can't do without.
NOTES = {"working": None, "working-approval": None, "promised": None, "unsent": None, "claimed": None, "unopened": None, "gave-up": None, "asked-for-id": None,
         "update": "update", "interrupted": "last", "unheard": None, "while-working": "aside", "started": "called", "moved-on": None}
ADDED = {"working-approval", "moved-on"}   # These follow another text, and may be empty.
NO_TEXT = re.compile("[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]")
MARKS = re.compile(r"<\|[^|\s]*\|>|</?(?:think|tool_call|tool_response)>")   # Dory would take them for the end of a message.
ONE_LINE = ("id", "title", "name")
NAMING = ("name", "agent", "place", "project", "task")   # The arguments that can hold a name.
CAPITALS = re.compile(r"[a-z,;] ([A-Z][\w'’]*(?: [A-Z][\w'’]*)*)")
OURS = re.compile(r"I(?:['’]\w+)?|Build")


class Broken(ValueError):
    """Why a profile can't be used, in a sentence for whoever edits it."""


@dataclass(frozen=True)
class Profile:
    id: str
    hash: str         # Of the file.
    rules: str        # The user's devices follow them.
    tools: dict
    shown: list       # The conversation in which Dory sees how calls are written. Nothing in it is about the user.
    notes: dict
    pretend: tuple    # Names that are only in what Dory is shown.
    tokens: int | None = None

    def note(self, id, **words):
        """What Dory is told in the middle of a conversation."""
        words = {"more": "", **words}
        return f"[{re.sub(r'{(\w+)}', lambda m: str(words.get(m[1], m[0])), self.notes[id])}]"

    def added(self, id): return f" {self.notes[id]}" if self.notes[id] else ""

    def is_pretend(self, text, known=""):
        """Does it name something from the examples that isn't among what is known in this conversation?"""
        text, known = (f" {' '.join(folded(re.sub(r"['’]s\b", '', words)))} " for words in (text, known))
        return any(f" {name} " in text and f" {name} " not in known for name in self.pretend)

    def counted(self, tokens):
        """With how many tokens it has; None if Dory couldn't count them."""
        about = tokens or self.estimate
        if about > MOST_TOKENS: raise Broken(f"The chosen profile is too long: it has about {-(-about // 100) * 100:,} tokens, and {MOST_TOKENS:,} is the most.")
        return replace(self, tokens=tokens)

    @property
    def room(self):
        """How many characters a conversation may have."""
        return min(MOST_ROOM, int((CONTEXT - SPARE - (self.tokens or self.estimate)) * CHARACTERS))

    @property
    def estimate(self): return sum(map(len, (self.rules, *(one["content"] for one in self.shown)))) // 3


def read(id, data, built_in=None):
    """A profile from its file. What it lacks of the tools and notes is taken from the one that the mode comes with."""
    built_in = built_in or STANDARD
    return _read(id, data, built_in.tools, built_in.notes)


def _read(id, data, tools, notes):
    file = as_json(data, "The chosen profile")
    texts = Texts(file)
    prompt = texts.entries("prompt", "id", "title", "text")
    tools = tools | {one["name"]: one["description"] for one in texts.entries("tools", "name", "description")}
    examples = texts.entries("examples", "user", "agent")
    notes = notes | {one["id"]: one["text"] for one in texts.entries("notes", "id", "text")}
    check_prompt(prompt)
    check_examples(examples)
    check_notes(notes)
    shown = [{"role": role, "content": one[who]} for one in examples for role, who in (("user", "user"), ("assistant", "agent"))]
    return Profile(id, hashlib.sha256(data).hexdigest(), rules(prompt, tools), tools, shown, notes, names(prompt, examples))


def as_json(data, what):
    """A JSON object of the format that this program knows."""
    if len(data) > MOST_BYTES: raise Broken(f"{what} is too long: {MOST_BYTES >> 10} KB is the most.")
    try: found = json.loads(data.decode())
    except UnicodeDecodeError: raise Broken(f"{what} isn't UTF-8 text.") from None
    except json.JSONDecodeError as e: raise Broken(f"{what} isn't valid JSON: see line {e.lineno}.") from None
    except (ValueError, RecursionError): raise Broken(f"{what} isn't valid JSON.") from None
    if not isinstance(found, dict): raise Broken(f"{what} isn't a JSON object.")
    if type(found.get("format")) is not int or found["format"] != FORMAT: raise Broken(f"{what} has a format that this version of voice doesn't know.")
    return found


class Texts:
    """The lists in a profile. Whatever is in them is checked to be plain text."""

    def __init__(self, file): self.file = file

    def entries(self, section, *fields):
        found = self.file.get(section)
        if not isinstance(found, list): raise Broken(f'The chosen profile has no list "{section}".')
        return [{field: self.text(one, field, f'in "{section}", entry {number}') for field in fields} for number, one in enumerate(found, 1)]

    @staticmethod
    def text(one, field, where):
        text = one.get(field) if isinstance(one, dict) else None
        if not isinstance(text, str): raise Broken(f'The chosen profile has no text "{field}" {where}.')
        text = text.replace("\r\n", "\n").strip()
        if NO_TEXT.search(text): raise Broken(f"The chosen profile has a character that isn't text {where}.")
        if mark := MARKS.search(text): raise Broken(f"The chosen profile can't have {mark[0]} {where}, because Dory takes it for the end of a message.")
        if field in ONE_LINE and "\n" in text: raise Broken(f'The "{field}" has to be one line {where}.')
        return text


def check_prompt(prompt):
    if sum(one["id"] == "tools" for one in prompt) != 1: raise Broken('The prompt has to have exactly one section with the ID "tools".')
    if not any(one["text"] for one in prompt): raise Broken("The prompt of the chosen profile is empty.")


def check_examples(examples):
    for number, one in enumerate(examples, 1):
        if not all(one.values()): raise Broken(f"In the chosen profile, example {number} is missing what is said.")


def check_notes(notes):
    for id, word in NOTES.items():
        if id not in ADDED and not notes[id]: raise Broken(f'The note "{id}" is empty.')
        if word and f"{{{word}}}" not in notes[id]: raise Broken(f'The note "{id}" has to have {{{word}}} in it.')


def rules(prompt, tools):
    parts = ("\n".join(filter(None, (one["title"], one["text"], *(tool_lines(tools) if one["id"] == "tools" else ())))) for one in prompt)
    return "\n\n".join(filter(None, parts)) + "\n\n"


def tool_lines(tools):
    """What each tool is for. Neighbours of which the same is said share a line. A tool that a profile doesn't have isn't mentioned."""
    for about, same in itertools.groupby([name for name in TOOLS if name in tools], tools.get):
        yield f"- {' and '.join(f'{name}({TOOLS[name]})' for name in same)}{about and f': {about}'}"


def names(prompt, examples):
    """The names in the examples and in the calls that the rules show. Dory sometimes says one of them, as if it were the user's."""
    found = [name for text in (*(one["text"] for one in prompt), *(one["agent"] for one in examples)) for name in named_in_calls(text)]
    found += [name for one in examples for text in one.values() for name in CAPITALS.findall(text) if not OURS.fullmatch(name)]
    found = {" ".join(folded(name)) for name in found} - {""}
    return tuple(sorted(name for name in found if not any(f" {name} " in f" {longer} " for longer in found - {name})))   # "Mill" alone is a word.


def named_in_calls(text):
    for begins in BEGINS.finditer(text):
        call = text[begins.start():].split("\n")[0]
        _, tool, arguments = parse(call[:call.rfind(")") + 1] or call)
        for key, value in (arguments or {}).items():
            if key not in NAMING or not isinstance(value, str) or value.startswith("#") or (tool, key) == ("create_task", "task"): continue
            yield from (part for part in re.sub(r"^Project agent for ", "", value).split(" on ") if not NO_NAME.search(part))


STANDARD = _read("standard", (HERE / "profiles/standard.json").read_bytes(), {}, {})
PLAIN = _read("plain", (HERE / "profiles/plain.json").read_bytes(), {}, STANDARD.notes)   # For the mode in which Dory decides by itself.
