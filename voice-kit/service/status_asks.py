"""How people ask for another status: "Close …", "I want … closed", "… can go back to the backlog". Which tasks they mean is for `status_words`."""
import re

from tells import LEAD, in_line

CLOSED, DONE, REVIEW, PROGRESS, BACKLOG, READY = "Closed", "Done", "In review", "In progress", "Backlog", "Ready"
STATUSES = {CLOSED: r"closed|cancell?ed", DONE: r"done|finished|completed?(?! (?:set|list|lot))", REVIEW: r"(?:in |an |under )?review|being reviewed",
            PROGRESS: r"(?:in[ -])?progress|being worked on|under ?way", BACKLOG: r"backlog", READY: r"ready(?! for| to)"}
STATUS = rf"(?:the )?(?:{'|'.join(STATUSES.values())})(?: column| status| list)?"
ENDED = rf"{STATUSES[DONE]}|{STATUSES[CLOSED]}"

# What is said around a request without changing what is asked for.
SOUNDS = r"um+|uh+|uhm|er|erm|hm+|ugh|ah+|phew|hey|hi|oh|yeah|yep|yes|no|nah|okay|ok|alright|all right|right|cool|great|perfect|good news|great news|you know what|well|so|now|then|and|also"
POLITE = (r"(?:can|could|would|will) you|(?:can|could) (?:we|i)|let's|let us|let me|(?:you|we|i) (?:can|could|may)|(?:i|we) (?:want|need|would like) (?:you )?to|(?:i|we)'d (?:like|love) (?:you )?to"
          r"|(?:go ahead|go on|do me a favou?r|try) and|feel free to|(?:(?:it's|it is) )?time to|i (?:think|guess)|(?:i'd|i would) appreciate it if you (?:could|would)|if you (?:don't mind|could|would|can|want|like)"
          r"|(?:would|is) it (?:be )?possible to|(?:make|be) sure to|(?:i'm|we're) ready to|please|just|kindly|do|simply")
OPENS = rf"{LEAD}(?:(?:{SOUNDS}|{POLITE}) )*"
OPENING = re.compile(rf"^{OPENS}", re.I)

CLOSES = r"(?:close|cancel|shut)(?: (?:out|off|up|down))?"
TICKS = r"(?:complete|tick off|check off)"
SETS = r"(?:mark|set|flag|change|switch|turn|update|flip|make|call)"
MOVES = r"(?:move|put|send|bring|take|shift|push|return|pull|park)"
VERB = rf"(?:{CLOSES}|{TICKS}|{SETS}|{MOVES})"
WAS_SET = r"(?:marked|set|flagged|changed|switched|turned|updated|flipped|moved|put|sent|brought|shifted|pushed|returned|pulled)(?: (?:back|over|down|off))*"
BEGINS = re.compile(rf"{OPENS}(?:(?P<close>{CLOSES})|(?P<tick>{TICKS})|(?P<set>{SETS})|(?P<move>{MOVES}))\b(?P<rest> .+)", re.I)
TO_LAST = re.compile(rf"(?P<one>.*)\b(?:back |over )*(?:to|into|as|to be|as being) (?P<to>{STATUS})(?![\w'-])(?P<two>.*)", re.I)
IN_LAST = re.compile(rf"(?P<one>.+?)(?: back)? (?:in|on|into) (?P<to>{STATUS})(?P<two>(?: please| now)?)(?: for now)?", re.I)
NOT_IS = r"(?<!\bare)(?<!\bis)(?<!'s)(?<!'re)(?<!\bnot)(?<!n't)(?<!\bwas)(?<!\bwere)(?<!\bhas)(?<!\bhave)(?<!\bhad)(?<!\bgot)(?<!\balready)"
AT_END = re.compile(rf"(?P<one>.+){NOT_IS} (?P<to>{ENDED}|{STATUSES[READY]})(?P<two>(?: now| please| for me)*)", re.I)
AT_FRONT = re.compile(rf"(?P<one>)(?:as )?(?P<to>{ENDED})(?P<two> (?:all|every|each|the|my|task|this|that|everything|whatever)\b.*)", re.I)
TAKES = re.compile(rf"{OPENS}(?:take|grab|get) (?P<what>.+?) and (?P<asks>{VERB}) (?:all of )?(?:them|it|those|that|these|this)(?P<to>\b.*)", re.I)

