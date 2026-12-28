"""Names as they sound. Parakeet writes "really fix her" for an agent called Relay fixer, so what it wrote is compared with the names Build has.

A name is only put right where the user says who or what they mean, and never inside a message. When two names fit about equally well,
none is chosen: the user is asked which one they mean.
"""
import asyncio, json, math, re, time

from build_side import GAPS
from lost_verb import THAT, name_starts

SURE, LIKELY = .87, .7   # How well a name has to fit what was heard: to be taken for it, and to be asked about.
CLEARLY = .1             # The next best has to fit this much worse.
TELLING = 5              # Consonants in a name. Shorter names sound like too many other words.
WORDS = 7                # The longest that a name is looked for.
ANSWER, PAGES, OFTEN, SOON = 3.0, 12, 60, 5   # Build's lists of names: seconds to wait for a page, how many pages, and seconds until they are fetched again, or after a failure.
ENDED_PAGES, SEARCHES = 3, 6   # Of agents that have finished, for one name; and for how many names of one request.
REFUSED = {"denied", "declined", "unavailable"}

SOUNDS = [(re.compile(letters), sound) for letters, sound in (
    ("^kn|^gn", "n"), ("^wr", "r"), ("ph", "f"), ("tch|ch", "C"), ("sh|ti(?=o)", "S"), ("th", "0"), ("ck|q", "k"), ("x", "ks"), ("c(?=[eiy])", "s"), ("c", "k"),
    ("dg|g(?=[ei])|j", "J"), ("z", "s"), ("d", "t"), ("gh", ""), ("v", "f"), ("[aeiou]", ""))]

LEAD = r"\W*(?:(?:and|so|now|then|okay|ok|well|yes|no|hey|please|just|can you|could you|would you|will you|i want you to|go ahead and)\W+)*"
NOTE = r"(?:a |an? new |another )?(?:message|note)"
# What comes before the one a message is for, and what may follow the name. Everything after that is the user's message.
TO_WHOM = re.compile(rf"{LEAD}(?:tell|ask|message|text|let|(?:(?:pass|relay|forward)(?: it| this)?(?: along)?(?: on)?|say|mention|report|explain|write) ?(?:on)?to|(?:send|write|leave)(?: {NOTE} to)?) "
                     r"(?:(?:the|my) )?(?:(?:project )?agent (?:(?:for|on|in|of|at|from) (?:the )?)?)?", re.I)
THEN = re.compile(r"(?:'s)?(?: (?:project )?agent)?(?:\W*$|,? (?:to|that|if|whether|weather|about|know|what|when|why|how|where|who|which|not|saying|asking|and|on|in|a (?:message|note)|the|this|these|it|its|it's|i|i'm|we|he|she|they|there|my|our|your|you)\b)", re.I)
WEATHER = re.compile(r"^(,?) weather\b", re.I)
ASKS_OR_OPENS = re.compile(rf"{LEAD}(?:what|how|where|who|which|when|is|are|has|have|did|does|do|open|show|go to|take me|find|check|read|list|any|status)\b", re.I)
A_CHANGE = re.compile(r"\b(?:tell|ask|send|message|let|file|create|add|make|approve|reject|answer|say to)\b(?! me\b)", re.I)
BEFORE_A_NAME = re.compile(r"\b(?:what|how|who|where)(?:'s| is| are| has| did) |\b(?:is|are|has|did|does|open|on|in|of|for|from|by|at|to|with|about|me|the|agent|project|workspace) ", re.I)
WHICH_ONE = re.compile(r"\b(?:who|whom|which|called|do you mean)\b.*\?$", re.I)
WHAT_TO_SAY = re.compile(r"\bwhat\b.*\b(?:tell|ask|say|send|message|pass|let)\b.*\?$", re.I)
SAID_FIRST = re.compile(r"(?:(?:to|for|no|yes|yeah|it's|it is|i mean|i meant|i said)\W+)*", re.I)
ENDS = re.compile(r"\W*$")
OWNER = re.compile(r"([\w-]+?)(?:'s|s)(?= (?:project )?agent\b)", re.I)


def flat(name): return re.sub(r"[^a-z0-9]", "", name.lower())


