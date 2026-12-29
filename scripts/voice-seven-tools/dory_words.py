"""How the user's words are understood, and the sentences that need no Dory."""
import json, re

import declined
import needle_words as W
import whom
from build_side import MORE, MOST_ROWS, identity
from which import in_speech, question

def only_stop(words): return bool(STOP.fullmatch(words))


def counted(number, one):
    return f"{number} {one}{'' if number == 1 else 's'}"


def described(tree):
    """What follows the rules: every device, environment and project with how many there are."""
    environments = [(environment, device["name"]) for device in tree for environment in device.get("environments", [])]
    projects = [(project["name"] if isinstance(project, dict) else project, environment["name"], device)
                for environment, device in environments for project in environment.get("projects", [])]
    lines = [f"The user has {counted(len(tree), 'device')}: {', '.join(device['name'] for device in tree)}."]
    for device in tree:
        inside = [environment["name"] for environment, on in environments if on == device["name"]]
        held = [f"{name} (in {environment})" for name, environment, on in projects if on == device["name"]]
        lines.append(f"{device['name']} has {counted(len(inside), 'environment')}: {', '.join(inside)}. "
                     f"It has {counted(len(held), 'project')}: {', '.join(held)}.")
    lines.append(f"That is {counted(len(environments), 'environment')} and {counted(len(projects), 'project')} in all.")
    return "\n".join(lines)


def tree(instructions):
    """The devices with their environments and projects, from what the bridge tells the model; None if they aren't in it."""
    start = instructions.find('{"devices":')
    if start < 0: return None
    try: return json.JSONDecoder().raw_decode(instructions[start:])[0]["devices"]
    except ValueError: return None


# "Task two twelve" is heard as "task 2 12" or as "task to 212".
APART = re.compile(r"\b(tasks?|numbers?|reviews?|requests?|approve|reject|open) (\d) (\d\d)\b", re.I)
STRAY = re.compile(r"\b(task|number|review) (?:to|two|too|2) (\d{3,})\b", re.I)

# "Two one two" is heard as "two onetwo", and "open task" as "okentask".
NUMBER_WORD = "|".join(sorted([*W.UNITS, *W.TENS, "hundred", "thousand"], key=len, reverse=True))
RUN_TOGETHER = re.compile(rf"\b(?:{NUMBER_WORD}){{2,}}\b", re.I)
NO_TIME = re.compile(rf"\b((?:task|test|issue|number)s? (?:(?:{NUMBER_WORD}) ?)+(?:and )?(?:{NUMBER_WORD}))[ap]m\b", re.I)    # "Task two twelvepm".
OPEN_TASK = re.compile(r"^oken ?tas[ks]?\b", re.I)
AN_AGENT = r"(?:the|one of the|my|this|that) (?:\w+ )?agents?\b"
# "Ask the" sounds like both. But not "As the agent finishes, tell it to stop".
ASKED = re.compile(rf"^\s*(?:asked(?= {AN_AGENT}.* to \w)|as(?= {AN_AGENT} (?:(?:who's |that's )?(?:working )?on .* )?to \w))", re.I)


def heard(words, names=()):
    """What the user said, the way it would have been typed. Nothing is guessed."""
    words = OPEN_TASK.sub("open task", RUN_TOGETHER.sub(lambda m: " ".join(re.findall(NUMBER_WORD, m[0], re.I)), NO_TIME.sub(r"\1", words)))
    words = ASKED.sub("ask", words)
    words = W.MISHEARD.sub(lambda m: f"{m[0][0]}ask{m[2] or ''}", W.FILLER.sub("", words)).strip()
    return STRAY.sub(r"\1 \2", APART.sub(r"\1 \2\3", W.tidy(words, names)))


MARKS = re.compile(r"[*_`#]+|^\s*(?:[-•]|\d+\.)\s+", re.M)


def aloud(sentence):
    """A sentence as it is read out; nothing if there is no word in it."""
    sentence = " ".join(MARKS.sub("", sentence).split())
    return sentence if re.search(r"\w", sentence) else ""


