"""How the user's words are read, and how what Build has is put into words for Dory."""
import json, re

from build_side import MORE, identity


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


MARKS = re.compile(r"[*_`#]+|^\s*(?:[-•]|\d+\.)\s+", re.M)


def aloud(sentence):
    """A sentence as it is read out; nothing if there is no word in it."""
    sentence = " ".join(MARKS.sub("", sentence).split())
    return sentence if re.search(r"\w", sentence) else ""


# Said while listening; it doesn't ask for the word.
LISTENS = r"mm+|hm+|mhm|uh|um|huh|ah|oh|yeah|yep|yes|okay|ok|right|sure|cool|nice|great|good|got it|i see|alright|all right|wow|thanks|thank you"
ASIDE = re.compile(rf"(({LISTENS})[\s,.!?-]*)+", re.I)
HUMS = re.compile(r"((mm+|hm+|mhm|uh|um|huh|ah|oh)[\s,.!?-]*)+", re.I)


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


def how_many(result):
    """The note of a list that goes on, with every number in it that the user may hear: Dory miscounts."""
    total, following, shown = result["total"], result["next_offset"], len(result["rows"])
    left = total - following
    which = f"the first {shown}" if following == shown else f"{following - shown + 1} to {following}"
    return f"There are {total} in total. These are {which}, which leaves {left} more. Say that there are {total} and name the first few. To go on, ask again with offset {following}. {MORE.sub('', result.get('note', ''))}"


def for_dory(result):
    """What a tool found, without IDs and without advice to use them."""
    result = without_ids(result)
    if result.get("rows") and {"next_offset", "total"} <= result.keys(): result["note"] = how_many(result).strip()
    if hint := HINTS.get(result.get("error")): result["hint"] = hint
    for key in result.keys() & {"hint", "note"}: result[key] = re.sub(r"\b(its|the|an) ID\b", "its name", str(result[key]))
    return result


def folded(words): return re.findall(r"[\w']+", words.lower())