def sound(name):
    """The consonants of a name, one sign for each sound: "Relay fixer" and "really fix her" are the same."""
    words = re.findall(r"[a-z]+", name.lower().replace("'", ""))
    for letters, sign in SOUNDS: words = [letters.sub(sign, word) for word in words]
    whole = "".join(words)
    return re.sub(r"(.)\1+", r"\1", whole[:1] + re.sub("[hwy]", "", whole[1:]))


HISSING = set("sSCJ")   # Parakeet writes "fisher" for "fixer".


def unlike(one, other):
    """How much it counts when one sound is heard for the other."""
    if one == other: return 0
    return .5 if {one, other} <= HISSING else 1


def apart(one, other):
    """How many letters have to be changed, added or taken out."""
    row = list(range(len(other) + 1))
    for i, letter in enumerate(one, 1):
        last, row[0] = row[0], i
        for j, theirs in enumerate(other, 1): last, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, last + unlike(letter, theirs))
    return row[-1]


def alike(one, other): return 1 - apart(one, other) / max(len(one), len(other), 1)


class Name:
    def __init__(self, row):
        self.row, self.name, self.flat, self.sound = row, row["name"], flat(row["name"]), sound(row["name"])

    def fits(self, words):
        """How well the words fit the name, from 0 to 1. Consonants count for more, because Parakeet mixes up vowels."""
        heard = sound(words)
        if len(self.sound) < TELLING or heard[:1] != self.sound[:1] or abs(len(heard) - len(self.sound)) > 2: return 0
        return .7 * alike(heard, self.sound) + .3 * alike(flat(words), self.flat)


class Names:
    """The names that Build has, to compare with what was heard."""

    def __init__(self, rows): self.all = [Name(row) for row in rows if flat(row.get("name") or "")]

    def best(self, words, least):
        """The one that fits the words best, if it does so well enough, and all others that fit about equally well."""
        found = sorted(((name.fits(words), name) for name in self.all), key=lambda one: one[0], reverse=True)
        return [(fit, name) for fit, name in found if found[0][0] >= least and found[0][0] - fit < CLEARLY]

    def known(self, words): return flat(words) in {name.flat for name in self.all}

    def in_place(self, words, starts, then=None):
        """The words with a name put right that begins at one of `starts`, and is followed by `then`. A name that is there already stays.
        If two names fit about equally well, the words stay as they are, and those names are the second result."""
        found = []
        for start in starts:
            for end in ends(words, start):
                if then and not then.match(words, end): continue
                if self.known(words[start:end]): return words, []
                if best := self.best(words[start:end], LIKELY): found.append((best[0][0], end - start, start, end, [name for _, name in best]))
        if not found: return words, []
        fit, _, start, end, best = max(found, key=lambda one: one[:4])
        if len({name.flat for name in best}) > 1: return words, [name.row for name in best]
        if fit < SURE: return words, []
        return words[:start] + best[0].name + (WEATHER.sub(r"\1 whether", words[end:]) if then else words[end:]), []


def ends(words, start):
    """Where a name that begins at `start` may end."""
    run = re.match(r"[\w'-]+(?: [\w'-]+)*", words[start:])
    places = [start + one.end() for one in re.finditer(r"[\w-]+(?:'(?!s\b)\w+)?", run[0])][:WORDS] if run else []
    return [end for end in places if words[end - 2:end] != "'s"]


def put_right(words, names, asked=""):
    """What the user said, with the name of the one they mean as Build has it, or the names that it may be. `asked`: voice's own question, if this may be the answer to it."""
    if WHAT_TO_SAY.search(asked): return words, []
    if to := TO_WHOM.match(words): return names.in_place(words, [to.end()], THEN)
    if WHICH_ONE.search(asked): return names.in_place(words, [SAID_FIRST.match(words).end()], ENDS)
    if start := name_starts(words): return names.in_place(words, [start], THAT)
    if not ASKS_OR_OPENS.match(words) or A_CHANGE.search(words): return words, []
    return names.in_place(words, [found.end() for found in BEFORE_A_NAME.finditer(words)])


def owner(words, projects, taken=()):
    """The words with "bills agent" as "Build's agent", if that is a project's name. `taken`: names that belong to something else."""
    to = TO_WHOM.match(words)
    if not to and (not ASKS_OR_OPENS.match(words) or A_CHANGE.search(words)): return words
    said = OWNER.match(words, to.end()) if to else re.search(rf"\b{OWNER.pattern}", words, re.I)
    if not said or {flat(said[1]), flat(said[0])} & {flat(name) for name in taken}: return words
    fits = [name for name in projects if owns(name, said[1])]
    return words[:said.start()] + fits[0] + "'s" + words[said.end():] if len(fits) == 1 else words