# Said while listening; it doesn't ask for the word.
LISTENS = r"mm+|hm+|mhm|uh|um|huh|ah|oh|yeah|yep|yes|okay|ok|right|sure|cool|nice|great|good|got it|i see|alright|all right|wow|thanks|thank you"
ASIDE = re.compile(rf"(({LISTENS})[\s,.!?-]*)+", re.I)
HUMS = re.compile(r"((mm+|hm+|mhm|uh|um|huh|ah|oh)[\s,.!?-]*)+", re.I)
# Asks for nothing that takes a while, unless it answers a question.
SMALL_TALK = re.compile(rf"(?:(?:{LISTENS}|hi|hello|hey|bye|goodbye|see you(?: later| soon)?|good (?:morning|afternoon|evening|night)|how are you(?: doing| today)*|how['’]?s it going|"
                        r"(?:so|very) much|a lot|for (?:that|your help|the help)|that['’]?s (?:all|it|great|good|perfect|fine)|perfect|no|for now|you too)\b[\s,.!?-]*)+", re.I)
# Asks for silence and nothing else.
STOP = re.compile(r"(?=.*\b(?:wait|stop|on|enough|quiet|shush|pause)\b)(?:(?:okay|ok|oh|no|please|just|hey|thanks|thank you|wait|stop(?: talking| it| that| there)?|(?:hold|hang) on|(?:a|one|just a) (?:second|sec|moment|minute)|"
                  r"that['’]s enough|enough|be quiet|quiet|shush|pause)[\s,.!?-]*)+", re.I)
# The user asks for something to be sent or changed. "What did Ann say in her last message?" and "tell me" ask for nothing of the kind.
CHANGES = re.compile(r"\b(tell|ask|send|message|let|file|create|add|make|approve|reject|answer|say)\b", re.I)
BEGINS_CLEARLY = re.compile(r"\W*(?:(?:okay|ok|and|so|now|then|please|um|uh|hey|well)\b\W*)*(?:no|what(?:'s|’s)?|which|who|how|where|when|why|is|are|do|does|did|can|could|will|has|have|show|read|list|find|search|look|check|go|stop|cancel|never mind|help|give|start|run|the (?:first|second|third|last) one)\b", re.I)
NO_CHANGE = re.compile(r"\b(?:did|does)\b[^.?!,;]*?" + CHANGES.pattern + r"|\b(?:tell|let|ask|send) (?:me|us)\b|\bfor me to \w+"
                       r"|\b(?:the|an?|any|no|this|that|these|which|what|my|your|his|her|its|their|our|last|latest|recent|newest|new|first|next|\w+['’]s) "
                       r"(?:message|answer|file)\b", re.I)
# Dory says that something has been sent or changed.
CLAIMS = re.compile(r"\b(sent|told|messaged|filed|created|approved|rejected|answered|submitted|let (him|her|them|\w+) know|done)\b", re.I)
# Dory gives up, or asks for what only a machine would know.
GAVE_UP = re.compile(r"\bI(?: am|['’]m)? (?:currently |really )?(?:can['’]t|cannot|can not|unable|not able|don['’]t (?:have|see|know)|do not (?:have|see|know)|have no|need (?:more|to know))\b", re.I)
OFFERS = re.compile(r"\b(?:do|did) you mean\b.*\?", re.I)
WANTS_ID = re.compile(r"\b(?:IDs?|identifiers?)\b")
DENIES = re.compile(r"\b(not|never|nothing|no|unable|if|whether|before|once|when|waiting)\b|n['’]t\b", re.I)


