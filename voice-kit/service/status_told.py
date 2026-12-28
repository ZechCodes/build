"""What is said after tasks were to get another status. The numbers and names are Build's, never Dory's.

Build answers with how many it changed, how many had the status already and how many it couldn't change, and lists those that went wrong first.
"""
import re

from build_side import FOR_THE_USER, UNFINISHED
from which import in_speech, question

PLACES = {"Backlog": "in the backlog", "Ready": "ready", "In progress": "in progress", "In review": "in review", "Done": "done", "Closed": "closed"}
NAMED_AT_MOST = 3        # Of the tasks that were changed. More are only counted.
LETTERS_AT_MOST = 150    # That much of their titles together.
OTHER_PROJECT = "I haven't changed anything, because that task isn't in the project open on your screen. "
WHICH_PROJECT = "In which project?"
NO_TASK_OPEN = "I see no task open on your screen. Which task do you mean?"
TO_DORY = re.compile(r"Ask which (\w+) they mean\b.*", re.S)   # What a reason of Build ends with if the user has to say more.
NO_NAMES = "I haven't changed anything, because I can't check the names right now. You can still say a task's number."
NAMES_CHANGED = "I haven't changed anything, because the names in Build have just changed. Please say it again."
TURNED_DOWN = {"declined": "All right, I haven't changed anything.", "denied": "I haven't changed anything, because voice isn't allowed to change the status of tasks.",
               "names_not_read": NO_NAMES, "names_changed": NAMES_CHANGED,
               **dict.fromkeys(("interrupted", "cut_off", "not_asked"), "I haven't changed anything."), "already_done": "That was already done."}
NOT_DONE = "I haven't changed anything, because that didn't work just now."
NOT_SURE = "I'm not sure whether {what} changed. The task list will show it."
# Dory says that tasks will get another status, are getting it, or have got it.
PROMISE = re.compile(r"(?:\b(?:let me|I['’]ll|I will|I(?:['’]m| am) going to) (?:also |now |just |then |go ahead and )*(?:close|move|mark|cancel)"
                     r"|(?:^|\bI(?:['’]m| am) )(?:also |now |just |still )*(?:closing|moving|marking|cancell?ing|changing|updating|setting|putting))\b(?!.* (?:if|when|once|unless|after) )", re.I)
CLAIM = re.compile(r"^(?:closed|moved|marked)\b|\bI(?:['’]ve| have)?(?: just| now| already| also)* (?:closed|moved|marked|changed|set|put|cancell?ed|updated)\b"
                   r"|\b(?:has|have) (?:now |all |just |already )*been (?:closed|moved|marked|changed|set|cancell?ed|updated)\b|\b(?:is|are) now (?:closed|done|in|on)\b"
                   rf"|{PROMISE.pattern}", re.I)
PART = re.compile(r"\b(agent|project|task)s?\b", re.I)


def listed(names): return f"{', '.join(names[:-1])} and {names[-1]}" if len(names) > 1 else "".join(names)


def count(number): return "one task" if number == 1 else f"{number} tasks"


def named_task(given): return str(given.get("title") or given.get("task") or "")


def part_of(result):
    """Which part of what was asked for Build doesn't know, or has several of."""
    found = PART.search(str(result.get("hint", "")))
    return found[1].lower() if found else "agent"


def whose(given, result):
    """ "3 tasks that Mira had in Pear": the words after the number."""
    agent, project = in_speech(str(result.get("agent") or given.get("agent") or "")), result.get("project")
    had = "" if not agent or agent == "anyone" else f" that {'no agent' if agent == 'nobody' else agent} had"
    return had + (f" in {in_speech(project)}" if project else "")


def done(what, to): return f"I closed {what}." if to == "Closed" else f"I marked {what} as done." if to == "Done" else f"I moved {what} to {to}."


def names_of(result, outcome): return [str(task["task"]) for task in result.get("tasks") or [] if task.get("outcome") == outcome]


def named(result, outcome, number):
    """The titles of all of them, if they are few and short enough to hear."""
    names = names_of(result, outcome)
    return names if len(names) == number <= NAMED_AT_MOST and sum(map(len, names)) <= LETTERS_AT_MOST else []


def changed(given, result):
    number, names = result["changed"], named(result, "changed", result["changed"])
    if number == 1 and names: return done(names[0], result["to"])
    if named_task(given): return done(listed(names) or count(number), result["to"])
    return done(count(number) + whose(given, result), result["to"])[:-1] + (f": {listed(names)}." if names else ".")


def already(result):
    number, where = result["already_there"], PLACES.get(result["to"], f"in {result['to']}")
    names = named(result, "already_there", number)
    return f"{listed(names) or count(number).capitalize()} {'was' if number == 1 else 'were'} already {where}."