def owns(name, word):
    """Is this the project's name before its "'s"? The last sound of "Build's" is hardly heard."""
    heard = sound(word)
    whole = sound(name) in (heard, heard + "t") if len(heard) > 1 else flat(name) == flat(word)
    return whole and .7 + .3 * alike(flat(word), flat(name)) >= SURE


class Known:
    """The names of Build's agents and of the user's places. `call`: calls one of Build's tools; None means no answer."""

    def __init__(self, call, note):
        self.call, self.note, self.places, self.agents, self.fetch_at = call, note, [], [], 0.0
        self.seen, self.projects = {}, set()   # Every agent that Build has named, also those that have finished, and every project.
        self.whole = False                     # Build has just given all of the agents that it lists, and all of the projects.
        self.fetching, self.looked = asyncio.Lock(), {}   # `looked`: when an agent of that name was last looked for among those that have finished.

    @property
    def names(self): return [row["name"] for row in [*self.places, *self.agents]]

    def put_right(self, words, asked=""):
        """The words with a misheard name put right, and the agents that it may be if that isn't clear."""
        projects = {place["name"] for place in self.places if place.get("kind") == "project"}
        others = {row["name"] for row in [*self.places, *self.agents]} - projects
        better, alike = put_right(owner(words, projects, others), Names([*self.places, *self.agents]), asked)
        alike = [row for row in alike if row in self.agents]
        if better != words or alike: self.note("name_put_right", words=len(words.split()), now=len(better.split()), alike=len(alike))
        return better, alike

    def meant(self, name):
        """The agents that a name which Build doesn't know may stand for."""
        return [one.row for _, one in Names(self.agents).best(name, LIKELY)]

    async def fetch(self, again=False):
        """Now and then, or `again` if names were missing; never again in this conversation once Build has refused it."""
        async with self.fetching:
            begun = time.monotonic()
            if begun < self.fetch_at and (self.whole or not again or self.fetch_at == math.inf): return
            self.whole = False
            rows, all_agents = await self.pages("list_agents")
            if rows is None:
                self.fetch_at = math.inf
                return
            projects, all_projects = await self.pages("list_projects")
            self.whole = all_agents and all_projects
            self.fetch_at = begun + (OFTEN if self.whole else SOON)
            self.agents = rows if all_agents else list({row["id"]: row for row in [*self.agents, *rows]}.values())
            self.seen.update((row["id"], row) for row in rows)
            self.projects = {row["name"] for row in projects or ()} | (set() if all_projects else self.projects)
            self.note("agents_known", agents=len(self.agents), whole=self.whole, seconds=time.monotonic() - begun)

    async def finished(self, names):
        """Build's list leaves out agents that have finished, but they still have tasks. Looks for those that may be called one of these. False if
        there may be one that Build didn't say."""
        queries = []
        for name in sorted(names, key=lambda name: (len(name.split()), name)):
            if not any(set(one.lower().split()) <= set(name.lower().split()) for one in queries): queries.append(name)
        if len(queries) > SEARCHES: return False
        async with self.fetching:
            for query in queries:
                begun = time.monotonic()
                if begun < self.looked.get(query, -math.inf) + OFTEN: continue
                rows, whole = await self.pages("list_agents", ENDED_PAGES, query=query, status="ended")
                self.seen.update((row["id"], row) for row in rows or ())
                if not whole: return False
                self.looked[query] = begun
        return True

    async def pages(self, tool, most=PAGES, **only):
        """What Build lists, and whether that is all of it; None if it won't."""
        rows, offset, whole = [], 0, True
        for _ in range(most):
            answer = await self.call(tool, json.dumps({"offset": offset, **only}), ANSWER)
            if not answer or "error" in answer:   # The user talked over a reply, or Build is busy.
                return None if not rows and answer and answer["error"] in REFUSED else rows, False
            rows += [row for row in answer.get("rows") or [] if row.get("id") and row.get("name")]
            whole = whole and not GAPS.search(str(answer.get("note", "")))
            if not (offset := answer.get("next_offset")): return rows, whole and len(rows) >= (answer.get("total") or 0)
        return rows, False
