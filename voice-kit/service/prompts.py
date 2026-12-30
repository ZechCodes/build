"""What Dory is told, from a JSON file: a profile. It has the rules, the tools' descriptions, a conversation that shows how it is done, and
the notes that Dory is given while it works. The program decides when a note is given, what a tool can do, and what is allowed.

    {"format": 1, "name": "Plain", "about": "...",
     "prompt": [{"id": "how-to-talk", "title": "How to talk", "text": "..."}],      joined in order; the tools follow the text of "tools"
     "tools": [{"name": "open", "arguments": "name, kind", "description": "..."}],
     "examples": [{"user": "...", "agent": "..."}],
     "notes": [{"id": "started", "title": "...", "text": "{called} has started."}]}   the words in braces are filled in here
"""
import hashlib, itertools, json, re
from dataclasses import dataclass, replace
from pathlib import Path

HERE = Path(__file__).resolve().parent
FORMAT = 1
MOST_BYTES = 1 << 16
MOST_TOKENS = 4_000       # Of everything in a profile.
CONTEXT, SPARE = 8_192, 1_000  # Tokens that Dory can hold in each of its places, and what the user's devices and Dory's answer may take of them.
CHARACTERS = 3.7          # To a token, in what is found in Build. Plain English has more.
MOST_ROOM = 16_000        # Characters of a conversation before the oldest part is forgotten.
TOOLS = {"search": "kind, status, place, words, offset", "read": "name, what", "open": "name, kind", "send": "agent, message", "create": "task, project",
         "answer": "request, answer", "approve": "task", "reject": "task", "set_status": "task, status", "assign": "task, agent", "say": "text"}
# The notes, each with the word that it can't do without.
NOTES = {"working": None, "working-approval": None, "working-unsure": None, "update": "update", "interrupted": "last", "unheard": None, "while-working": "aside", "started": "called", "moved-on": None}
ADDED = {"working-approval", "working-unsure", "moved-on"}   # These follow another text, and may be empty.
NO_TEXT = re.compile("[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]")
MARKS = re.compile(r"<\|[^|\s]*\|>|</?(?:think|tool_call|tool_response)>")   # Dory would take them for the end of a message.
ONE_LINE = ("id", "title", "name")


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
    tokens: int | None = None
    speech_rules: str = ""

    def note(self, id, **words):
        """What Dory is told in the middle of a conversation."""
        words = {"more": "", **words}
        return f"[{re.sub(r'{(\w+)}', lambda m: str(words.get(m[1], m[0])), self.notes[id])}]"

    def added(self, id):
        text = self.notes.get(id)
        return f" {text}" if text else ""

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
    def estimate(self):
        """Use the same fallback token estimate as the Plain profile source."""
        return int(sum(map(len, (self.rules, *(one["content"] for one in self.shown)))) / 3.15)


def read(id, data):
    """A profile from its file. What it lacks of the tools and notes is taken from the one that comes with the program."""
    return _read(id, data, PLAIN.tools, PLAIN.notes)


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
    legacy_tools = {"tools", "using-tools", "what-the-user-sees", "examples-of-calls"}
    speech_rules = rules([one for one in prompt if one["id"] not in legacy_tools], {})
    return Profile(id, hashlib.sha256(data).hexdigest(), rules(prompt, tools), tools, shown, notes, speech_rules=speech_rules)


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


PLAIN = _read("plain", (HERE / "profiles/plain.json").read_bytes(), {}, {})