def reason(result, outcome):
    """The one reason there was for all that ended this way. Without the titles, Build only says why at all."""
    reasons = {str(task.get("reason", "")).strip() for task in result.get("tasks") or [] if task.get("outcome") == outcome} or {str(result.get("reason", "")).strip()}
    return f" {reasons.pop()}" if len(reasons) == 1 and "" not in reasons else ""


def failed(result):
    """Each one that couldn't be changed, with the reason, if there are few."""
    number = result["failed"]
    return f"I couldn't change {listed(named(result, 'failed', number)) or count(number)}." + reason(result, "failed")


def unsure(result):
    number = result["unknown"]
    return NOT_SURE.format(what=f"{listed(named(result, 'unknown', number)) or count(number)} {'was' if number == 1 else 'were'}") + (reason(result, "unknown") if result.get("tasks") or not result.get("failed") else "")


def left_alone(result):
    number = result["not_tried"]
    return f"I haven't changed {listed(named(result, 'not_tried', number)) or count(number)}."


def outcome(given, result):
    """Everything that Build says came of it."""
    said = (("changed", lambda: changed(given, result)), ("already_there", lambda: already(result)), ("failed", lambda: failed(result)), ("unknown", lambda: unsure(result)),
            ("not_tried", lambda: left_alone(result)))
    return " ".join(sentence() for key, sentence in said if result.get(key))


def each(given, result):
    """What came of each task; None if the answer doesn't say so."""
    if result.get("repeated"): return told(given, result)
    return outcome(given, result) or None


def told(given, result):
    """The sentence for an answer of Build. Dory never puts it in words."""
    if result.get("repeated"): return told(given, result["first_result"]) if result.get("first_result") else NOT_SURE.format(what="that was")
    error = result.get("error")
    if not error or result.get("tasks") or error == "status_not_changed" and not result.get("hint"): return outcome(given, result) or NOT_SURE.format(what="that was")
    if error in TURNED_DOWN: return TURNED_DOWN[error]
    if error == "not_known": return NOT_SURE.format(what="that was")
    if error == "task_not_in_open_project": return OTHER_PROJECT + in_that_project(projects_of(result), "Which project is it in?")
    if error == "missing_target" and named_task(given): return WHICH_PROJECT if lacks_project(result) else NO_TASK_OPEN
    if error == "unknown_status" and result.get("choices"): return f"Nothing was changed, because there is no such status. You can say {listed([str(one) for one in result['choices']])}."
    if error == "no_exact_match": return not_found(given, result)
    if error == "ambiguous": return f"I haven't changed anything yet. {question(result.get('choices') or []) or f'Which {part_of(result)} do you mean?'}"
    return TO_DORY.sub(r"Which \1 do you mean?", str(result["hint"])) if error in FOR_THE_USER and result.get("hint") else NOT_DONE


def lacks_project(result):
    """Whether Build could change the task if it knew the project it is in."""
    return result.get("error") == "task_not_in_open_project" or result.get("error") == "missing_target" and part_of(result) == "project"


def projects_of(result):
    """The projects of the tasks that Build offers instead."""
    return list(dict.fromkeys(str(choice["project"]) for choice in result.get("choices") or [] if choice.get("project")))


def in_that_project(projects, otherwise=WHICH_PROJECT, several=False):
    """Asks whether it is the only other project there is, or which one it is."""
    return f"Do you mean the one{'s' if several else ''} in {in_speech(projects[0])}?" if len(projects) == 1 else otherwise


def not_found(given, result):
    part, choices = part_of(result), result.get("choices") or []
    name = named_task(given) if part == "task" else str(given.get(part, ""))
    if not name: return NOT_DONE
    what = f"{'an' if part == 'agent' else 'a'} {part}"
    return f"I haven't changed anything, because I can't find {what} called {name}. " + (f"Do you mean {in_speech(choices[0]['name'])}?" if len(choices) == 1 else "What is it called?")


def in_words(meaning):
    """What a change would do, as the user might have asked for it."""
    whose = f"of {in_speech(meaning.agent)}'s " if meaning.agent and meaning.agent != "nobody" else ""
    tasks = f"all {whose}{'' if meaning.status in ('', UNFINISHED) else meaning.status.lower() + ' '}tasks{' without an agent' if meaning.agent == 'nobody' else ''}"
    numbers = [task[1:] for task in meaning.task if task.startswith("#")]
    if meaning.names_tasks: tasks = f"the task called {meaning.title}" if meaning.title else f"task{'s' if len(numbers) > 1 else ''} {listed(numbers)}" if numbers else meaning.task[0]
    what = f"{tasks} in {in_speech(meaning.project)}" if meaning.project else tasks
    return f"close {what}" if meaning.to == "Closed" else f"mark {what} as done" if meaning.to == "Done" else f"move {what} to {meaning.to.lower()}"