# "I want … closed", "Let's have … moved to review".
GETS = re.compile(rf"{OPENS}(?:(?:i|we) (?:want|need|would like)|(?:i|we)'d (?:like|love)|get|have) (?P<rest>.+)", re.I)
AS_WANTED = re.compile(rf"(?P<one>.+?) (?:to be )?(?:(?:all|now) )*{WAS_SET} (?:(?:to|into|in|as|on) )?(?P<to>{STATUS})(?![\w'-])(?P<two>.*)", re.I)
IS_WANTED = re.compile(rf"(?P<one>.+?) to be (?:(?:all|now) )*(?P<to>{STATUS})(?![\w'-])(?P<two>.*)|(?P<that>that|it|this|them|those|these|this one)(?: all)? (?:back )?(?:in|on) (?P<at>{STATUS})", re.I)
GONE = re.compile(rf"(?P<one>.+?){NOT_IS}(?: to be)?(?: (?:all|now))* (?P<to>{ENDED})(?: (?:out|off|up|down))?(?P<two>(?: (?:for me|now|please|here|in here|(?:in|on) (?:this project|here)))*)", re.I)

# "… can be closed", "… goes to done".
MAY = r"(?:can|could|should|may|must|(?:needs?|ought|has|have|is|are) to|(?:is|are) (?:ready|good) to)(?: (?:all|now|both|just|also|please|probably))*"
PASSIVE = re.compile(rf"(?P<rest>.+?) (?:{MAY} (?:be|get)|gets?)(?: (?:all|now|just))* (?:(?P<how>{CLOSES}d|cancell?ed|shut|completed)|{WAS_SET} (?:(?:to|into|in|as|on) )?(?P<to>{STATUS}))(?: as well| too| now| please| out| for me)*", re.I)
GOES = re.compile(rf"(?P<rest>.+?) (?:(?:{MAY} (?:go|move|sit|be)|goes|go)(?: (?:all|straight|back|over|now))* (?:to|into|in|on)|{MAY} (?:say|read)) (?P<to>{STATUS})(?: as well| too| now| please)*", re.I)
BE_IN = re.compile(rf"(?P<rest>.+?) {MAY} be (?P<to>{STATUSES[REVIEW]}|{STATUSES[PROGRESS]})(?: now)?", re.I)
BARE_TO = re.compile(rf"{OPENS}(?P<rest>(?:(?!\b(?:i|we|you|they|he|she|it|got|get|had|has|have|went|goes|go|was|were|is|are|been|from|came|moved|how|what|who|when|if|not|don't)\b).)*)\b(?:back )?to (?P<to>{STATUS})(?: please| now)*", re.I)
IN_PLACE_FIRST = re.compile(rf"{OPENS}(?P<place>(?:over )?(?:in|on|for) .+?) (?P<asks>{OPENS}{VERB}\b.+)", re.I)
COULD_BE = re.compile(rf"{LEAD}could (?P<which>.+?) (?P<be>(?:all )?be (?:{CLOSES}d|cancell?ed|completed|{WAS_SET})\b.*)", re.I)
SEE_TO_IT = re.compile(rf"{OPENS}(?:make sure|see to it|ensure)(?: that)? (?P<which>.+?) (?:is|are|gets?) (?P<be>(?:all )?(?:{CLOSES}d|cancell?ed|completed|{WAS_SET})\b.*)", re.I)
MIND = re.compile(r"\b(?:would|do) you mind (?P<verb>clos|mark|mov|sett|putt|switch|chang|send|cancel|shift|bring)ing\b", re.I)
# "This one's done. Go ahead and mark it."
AS_SUCH = re.compile(rf"(?P<asks>{OPENS})(?:{SETS}|{MOVES}) (?P<what>it|them|that|those|this|these|this one)(?: all)?(?: (?:that way|as such|accordingly|like that|there|for me|now|please))*", re.I)
NOW_IS = re.compile(rf"(?:\b(?:is|are)|'s|'re)(?: (?:all|now|already))* (?P<to>{ENDED}|ready for review)(?: now| already)?$", re.I)
# "Complete Mira's tasks" asks for the work; "complete task 62" and "complete this one" can be ticked off.
IS_WORK = re.compile(r"complete (?!(?:task |ticket |number |#)*\d|this\b).*", re.I)
WHOLE = {"clos": "close", "mov": "move", "sett": "set", "putt": "put", "chang": "change"}
TIME_WE = re.compile(r"\btime (?:that )?we (?P<verb>close|move|mark|cancel)e?d\b", re.I)