# There may be more to do than one call.
AND_MORE = re.compile(r"\w\W+(and|then|also|both|after that|as well)\b", re.I)  # Not where it begins, as in "And let Mira know".
# A task by its number, and nothing else to find it by.
NUMBER = re.compile(r"(?:\b(?:task|number|review)\s+|#)(\d+)\b", re.I)
OPEN_NUMBER = re.compile(r"(?:(?:please|can you|could you|now|okay|ok|and) )*(?:open|show me|go to|bring up|pull up)(?: up)? (?:the )?(?:(task|review)(?: for| of)?(?: task)?(?: number)?|number) #?(\d+)(?: please)?\W*", re.I)
# The same by a name. What "it" or "the other one" is, Dory has to say.
PAGE = r"(?:project|workspace|task|review|request|chat|agent)"
OPENS = re.compile(r"(?:(?:please|can you|could you|now|okay|ok|and|then) )*(?:open|go to|bring up|pull up)(?: up)? ", re.I)
OPEN_NAMED = re.compile(OPENS.pattern + rf"(?:the |my )?(?:(?P<before>{PAGE})(?: (?:for|of|with|called|named))? (?:the )?)?(?P<name>.+?)(?: (?P<after>{PAGE}))?(?: for me)?(?: please)?\W*", re.I)
NO_NAME = re.compile(r"\b(?:it|its|that|this|these|those|them|ones?|first|second|third|last|next|latest|newest|oldest|other|same|any|some|all|each|every|"
                     r"his|her|their|and|or|then|also|both|projects|workspaces|tasks|reviews|requests|chats|agents)\b|['’]s(?: |$)|[,.?!;] ", re.I)
PLACES = {"first": 0, "second": 1, "third": 2, "fourth": 3, "fifth": 4, "last": -1}
OPEN_PLACE = re.compile(OPENS.pattern + rf"the ({'|'.join(PLACES)})(?: (?:one|{PAGE}))?(?: please)?\W*", re.I)
AGAIN = re.compile(r"\b(?:again|once more|repeat|another|twice|resend)\b", re.I)
# They want what they have declined, and don't only ask about it.
AFTER_ALL = re.compile(r"(?!.*\b(?:did|does|has|have|was|is|if)\b).*\b(?:after all|anyway|go ahead|do (?:it|that))\b", re.I | re.S)
ELSEWHERE = re.compile(r"(?:(?:no|oh|sorry|wait|actually|i meant|i mean|i said|the one) )*(?:on |in )?(.*?)(?: (?:instead|please|too|as well))*")
ASKS = re.compile(r"\?\W*$|\b(?:did|have|has|was|were|is|are|does|do you|what|who|when|where|which|how|why|whether|if)\b", re.I)
# Dory says that it has sent or changed something itself.
OWN_CLAIM = re.compile(r"\bI(?:['’]ve| have)?(?: just| now| already)? (?:sent|told|messaged|asked|filed|created|approved|rejected|answered|submitted|let)\b", re.I)


def elsewhere(words):
    """ "Goblin" in "No, I meant the one on Goblin": what is left without the words around it."""
    return ELSEWHERE.fullmatch(" ".join(folded(words)))[1]


def is_correction(words):
    """Something short that isn't a question, such as "No, on the beast"."""
    return len(folded(words)) <= 8 and not ASKS.search(words) and not ASIDE.fullmatch(words)


def number_in(words):
    """The number of the only task that the words are about."""
    numbers = set(NUMBER.findall(words))
    return numbers.pop() if len(numbers) == 1 else None


# An agent that is called by its project keeps the words that say so.
OPEN_AGENT = re.compile(OPENS.pattern + r"(?:(?:the |my )?(?:chat|conversation) (?:with|for|of) )?(?:the )?(?P<name>(?:project )?agent (?:for|on|in|of|at) .+?"
                        r"|.+?(?:['’]s (?:project )?| project )agent(?: (?:on|in|at) .+?)?)(?: please)?\W*", re.I)


def to_open(words):
    """What `open` needs, if the words ask for one page by its number or name and for nothing else."""
    if numbered := OPEN_NUMBER.fullmatch(words): return {"name": f"#{numbered[2]}", "kind": (numbered[1] or "task").lower()}
    if (agent := OPEN_AGENT.fullmatch(words)) and not re.search(r"\b(?:this|that|and|then)\b|[,.?!;] ", agent["name"]): return {"name": agent["name"], "kind": "chat"}
    named = OPEN_NAMED.fullmatch(words)
    if not named or NO_NAME.search(named["name"]) or re.fullmatch(PAGE, named["name"], re.I): return None
    kind = (named["before"] or named["after"] or "").lower().replace("agent", "chat")
    return {"name": named["name"], **({"kind": kind} if kind else {})}


