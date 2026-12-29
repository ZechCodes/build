"""Names as they sound. Parakeet writes "really fix her" for an agent called Relay fixer, so what it wrote is compared with the names Build has.
Nothing is put right here: Dory is told which names are like it.
"""
import json, re, time

from wording import TENS, UNITS, figures

A_LITTLE = .5           # From here on a name is worth telling Dory of, if Build doesn't know the one that it wrote.
LIKELY = .7              # From here on it may be the one that was meant.
CLEARLY = .1             # The next best has to fit this much worse.
TELLING = 5              # Consonants in a name. Shorter names sound like too many other words.
ANSWER, PAGES, OFTEN, SOON = 3.0, 8, 60, 5   # Build's list of agents: seconds to wait for a page of it, how many pages, and seconds until it is fetched again, or after a failure.

SOUNDS = [(re.compile(letters), sound) for letters, sound in (
    ("^kn|^gn", "n"), ("^wr", "r"), ("ph", "f"), ("tch|ch", "C"), ("sh|ti(?=o)", "S"), ("th", "0"), ("ck|q", "k"), ("x", "ks"), ("c(?=[eiy])", "s"), ("c", "k"),
    ("dg|g(?=[ei])|j", "J"), ("z", "s"), ("d", "t"), ("gh", ""), ("v", "f"), ("[aeiou]", ""))]


A_NUMBER = re.compile(r"(?:the )?(?:task |number |review )?(?P<number>.+)", re.I)
IN_A_NUMBER = {*UNITS, *TENS, "hundred", "thousand", "and"}


def task_number(said):
    """212 for "two hundred and twelve", "two twelve", "task two one two" and "212". None if that isn't all they say."""
    words = ["zero" if word in ("oh", "o") else word for word in A_NUMBER.sub(r"\g<number>", said.lower().strip()).split()]
    if not all(word in IN_A_NUMBER or word.isdecimal() for word in words): return None
    parts = [str(UNITS.get(part, part)) for part in figures(" ".join(words)).split()]
    if not parts or not all(map(str.isdecimal, parts)) or len(parts) > 1 and {"hundred", "thousand"} & set(words): return None
    return int("".join(parts))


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
        return self.likeness(words)

    def likeness(self, words): return .7 * alike(sound(words), self.sound) + .3 * alike(flat(words), self.flat)


class Names:
    """The names that Build has, to compare with what was heard."""

    def __init__(self, rows): self.all = [Name(row) for row in rows if flat(row.get("name") or "")]

    def best(self, words, least):
        """The one that fits the words best, if it does so well enough, and all others that fit about equally well."""
        found = sorted(((name.fits(words), name) for name in self.all), key=lambda one: one[0], reverse=True)
        return [(fit, name) for fit, name in found if found[0][0] >= least and found[0][0] - fit < CLEARLY]


class Known:
    """The names of Build's agents and of the user's places. `call`: calls one of Build's tools; None means no answer."""

    def __init__(self, call, note):
        self.call, self.note, self.places, self.agents, self.fetch_at = call, note, [], [], 0.0
        self.total = None   # How many agents there are, if Build said so.

    @property
    def names(self): return [row["name"] for row in [*self.places, *self.agents]]

    def meant(self, name):
        """The agents that a name which Build doesn't know may stand for."""
        return [one.row for _, one in Names(self.agents).best(name, LIKELY)]

    def closest(self, name):
        """The agents whose names are at all like this one, the most alike first."""
        found = sorted(((one.likeness(name), one.row) for one in Names(self.agents).all), key=lambda one: one[0], reverse=True)
        return [row for likeness, row in found if likeness >= A_LITTLE]

    async def fetch(self):
        """Now and then, and never again in this conversation once Build has refused it."""
        begun = time.monotonic()
        if begun < self.fetch_at: return
        self.fetch_at = float("inf")
        rows, whole = await self.pages()
        if rows is None: return
        self.fetch_at = begun + (OFTEN if whole else SOON)
        self.agents = rows or self.agents
        self.note("agents_known", agents=len(self.agents), whole=whole, seconds=time.monotonic() - begun)

    async def pages(self):
        """The agents, and whether that is all of them; None if Build doesn't say."""
        rows, offset = [], 0
        for _ in range(PAGES):
            answer = await self.call("list_agents", json.dumps({"offset": offset}), ANSWER)
            if not answer or answer.get("error") == "dropped": return rows, False   # The user talked over a reply, or Build is busy.
            if "error" in answer: return None, False
            rows += [row for row in answer.get("rows") or [] if row.get("id") and row.get("name")]
            self.total = answer.get("total")
            if not (offset := answer.get("next_offset")): break
        return rows, True
