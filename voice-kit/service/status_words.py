"""Loose rules about words for tasks and their status. They only help with lists and with what Dory may say.

What changes a task is in `status_grammar.py`, word for word. If a request may be about another status, code writes everything that voice says
(`may_change`), so in doubt it is about one.
"""
import re

from build_side import folded, letters
from tells import in_line

STATUS = r"(?:done|finished|completed?|closed|cancell?ed|review|(?:in[ -])?progress|backlog|ready)"
CHANGES = (rf"(?:(?:close|cancel)\b.* (?:tasks?|backlog|everything|all|it|them|those|#?\d+)\b|mark\b.* {STATUS}\b"
           rf"|(?:move|set|put|send|change|switch)\b.* (?:to|into|in|as) (?:(?:the|in|an|under) )*{STATUS}\b|be (?:closed|(?:marked|moved|set)\b.* {STATUS})\b)")
ASKS = re.compile(rf"\b{CHANGES}", re.I)
AND_THEN = re.compile(rf"\b(?:and|then) {CHANGES}", re.I)   # After what a new task is about.
# Not now, not by voice, or only a question.
NOT_THAT = re.compile(rf"(?:n't|\b(?:not|never|without|stop|no need to)) (?:[\w']+ ){{0,3}}?(?:{CHANGES}|(?:clos|cancel|mark|mov)ing\b)|\b(?:tell|ask|message|remind|let|have)\b(?!.*\band {CHANGES}).* {CHANGES}", re.I)
QUESTION = re.compile(r"(?:did|does|do|is|are|was|were|how|what|why|who|which|when|where|should|has|if|whether|have (?:i|you|we|they))\b", re.I)

# Any word for changing a status, whoever is to do it and whenever. "The review is done" is about something else.
OF_TASKS = r"(?:tasks?|backlog|everything|all|it|them|those|these|numbers?|#?\d+)"
OFF = r"(?:tick|check|cross)\w*\b(?:.* )?off"
A_CHANGE = re.compile(rf"\b(?:clos(?:e[sd]?|ing)|re-?open\w*|(?:mov|set|put|chang|switch|mark|updat|turn|flip|bump)\w*\b.* (?:{STATUS}|status)|{OFF}"
                      rf"|(?:cancel\w*|complet(?:e[sd]?|ing)|finish\w*|resolv\w+) (?:.* )?{OF_TASKS}|(?:tasks?|numbers?|#?\d+) (?:.* )?{STATUS}|{STATUS} (?:.* )?(?:tasks?|#?\d+))\b", re.I)
POLITE = r"\W*(?:(?:okay|ok|and|so|now|also|then|well|hey|hi|please|um|uh|but)\b\W*)*"
# A question about what is, not "Can you", "Should I" or "How about". "Do not" is none either.
IS_ASKED = re.compile(rf"{POLITE}(?:(?:did|does|is|are|was|were|has|have|had|do(?= (?:i|you|we|they|the|any)\b)|isn't|aren't|wasn't|weren't|hasn't|haven't|didn't|doesn't|why|who|whose|which|where)\b"
                      r"|(?:how|what)\b(?:'s)?(?! (?:about \w+ing|i|we|if)\b)|when (?:did|does|do|is|are|was|were|has|have|will)\b)", re.I)
LOOKS_UP = re.compile(rf"{POLITE}(?:(?:can|could|would|will) you (?:please )?|(?:i|we)(?:'d| would)? (?:want|need|like) (?:you )?to |(?:let|help) me |can (?:i|we) )?"
                      r"(?:show|list|read|find|search|look (?:up|for|at)|see(?! (?:that|to)\b)|know|hear|tell me|give me|check(?= (?:if|whether|what|which|on|how|for)\b)|open|go to|do you know|i wonder)\b", re.I)
ASKS_WHETHER_DONE = re.compile(rf"{POLITE}(?:(?:how|what|why|when|where) )?(?:did(?:n't)?|does(?:n't)?|do) (?!not\b)(?:[\w']+ ){{1,4}}?(?=clos|cancel|mark|move|set|put|change|switch|complete|finish|resolve|re-?open|tick|check|cross)", re.I)
A_COMMAND = re.compile(rf"(?:^|[,:]|\b(?:and|then|so|please|just|or|not|otherwise|else|also|now|you|i|we|to)\b){POLITE}(?:close|cancel|mark|move|set|put|change|switch|complete|finish|resolve|re-?open|update|{OFF})\b", re.I)
CONDITION = re.compile(r"(?<!know )(?<!check )(?<!see )(?<!me )(?<!wonder )\bif\b|\b(?:unless|once|until|as soon as|as long as|in case)\b", re.I)
MAY_YOU = re.compile(rf"{POLITE}(?:can|could|will|would|shall|should|may|might|how about|what about \w+ing|what if)\b", re.I)
SENTENCES = re.compile(r"(?<=[.?!;])\s+")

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


def only_asks(sentence):
    """Is it a question or a lookup, and nothing else? A condition or an "and close it" makes it more than that."""
    line = in_line(sentence)
    if CONDITION.search(line) or A_COMMAND.search(ASKS_WHETHER_DONE.sub("asks ", line)): return False
    return bool(IS_ASKED.match(line) or LOOKS_UP.match(line)) or sentence.rstrip().endswith("?") and not MAY_YOU.match(line)


def may_change(words):
    """Is there a word for changing a status in them, other than in a pure question such as "Which tasks are closed?"?"""
    return any(A_CHANGE.search(in_line(one)) and not only_asks(one) for one in SENTENCES.split(words))