def status_of(words):
    """Build's name for a status."""
    bare = re.sub(r"^the | (?:column|status|list)$", "", " ".join(words.lower().split()))
    return next((name for name, ways in STATUSES.items() if re.fullmatch(ways, bare)), None)


def between(found):
    """The new status, and what is said around it."""
    if (parts := found.groupdict()).get("that"): return status_of(parts["at"]), parts["that"]
    return status_of(parts["to"]), f"{parts['one']} {parts['two']}".strip()


def first_way(ways, words): return next((between(found) for way in ways if (found := way.fullmatch(words))), None)


def destination(found):
    """What the tasks get, and the words that say which tasks; None if no status is named."""
    rest = found["rest"].strip()
    if found["close"]: return CLOSED, rest
    if found["tick"]: return None if IS_WORK.fullmatch(f"{found['tick']} {rest}") else (DONE, rest)
    in_it = found["move"] or found["set"].lower() == "make"   # "Mark the tasks in review" names no new status.
    return first_way((TO_LAST, *[AT_END] * bool(found["set"]), *[IN_LAST] * bool(in_it), *[AT_FRONT] * bool(found["set"])), rest)


def wished(line):
    """ "I want all of them closed." """
    found = GETS.fullmatch(line)
    if not found: return None
    if marked := first_way((AS_WANTED,), found["rest"]): return marked
    wish = first_way((IS_WANTED, GONE), found["rest"])
    return None if wish and wish[0] == DONE else wish   # "I need Mira's tasks done" asks for the work.


def passive(line):
    found = PASSIVE.fullmatch(line)
    if found and found["how"] == "completed" and not re.search(r"\bcan\b", line): return None   # "Need to be completed" asks for the work.
    if found and found["how"]: return DONE if found["how"].lower().startswith("complete") else CLOSED, OPENING.sub("", found["rest"])
    found = found or GOES.fullmatch(line) or BE_IN.fullmatch(line)
    return found and (status_of(found["to"]), OPENING.sub("", found["rest"]))


def bare(line):
    """ "All of Mira's tasks back to ready." """
    found = BARE_TO.fullmatch(line)
    return found and (status_of(found["to"]), found["rest"].strip())


def plainly(line):
    """The same request in the form that the patterns know."""
    line = MIND.sub(lambda found: WHOLE.get(found["verb"].lower(), found["verb"]), line)
    line = TIME_WE.sub(lambda found: f"time to {found['verb']}", line)
    if found := SEE_TO_IT.fullmatch(line): line = f"{found['which']} can be {found['be']}"
    if found := COULD_BE.fullmatch(line): line = f"{found['which']} can {found['be']}"
    found = TAKES.fullmatch(line)
    return f"{found['asks']} {found['what']}{found['to']}" if found else line


def as_asked(line):
    """The new status and which tasks, from one sentence or part of it; None if it asks for no status."""
    line = plainly(line)
    if found := BEGINS.fullmatch(line): return destination(found) or wished(line)
    if found := wished(line) or passive(line): return found
    if (first := IN_PLACE_FIRST.fullmatch(line)) and (found := as_asked(first["asks"])): return found[0], f"{found[1]} {first['place']}"
    return bare(line)


def parts_of(words):
    """The sentences and what commas set apart. "It is finished so close it" is two as well."""
    apart = re.sub(rf"(?<=\w) (?=so (?:{POLITE}|{VERB})\b)", ", ", words, flags=re.I)
    parts = [in_line(part) for part in re.split(r"[.?!;:,]+(?=\s|$)|…", apart) if in_line(part)]
    return [said_in_full(before, part) for before, part in zip(["", *parts], parts)]


def said_in_full(before, part):
    """ "Mark it", with the status from the sentence before."""
    such, now = AS_SUCH.fullmatch(part), NOW_IS.search(before)
    return f"{such['asks']}move {such['what']} to {status_of(now['to'].removeprefix('ready for '))}" if such and now else part
