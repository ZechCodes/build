"""Spoken numbers and file names as people write them: "task three sixteen" is "task 316", and "index dot rs" is "index.rs".

Nemotron writes every word that was said. Dory gets four-digit numbers in words wrong half of the time, and never knows "index dot rs" for a
file. Only what is surely one number changes: a lone "one" to "nine", times, decimals and "twenty first" stay as they were said, and so does
a list in which two numbers may have run into one: "tasks twelve sixteen and twenty".
"""
import re

from wording import TENS, UNITS

OH = {"oh", "o"}
SEVERAL = {"tasks", "numbers", "issues", "tickets"}
TASK = {"task", "number", "issue", "ticket", *SEVERAL}     # A number after one of these is a name, however it was said.
AND = {"and", "or", "to", ","}                                                            # "Tasks two twelve and three sixteen."
TIME = {"at", "by", "until", "till", "before", "after", "around", "from", "since"}
CLOCK = {"am", "pm", "a.m", "p.m", "o'clock", "tomorrow", "today", "tonight", "sharp"}
COUNTED = {"second", "seconds", "minute", "minutes", "hour", "hours", "day", "days", "week", "weeks", "month", "months", "year", "years", "percent", "times", "people"}
ORDINAL = {"first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"}
WHICH = {"the", "this", "that", "which", "no", "other", "another", "last", "next", "each", "every", "any", "new", "old", "only", "right", "wrong", *ORDINAL}   # "The one twenty people use."
SIGH = {"wait", "no", "sorry", "yes", "yeah", "well", "god", "my", "actually", "okay", "ok", "never", "i", "that", "it", "and", "but"}   # "Task twelve, oh, wait."
POINT = {"point", "dot"}
ENDS = set("rs js ts tsx jsx py md css html json toml yaml yml db sh sql txt svg png csv lock go".split())
NO_FILE = {"the", "a", "this", "that", "dot", ".", ","}
AROUND = re.compile(r"""([".,?!:;']*)(.*?)((?:'s)?[".,?!:;']*)""")


def as_written(words, names=()):
    """(start, end, text) for each stretch of the words that is written otherwise. `names`: those with a number in them stay as they are."""
    before, cores, after = zip(*(AROUND.fullmatch(word).groups() for word in words)) if words else ((), (), ())
    said, places = [], []   # With the marks in between, where a number ends.
    for place, core in enumerate(cores):
        if place and (mark := after[place - 1] + before[place]):
            said.append("," if mark == "," else ".")
            places.append(place)
        said.append(core)
        places.append(place)
    low = [word.lower() for word in said]
    changes = [(places[start], places[end - 1] + 1, text) for start, end, text in (*files(said, low), *sure(low))]
    kept = named([core.lower() for core in cores], names)
    return sorted((start, end, f"{before[start]}{text}{after[end - 1]}") for start, end, text in changes if not kept & {*range(start, end)})


def named(words, names):
    """The places of words that belong to a name such as "Studio Nineteen"."""
    said = [name for name in (re.findall(r"[\w']+", name.lower()) for name in names if name) if any(word in UNITS or word in TENS for word in name)]
    return {place for name in said for at in range(len(words)) if words[at:at + len(name)] == name for place in range(at, at + len(name))}


def files(words, low):
    for at in range(len(low) - 2):
        if low[at + 1] == "dot" and low[at + 2] in ENDS and low[at] not in NO_FILE: yield at, at + 3, f"{words[at]}.{words[at + 2]}"


def small(words, at):
    """The number below a hundred that is said there, and where it ends."""
    word, more = (*words[at:at + 2], "", "")[:2]
    if word in UNITS: return UNITS[word], at + 1
    if word in TENS: return (TENS[word] + UNITS[more], at + 2) if 0 < UNITS.get(more, 0) < 10 else (TENS[word], at + 1)
    if re.fullmatch(r"0|[1-9]\d?", word): return int(word), at + 1


def large(words, at):
    """The same for one that is said with "hundred" or "thousand"."""
    first = (1, at + 1) if words[at] == "a" else small(words, at)
    if not first or not first[0] or words[first[1]:first[1] + 1] not in (["hundred"], ["thousand"]): return None
    number, end = first
    total = number * (100 if words[end] == "hundred" else 1000)
    if words[end] == "thousand" and (more := small(words, end + 1)) and 0 < more[0] < 10 and words[more[1]:more[1] + 1] == ["hundred"]: total, end = total + more[0] * 100, more[1]
    end += 1
    rest = small(words, end + (words[end:end + 1] == ["and"]))
    return (total + rest[0], rest[1]) if rest and rest[0] else (total, end)


