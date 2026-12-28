"""Loose rules about words for tasks and their status. They only help with lists and with what Dory may say.

What changes a task is in `status_grammar.py`, word for word.
"""
import re

from build_side import folded, letters
from tells import in_line

STATUS = r"(?:done|finished|completed?|closed|cancell?ed|review|(?:in[ -])?progress|backlog|ready)"
CHANGES = (rf"(?:(?:close|cancel)\b.* (?:tasks?|backlog|everything|all|it|them|those|#?\d+)\b|mark\b.* {STATUS}\b"
           rf"|(?:move|set|put|send|change|switch)\b.* (?:to|into|in|as) (?:(?:the|in|an|under) )*{STATUS}\b|be (?:closed|(?:marked|moved|set)\b.* {STATUS})\b)")
ASKS = re.compile(rf"\b{CHANGES}", re.I)
# Not now, not by voice, or only a question.
NOT_THAT = re.compile(rf"(?:n't|\b(?:not|never|without|stop|no need to)) (?:[\w']+ ){{0,3}}?(?:{CHANGES}|(?:clos|cancel|mark|mov)ing\b)|\b(?:tell|ask|message|remind|let|have)\b(?!.*\band {CHANGES}).* {CHANGES}", re.I)
QUESTION = re.compile(r"(?:did|does|do|is|are|was|were|how|what|why|who|which|when|where|should|has|if|whether|have (?:i|you|we|they))\b", re.I)

THAT = r"(?:(?:that|which|who)(?:'s)? )?"
NOT_FINISHED = rf"{THAT}(?:(?:are|is) )?(?:(?:are|is)n't|not)(?: yet)? (?:done|finished|completed?)(?: yet)?|{THAT}(?:(?:are|is) )?(?:still )?(?:unfinished|open|outstanding|remaining)(?! project)|left to do"
HAS_NOW = rf"{THAT}(?:(?:are|is|was|were) )?(?:(?:still|currently|now|already|sitting|waiting|put|marked|up|with the status) )*(?:(?:in|on|from|for|as) )?(?:the )?{STATUS}(?![\w'])"
MANY = re.compile(r"\b(?:tasks|tickets|issues|items|jobs|assignments|stuff|work|everything|anything|whatever|all|every|each|any|things?|the lot|whole|entire|queue|pile|workload|what|what's|across the board|ones(?= (?:that|which|in|with|without|nobody|no one|assigned)\b))(?:'s)?(?![\w'])", re.I)
TASKS = r"(?:tasks|tickets|issues|items|jobs|assignments|stuff|work|everything|anything|whatever)"
HOLDS = (rf"{{name}}(?:'s|') (?:[\w-]+ ){{{{0,3}}}}?{TASKS}|{{name}} (?:(?:still|now|currently|already|all) )*(?:has|have|got|owns|is (?:still )?(?:doing|working on)|working on|doing)"
         rf"|(?:assigned to|belong(?:s|ing)? to|{TASKS} (?:for|of|from|with)) (?:the )?{{name}}")
DENIED = re.compile(r"n't\b|\b(?:not|never|nobody|no|without|except|but|besides)\b", re.I)


class Named:
    """The words that are left while one part after another is taken out of them."""

    def __init__(self, words): self.words = f" {words} "

    def take(self, pattern):
        """The first place where this is said, taken out."""
        found = re.search(rf"(?<![\w'])(?:{pattern})(?![\w'])", self.words, re.I)
        if found: self.words = f"{self.words[:found.start()]} ; {self.words[found.end():]}"
        return found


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


def asks(words):
    """Do they seem to ask for another status of a task?"""
    line = in_line(words)
    return bool(ASKS.search(line)) and not NOT_THAT.search(line) and not QUESTION.match(line)