def also_to_open(words):
    """The same for the end of "Tell Mira to stop and open the chart"."""
    found = re.search(r"\band (?:then )?((?:open|go to|bring up|pull up) .*)", words, re.I)
    return found and to_open(found[1])


def by_place(words, rows):
    """Which row of the last list "Open the second one" asks for."""
    asked = OPEN_PLACE.fullmatch(words)
    at = asked and PLACES[asked[1].lower()]
    return rows[at] if asked and -len(rows) <= at < len(rows) else None


def opened(given, result):
    name = result.get("name") or given["name"]
    if identity(name): return "It's open."
    name = f"task {name[1:]}" if name.startswith("#") else in_speech(name)
    return f"{name[0].upper()}{name[1:]} is open."


PROJECT_AGENT = re.compile(r"(?:the )?project agent\b", re.I)


def sent(given, result):
    to = result.get("sent_to") or {}
    agent = to.get("agent") or given["agent"]
    if identity(agent): return "I've sent that."
    spoken = in_speech(agent)
    # Projects on two devices may well have the same name, and nobody may have said which one this is.
    place = f" on {to['device']}" if spoken != agent and to.get("device") else ""
    return f"I've sent that to {spoken}{place}{f', on task {given['for_task']}' if given.get('for_task') else ''}."


def judged(given, result): return f"I've submitted your {'approval' if given['verdict'] == 'approve' else 'rejection'}."


# What Build reported is said without asking Dory again.
CONFIRMED = {
    ("open", "opened"): opened,
    ("send_message", "queued"): sent, ("send_message", "delivered"): sent,
    ("create_task", "filed"): lambda given, result: f"I've filed that as task {result['number']}." if result.get("number") else "I've filed that.",
    ("answer_request", "answered"): lambda given, result: "I've passed on your answer.",
    ("submit_verdict", "verdict_queued"): judged, ("submit_verdict", "verdict_sent"): judged,
}


# Who or what is asked for again when Build has nothing by the name.
UNKNOWN = {"send_message": ("agent", "an agent"), "open": ("name", "anything")}
STUCK = "Sorry, I couldn't work out how to do that. Could you say it another way?"
NO_MORE = "Sorry, that didn't work. Please say it again."
MISSED = "Sorry, this computer is busy and I couldn't keep up, so I missed that. Please say it again."
HEARD_WRONG = "The name was misheard. This is about {name}. Say that name in your answer."
HEARD_IN_PART = "I missed part of that, so I haven't done it. Please say it again."
# It takes about 4 seconds to say. Where it is never quiet nothing is listened to for as long as that (`asks_again.CUT`), so whoever repeats it at once is heard.
MISSED_THE_BEGINNING = "I may have missed the beginning of that, so I haven't done it. Please say all of it again."
NOT_HEARD = "I missed some of what you were saying, so I haven't done that."


# What Build's app tells a model that calls things by their IDs. Dory never sees one.
HINTS = {
    "no_exact_match": "Nothing has exactly that name. Tell the user so. If a choice sounds like it, ask whether they mean that one, and say its name.",
    "ambiguous": "More than one matches. Ask the user which one they mean, naming each by its project or device. Then call again with the name and that place.",
    "declined": "The user declined this on the screen, so it wasn't done. If they haven't been told so, say it in one short sentence. Don't ask about it, and don't do it again unless they ask.",
    "stale": "It is not there any more. Look it up again by its name.",
    "wrong_kind": "That is something else. Look it up by its name.",
    "open_chat_changed": "The open chat changed after the user began speaking, so nothing was done. Ask which agent they mean, naming each choice.",
    "open_project_changed": "The open project changed after the user began speaking, so nothing was done. Ask which project they mean, naming each choice.",
    "request_not_heard": "Nothing was answered, because the user hadn't heard that question yet. Tell them what it asks, with its options, then wait for their answer.",
    "request_changed": "Nothing was answered, because that question reached you only while the user was speaking. Tell them what it asks, with its options, then wait for their answer.",
    "request_cut_short": "Nothing was done, because that request may not be all there. Read the task again, tell the user what it asks, then wait for their answer.",
}