def in_pieces(words, at):
    """The numbers below a hundred that follow each other there: the digits of each, and where it ends. "Oh" is one after the first."""
    pieces = []
    while at < len(words):
        if pieces and words[at] in OH: pieces.append(("0", at + 1))
        elif (one := small(words, at)) and not large(words, at): pieces.append((str(one[0]), one[1]))
        else: break
        at = pieces[-1][1]
    while pieces and words[pieces[-1][1] - 1] in OH and (len(pieces) < 3 or any(len(digits) > 1 for digits, _ in pieces) or words[at:at + 1] and words[at] in SIGH):
        pieces.pop()
        at -= 1
    return pieces


def is_time(pieces):
    """ "Three thirty" and "three oh five". People say times to five minutes, and other numbers than a task's are seldom said like that."""
    digits = [digits for digits, _ in pieces]
    if len(digits) == 3 and digits[1] == "0" and len(digits[2]) == 1: del digits[1]
    elif len(digits) != 2 or len(digits[1]) == 1: return False
    return 1 <= int(digits[0]) <= 12 and 0 < int(digits[1]) < 60 and int(digits[1]) % 5 == 0


def together(pieces, a_task):
    """How many of the pieces are the first number: "two twelve", "two one two", "twenty oh one"."""
    sizes, second = [len(digits) for digits, _ in pieces], (pieces[1][0] if len(pieces) > 1 else "")
    if a_task and sum(sizes) <= 4 or {*sizes} == {1} and 3 <= len(sizes) <= 5: return len(pieces)
    if sizes[:2] == [1, 2] and pieces[0][0] != "0" or sizes[:2] == [2, 2]: return 2
    return 3 if sizes[1:3] == [1, 1] and second == "0" else 1


def may_be_two(words, pieces, before, is_task):
    """In a list, "twelve sixteen" may be 1216, or 12 and 16. "Two twelve" and "four oh six" are one number there too."""
    end, sizes = pieces[-1][1], [len(digits) for digits, _ in pieces]
    end += words[end:end + 1] == [","]
    if before not in SEVERAL and not (words[end:end + 1] in (["and"], ["or"]) and end + 1 < len(words) and small(words, end + 1)): return False
    return (2, 2) in zip(sizes, sizes[1:]) or together(pieces, is_task) != together(pieces, False)


def sure(words):
    """The numbers, without the lists that have a doubtful one: Dory gets those as they were said."""
    lists = []
    for change in numbers(words):
        if not lists or any(word not in AND and not small([word], 0) for word in words[lists[-1][-1][1]:change[0]]): lists.append([])
        lists[-1].append(change)
    return [change for each in lists if all(text for *_, text in each) for change in each]


def numbers(words):
    """(start, end, digits) for each. There are no digits when it may be two."""
    at, a_task = 0, False   # `a_task`: the last number was one's.
    while at < len(words):
        before = words[at - 1] if at else ""
        is_task = before in TASK or a_task and before in AND
        is_word = words[at] == "one" and before in WHICH and words[at + 1:at + 2] not in (["hundred"], ["thousand"])
        if whole := None if is_word or before in POINT else large(words, at):
            if words[at] != "a" or whole[1] > at + 2: yield at, whole[1], str(whole[0])   # "A hundred" stays.
            at, a_task = whole[1], is_task
            continue
        pieces = [] if is_word or before in POINT else in_pieces(words, at)
        if not pieces:
            a_task = a_task and words[at] in AND | TASK
            at += 1
            continue
        end = pieces[-1][1]
        after = words[end] if end < len(words) else ""
        if may_be_two(words, pieces, before, is_task): yield at, end, ""
        elif not (after in POINT and end + 1 < len(words) and (words[end + 1] in OH or small(words, end + 1))): yield from joined(words, at, pieces, before, after, is_task)
        at, a_task = end, is_task


def joined(words, at, pieces, before, after, is_task):
    """The numbers that these pieces are."""
    clock = after in CLOCK or not is_task and (before in TIME or is_time(pieces))
    if clock and len(pieces) > 1: return
    apart = clock or not is_task and after in COUNTED   # "Fifteen twenty minutes."
    while pieces:
        count = 1 if apart else together(pieces, is_task)
        digits, end = "".join(digits for digits, _ in pieces[:count]), pieces[count - 1][1]
        ordinal = digits.endswith("0") and words[end:end + 1] and words[end] in ORDINAL   # "Twenty first."
        if digits[0] != "0" and (count > 1 or int(digits) > 9) and not ordinal: yield at, end, digits
        at, pieces = end, pieces[count:]
