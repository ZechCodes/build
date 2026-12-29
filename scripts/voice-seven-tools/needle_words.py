"""What Needle is shown: the seven tools, and the words Parakeet heard, written the way Needle reads them best."""
import re

KINDS = ["device", "environment", "project", "workspace", "agent", "task", "request"]
STATUSES = ["working", "idle", "backlog", "in progress", "in review", "done"]


def tool(name, description, required=(), /, **details):
    return {"name": name, "description": description, "parameters": {"type": "object", "required": list(required), "properties": {
        k: {"type": "string", "description": v} if isinstance(v, str) else {"type": "string", "enum": v[0], "description": v[1]} for k, v in details.items()}}}


TOOLS = [
    tool("search", "Look up what there is: which devices, environments, projects, workspaces, agents, tasks or requests, how many, who is working, what needs review, or what is waiting for the user.",
         kind=(KINDS, "What the user asks about: device is a computer, agent is who works, task is work or a review, request is a question waiting for the user."),
         place="The device, environment or project named, copied word for word. Include only when stated.",
         status=(STATUSES, "working and idle are for agents. Include only when stated."),
         words="A title or name to find, copied word for word. Include only when stated."),
    tool("read", "Read about one thing the user names: its status, what it is doing, where it is, or which files its review changes. Not for lists.", ["name"],
         name="Its name, title or number, copied word for word, or 'this task'.",
         what=(["status", "messages", "files"], "files for what a review changes. Include only when stated.")),
    tool("open", "Go to one page. Use for open, show me, go to or take me to a named project, task, review, question or chat.", ["name"],
         name="Its name, title or number, copied word for word."),
    tool("send_message", "Send a message to an agent: tell, ask, message or send an agent something.", ["agent", "message"],
         agent="The full name of the agent or project it is for, copied word for word, or 'this agent'.",
         message="What to tell the agent, copied word for word."),
    tool("create_task", "File a new task in a project.", ["task"],
         project="The project's full name, copied word for word, or 'this project'.", task="What the task says, copied word for word."),
    tool("give_answer", "Give the user's answer to a question an agent asked. Use only when the user states the answer.", ["answer"],
         name="The question or task it is about, copied word for word.", answer="The answer, copied word for word."),
    tool("submit_verdict", "Approve or reject the review the user names.", ["task", "verdict"],
         task="The review's title or number, copied word for word.", verdict=(["approve", "reject"], "What the user said.")),
]

UNITS = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
TENS = {w: 10 * i for i, w in enumerate("twenty thirty forty fifty sixty seventy eighty ninety".split(), 2)}


def figures(text):
    """Number words as figures: "two hundred and twelve" becomes "212"."""
    words, out, i = text.split(), [], 0
    while i < len(words):
        total = part = 0
        j, last = i, None  # `last` says what may follow.
        while j < len(words):
            w = words[j]
            if w in UNITS and last in (None, "hundred", "and", "thousand") or w in UNITS and 0 < UNITS[w] < 10 and last == "tens": part += UNITS[w]; last = "unit"
            elif w in TENS and last in (None, "hundred", "and", "thousand"): part += TENS[w]; last = "tens"
            elif w == "hundred" and last == "unit" and part < 10: part *= 100; last = "hundred"
            elif w == "thousand" and last in ("unit", "tens", "hundred"): total += part * 1000; part = 0; last = "thousand"
            elif w == "and" and last in ("hundred", "thousand") and j + 1 < len(words) and (words[j + 1] in UNITS or words[j + 1] in TENS): last = "and"
            else: break
            j += 1
        if j > i and not (j == i + 1 and words[i] in ("one", "zero")): out.append(str(total + part)); i = j  # "the one in" stays as it is.
        else: out.append(words[i]); i += 1
    return " ".join(out)


ASKS = re.compile(r"^(what|which|who|where|when|why|how|is|are|does|do(?! not)|did|has|can|any|have (?:i|we|you|they|the|all|any\w*|those|these|there|my|our))\b", re.I)   # "Have Mira run the tests" is a request.


def tidy(text, names=()):
    """Figures, the capitals of known names that were heard exactly, a capital in front and an end mark. Nothing is guessed."""
    t = figures(text.strip())
    if not t: return t
    for n in sorted(names, key=len, reverse=True):
        p = r"\W+".join(map(re.escape, re.findall(r"[\w']+", n)))
        if p: t = re.sub(rf"\b{p}\b", lambda _: n, t, flags=re.I)
    t = t[0].upper() + t[1:]
    return t if t[-1] in ".?!" else t + ("?" if ASKS.match(t) and len(t.split()) < 15 else ".")


FILLER = re.compile(r"\b(um|uh|er|erm)\b,?\s*", re.I)


# Parakeet often hears "test 212" and "which tests are in review".
MISHEARD = re.compile(r"\btest(?:()(?= \d)|(s)(?= (?:are |is )?(?:in (?:review|progress|the backlog)|waiting|done)\b))", re.I)


def opening(text, words=14):
    """The first sentence without filler words. Build still passes on everything that was said."""
    t = MISHEARD.sub(lambda m: f"{m[0][0]}ask{m[2] or ''}", re.sub(r",\s*,", ",", FILLER.sub("", text)).strip())
    first = re.split(r"(?<=[.?!])\s+", t)[0]
    w = first.split()
    return first if len(w) <= words else " ".join(w[:words]).rstrip(",;:") + "."


