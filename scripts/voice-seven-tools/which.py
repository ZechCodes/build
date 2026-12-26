"""When a name fits several things: the question that asks which one is meant, and what the answer to it leaves."""
import re

from build_side import folded, identity

MOST = 4          # More than this are not read out.
JOINS = {"device": "on", "project": "in", "environment": "in"}
OF_A_PROJECT = re.compile(r"project agent\b", re.I)
# In an answer these say nothing about which one is meant: the first never, the others only if they could mean any of the choices.
SMALL = set("the a one that on in at from for of with no not yes yeah oh um uh i i'm mean meant it it's its please is my number to".split())
KINDS = set("device computer environment project workspace agent task request review chat".split())


def differing(choices):
    """What tells choices with the same name apart, if one thing does."""
    return next((key for key in JOINS if all(key in choice for choice in choices) and len({choice[key] for choice in choices}) == len(choices)), None)


def in_speech(name): return re.sub(r"^project agent", "the project agent", name, flags=re.I)


def one_of(ways): return " or ".join(filter(None, (", ".join(ways[:-1]), ways[-1])))


def question(choices):
    """Asks which of them the user means, by what tells them apart; None if that is not so simple."""
    names, kinds, apart = {choice["name"] for choice in choices}, {identity(choice.get("id")) for choice in choices}, differing(choices)
    if len(choices) > MOST and all(OF_A_PROJECT.match(name) for name in names): return "Which project do you mean?"
    if not 1 < len(choices) <= MOST: return None
    if len(names) == len(choices): ways = [in_speech(choice["name"]) for choice in choices]
    elif len(names) > 1: return None
    elif apart: ways = [f"{JOINS[apart]} {choice[apart]}" for choice in choices]
    elif len(kinds) == len(choices): return f"Do you mean {one_of([f'the {identity(choice['id'])} {choice['name']}' for choice in choices])}?"
    else: return None
    return f"Do you mean {in_speech(names.pop()) + ' ' if len(names) == 1 else ''}{one_of(ways)}?"


def words_of(choice):
    """Every word that a choice can be told by."""
    places = " ".join(str(choice[key]) for key in ("name", "number", *JOINS) if key in choice)
    return {*folded(places).replace("#", "").split(), identity(choice.get("id"))}


def picked(choices, answer):
    """The choices that an answer such as "the one on Goblin" leaves; none if it is about anything else, or fits them all."""
    said, theirs = set(folded(answer).replace("#", "").split()) - SMALL, [words_of(choice) for choice in choices]
    said -= {word for word in said & KINDS if not any(word in words for words in theirs)}
    left = [choice for choice, words in zip(choices, theirs, strict=True) if said <= words]
    return left if said and len(left) < len(choices) else []


def called(choice, choices):
    """The name of a choice, with its place if another one has the same name."""
    same = [other for other in choices if other["name"] == choice["name"]]
    apart = len(same) > 1 and differing(same)
    return f"{choice['name']} {JOINS[apart]} {choice[apart]}" if apart else choice["name"]