def without_ids(found):
    if isinstance(found, list): return [without_ids(one) for one in found]
    if not isinstance(found, dict): return found
    return {key: without_ids(value) for key, value in found.items() if not (isinstance(value, str) and identity(value))}


ALL_WANTED = "The user asked for all of them"


def how_many(result, whole=False):
    """The note of a list that goes on, with every number in it that the user may hear: Dory miscounts."""
    total, following, shown = result["total"], result["next_offset"], len(result["rows"])
    left = total - following
    which = f"the first {shown}" if following == shown else f"{following - shown + 1} to {following}"
    say = f"{ALL_WANTED}, so name every one of these, then say that {left} are left." if whole else f"Say that there are {total} and name the first few."
    return f"There are {total} in total. These are {which}, which leaves {left} more. {say} To go on, ask again with offset {following}. {MORE.sub('', result.get('note', ''))}"


def all_of(result):
    """The note of a list that the user wants all of."""
    if result.get("next_offset"): return how_many(result, whole=True)
    total, shown = result["total"], len(result["rows"])
    which = f"These are the last {shown} of {total}. {ALL_WANTED}, so name every one of these." if shown < total else \
        f"These are all {total}. {ALL_WANTED}, so say that there are {total} and name every one, not only the first few."
    return f"{which} {MORE.sub('', result.get('note', ''))}"


def for_dory(result):
    """What a tool found, without IDs and without advice to use them."""
    result = without_ids(result)
    whole = result.pop("whole", False)
    if whole and len(result["rows"]) > MOST_ROWS and "total" in result: result["note"] = all_of(result).strip()
    elif result.get("rows") and {"next_offset", "total"} <= result.keys(): result["note"] = how_many(result).strip()
    if hint := HINTS.get(result.get("error")): result["hint"] = hint
    for key in result.keys() & {"hint", "note"}: result[key] = re.sub(r"\b(its|the|an) ID\b", "its name", str(result[key]))
    return result


TOO_LATE = {"send_message": "It was already sent."}  # What was done can't be taken back.


def confirmation(tool, given, result):
    """A sentence for what Build says it has done; None if Dory should put it in words."""
    if result.get("error") == "declined": return declined.sentence(tool)
    if result.get("error") == "not_heard": return NOT_HEARD
    if result.get("error") == "request_limit": return NO_MORE
    if result.get("error") == "ambiguous": return question(result.get("choices") or [])
    if result.get("error") == "no_exact_match" and tool in UNKNOWN: return whom.not_found(given[UNKNOWN[tool][0]], result.get("choices") or [], UNKNOWN[tool][1])
    done = "error" not in result and result.get("note") is None and CONFIRMED.get((tool, result.get("status")))
    return done(given, result) if done else None


def wants_change(words): return bool(CHANGES.search(NO_CHANGE.sub(" ", words)))


def is_clear(words):
    """Do they ask for something, or answer with a plain yes or no? What a TV says seldom does."""
    return wants_change(words) or bool(OPENS.match(words) or BEGINS_CLEARLY.match(words) or ASIDE.fullmatch(words)) or words.rstrip().endswith("?")


PROMISES = re.compile(r"(?<!and )(?<!then )\b(?:let me|I['’]ll|I will|I(?:['’]m| am) going to) (?:also |now |just |first |then |quickly |go )*(?:ask|tell|send|message|pass|let)\b(?! you\b| me\b| again\b)", re.I)
DOING = re.compile(r"^(?:(?:okay|ok|so|now)[, ]+)*(?:asking|telling|letting|messaging) (?!(?:me|you|us)\b)", re.I)     # "Asking Mira to stop."
WAITS = re.compile(r"\b(?:if|when|once|unless|until|as soon as) (?:you|that|it|they|we|there)\b|\?$", re.I)


def promises(sentence):
    """Does it say that somebody is about to be told something?"""
    return bool(PROMISES.search(sentence) or DOING.search(sentence)) and not WAITS.search(sentence)


def claims(sentence): return bool(CLAIMS.search(sentence)) and not DENIES.search(sentence) and not sentence.endswith("?")


def folded(words): return re.findall(r"[\w']+", words.lower())