# The user takes it back.
TAKEN_BACK = re.compile(r"(\bnever ?mind|\bforget (it|that|about (it|that))|\bscratch that|\bcancel (it|that)|\b(don't|do not) (send|do|file|open|create) (it|that)|\b(no|wait|actually)\W+(don't|do not)|\bno wait|\bactually no|\bhold on|^(okay |ok |please )?stop( it| that)?)( please| thanks| thank you)?\W*$", re.I)
# Said in passing; there is nothing to do.
IN_PASSING = re.compile(r"^((oh|ah|okay|ok|yes|yeah|yep|no|nope|sure|right|great|good|nice|cool|perfect|awesome|thanks?|thank you|so much|very much|a lot|that's|it's|is|all|fine|good (morning|evening|afternoon|night)|hi|hey|hello|there|bye|goodbye|please|got it|how are you( doing)?( today)?|by the way|take your time|no (rush|hurry)|you|mm+|hm+|uh huh|alright)\W*)+$", re.I)
# Needle sees an action in nearly everything. What it was unsure of is only followed when the words are about Build at all.
ABOUT_BUILD = re.compile(r"\b(devices?|computers?|environments?|projects?|workspaces?|agents?|tasks?|requests?|reviews?|questions?|chats?|messages?|files?|working|idle|waiting|status|open|show|go to|find|doing|going on|happening|running|#?\d+)\b", re.I)
TELLS = re.compile(r"(please |can you |could you )*(tell|ask|send|message|let) ", re.I)
OPENS = re.compile(r"(please |can you |could you )*(open|show me|go to|take me) ", re.I)
# A question or a wish, not a remark.
ASKED = re.compile(f"{ASKS.pattern}|{TELLS.pattern}|{OPENS.pattern}", re.I)
TELLS_THEM = re.compile(r"(please )?(tell|ask) (him|her|them|it)\b", re.I)
# EdgeIn said it would look something up.
DOING = "opening|sending|telling|asking|creating|filing|adding|getting|finding|fetching|searching|approving|rejecting|answering|pulling up|checking|looking (?:for|into|up|that up|it up)"
# Not "You're looking at the chart" or "Mira is working on it": those are answers.
PROMISED = re.compile(rf"(?:^|[.!?] )(?:{DOING})\b|^on it\b|\b(?:let me(?! know)|i'll|i will|i'm going to|(?:one|just a) (?:moment|minute|second|sec)|hang on|hold on|i(?:'m| am) (?:{DOING}|looking))\b", re.I)
# What Build's word for a change that was made means to the user.
DONE = {"queued": "The message was sent.", "delivered": "The message was sent.", "filed": "The task was filed.", "answered": "The answer was given."}
# All that EdgeIn said was that it heard the user.
ACKNOWLEDGES = re.compile(r"((sure( thing)?|okay|ok|all right|alright|of course|got it|certainly|absolutely|will do|on it|just|(one|a) (moment|second|sec)|hang on|hold on|please|(let me|i'll|i will) (check|look|see|do)( (that|it|this|on that|into that|that up|it up))?|for you|now)\W*)+$", re.I)
# EdgeIn said that it isn't sure something was done.
NOT_SURE = re.compile(r"\b(sure|certain|know|known|whether|may|might)\b", re.I)
# The same, without having been told just now: it can say it along with something else.
SAYS_UNSURE = re.compile(r"\b(not (\w+ )?(sure|certain)|unsure|uncertain|don't know|do not know|not known)\b(?! (which|what|who|how|where|when))[^.?!]*\b(sent|went|filed|given)\b", re.I)
# EdgeIn said that it can't.
DENIED = re.compile(r"\b(can't|cannot|can not|unable|not able|don't have|do not have|no access)\b", re.I)
# What was just talked about, or is on screen.
POINTING = re.compile(r"(it|its|this|that|these|those|them|they|he|she|this one|that one|(this|that|the current|the open) (task|agent|project|review|request|chat|workspace|page))")


QUESTION = re.compile(r"^(what|which|who|where|when|why|how|is|are|does|did|has|have)\b", re.I)
LISTS = re.compile(r"^(which|what|how many|list|any|are there any|do i have any)\b.*?\b(device|environment|project|workspace|agent|task|review|request|question)s\b", re.I)
WAITS = re.compile(r"^(what|who|which|is|does)\b.*\b(waiting (on|for) me|needs? me|need my)\b", re.I)


def place_in(text, names): return next((n for n in sorted(names, key=len, reverse=True) if re.search(rf"\b(on|in|for) {re.escape(n)}\b", text, re.I)), None)


def working(text, names=()):
    """ "Who is working on Goblin?" is about agents; Needle takes it to be about projects."""
    if not re.match(r"^(who('s| is| are)|is any(one|body)) working\b", text, re.I): return []
    place = place_in(text, names)
    return [{"name": "search", "arguments": {"kind": "agent", "status": "working", **({"place": place} if place else {})}}]


def listing(text, names=()):
    """A plain question for a list, which Needle is often unsure of."""
    m, waits = LISTS.match(text), WAITS.match(text)
    if not (m or waits): return []
    kind = "request" if waits else {"review": "task", "question": "request"}.get(m[2].lower(), m[2].lower())
    status = "in review" if m and m[2].lower() == "review" else next((s for s in STATUSES if re.search(rf"\b{s}\b", text, re.I)), None)
    place = place_in(text, names)
    return [{"name": "search", "arguments": {k: v for k, v in dict(kind=kind, status=status, place=place).items() if v}}]


def names_in(result, said):
    """Is anything that the result names in what was said?"""
    folded = lambda t: " ".join(re.findall(r"\w+", t.lower()))
    return any(f" {folded(name)} " in f" {folded(said)} " for name in re.findall(r'"(?:name|title)":"([^"]+)"', result))
