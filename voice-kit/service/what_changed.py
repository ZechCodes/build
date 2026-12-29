"""What was open while the user spoke, for the line that Dory reads. "This agent" can be any of them, so all are named in the order they were open."""
import re

from build_side import identity, letters
from questions import short

NAME = 80   # Characters.


def tidy(words, most=NAME):
    """Someone else's words on one line, without what would make them look like the app's."""
    return short(" ".join(re.sub(r"[\[\]\s]+", " ", str(words)).split()), most)


def same(one, other): return bool(one and other) and one["id"] == other["id"]


def called(kind, row, others=()):
    """`others`: what is named beside it. Where they have the same name, the project tells them apart, or else the device. That is then part of the name,
    as Dory calls something by all of what is in quotes. A task has its number for that."""
    name, chief = tidy(row.get("name", "")), row.get("name") == "Project agent"
    twins = [other for other in others if not same(row, other) and letters(tidy(other.get("name", ""))) == letters(name)]
    place = []
    if row.get("project") and (chief or twins): place.append(f"{'of' if chief else 'in'} {tidy(row['project'])}")
    if row.get("device") and (kind == "project" or any(other.get("project") == row.get("project") for other in twins)): place.append(f"on {tidy(row['device'])}")
    if row.get("number"): return " ".join([kind, f"#{row['number']}", f'"{name}"', *place])
    return f'{kind} "{" ".join([name, *place])}"' if twins else " ".join([kind, f'"{name}"', *place])


def in_order(rows, now):
    """The app lists them the way its own list is sorted. `now`: the one that is open now, so it comes last."""
    if not (rows and now) or same(rows[-1], now): return rows
    return [*(row for row in rows if not same(row, now)), next((row for row in rows if same(row, now)), now)]


def joined(before, after):
    """What was open up to one look at the screen, and what was open up to the next."""
    rows = [*before, *(row for row in after[:-1] if not any(same(row, known) for known in before))]
    return rows if not after or rows and same(rows[-1], after[-1]) else [*rows, after[-1]]


def told(kind, rows, now, closed):
    """The change in words; None if there is none. `closed`: it is certain that nothing of this kind is open now.
    Dory takes "this agent" to be the one that the line is about, so that is the one from when the user began to speak."""
    if not rows: return None
    kinds = ["task" if kind == "agent" and identity(row["id"]) == "task" else kind for row in rows]   # The chat panel shows the chats of tasks too.
    first, *rest = (called(one, row, rows) for one, row in zip(kinds, rows))
    if kind == "agent": first = f"the chat {'of' if kinds[0] == 'task' else 'with'} {first}"
    if rest: return f"{first} when the user began to speak; {' and then '.join(rest)} {'were' if len(rest) > 1 else 'was'} opened while they spoke"
    became = "opened" if now else "closed" if closed else None
    return became and f"{first} was {became} while the user spoke"
