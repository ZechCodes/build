"""Who a message is for and whom a question is about, as the user says it. A name from their words goes to Build as it is: Dory mixes up names."""
import json, re

from build_side import NOUNS, PROJECT_AGENT, WITH_PLACE, closest, folded, letters, likeness
from own_words import speaks_of
from tells import AND_TELL, LEAD, MESSAGE, WHO, depending, given, in_line
from which import OF_A_PROJECT, in_speech

# "Let Mira know that lunch is ready", as far as the message itself.
PASSED_ON = re.compile(rf"\W*{LEAD.replace(' )*', r'[, ]+)*')}(?:let (?P<let>{WHO}) know(?: that)?|tell (?P<told>{WHO}) (?:that|to)),? (?P<rest>\S.*)", re.I | re.S)
LET_THEM_KNOW = re.compile(r"\W*let (?:me|them|him|her|it) know(?: that)?,? (?P<rest>\S.*)", re.I | re.S)
# A message was asked for, but not what it should say.
ASKED_FOR = r"(?:(?:please|can you|could you|i want to|i'd like to|let's) )*(?:send|write|leave) (?:a |an? new |another )?(?:message|note)"
NO_MESSAGE = re.compile(rf"{ASKED_FOR} to "
                        r"(?!.*\b(?:that|saying|say|about|ask|asking|telling)\b)(?P<to>[\w'-]+(?: [\w'-]+){0,2})\W*", re.I)

# The same for those who have no name in it: "Send a message to all the working agents in Nightjar".
FOR_SOME = re.compile(rf"{ASKED_FOR} to (?!.*\b(?:that|saying|say|about|ask|asking|telling|to|if|when)\b)(?:every(?:one|body)|(?:[\w'-]+ ){{0,4}}(?:{NOUNS})s?)"
                      r"(?: (?:in|on|at|from|for|of) [\w'-]+(?: [\w'-]+){0,2})?\W*", re.I)

# "Tell them to do it" leaves open what, and after "no, wait" the message may be another one.
SAYS_LITTLE = set("a about again all also and ask asking do does for how i if in it just know of on please same say saying so something tell telling that the them these thing things this those to us what whether you".split())
TAKEN_BACK = re.compile(r"\b(?:no|nope|nah|not that|wait|hang on|hold on|actually|sorry|oops|i mean|i meant|never ?mind|forget|cancel|scratch|instead)\b", re.I)

CORRECTS = re.compile(r"\b(?:no|nope|nah|sorry|oops|actually|i mean|i meant|scratch that|never ?mind)\b", re.I)

# Just a name, as in "To Mira." It can't be told from a message, so it only counts as the answer to a question, once the user has said what to send.
ONLY_A_NAME = re.compile(r"(?:(?:to|for|it's|it is) )?(?!.*\b(?:yes|yeah|no|not|okay|ok|sure|this|that|these|those|it|them|him|her|me|us|one|ones|first|second|third|last|other|on|both|all"
                         r"|thanks|right|please|never|stop)\b)(?P<name>[\w'-]+(?: [\w'-]+){0,2})\W*", re.I)

# "What is Mira doing?" and "What did Mira say?", and nothing else.
PLEASE = r"(?:(?:and|so|now|then|okay|ok|well|hey|please|(?:can you |could you )?tell me) )*"
JUST_NOW = r"(?: right now| now| at the moment| currently| today| just now| lately| last)?"
DOING = re.compile(rf"{PLEASE}(?:what(?:'s| is| are) (?P<doing>{WHO}) (?:doing|up to|working on|busy with)|how(?:'s| is| are) (?P<faring>{WHO}) (?:doing|getting on)){JUST_NOW}", re.I)
SAID = re.compile(rf"{PLEASE}(?:what(?:'s| has| did) (?P<says>{WHO}) (?:just |last )?(?:say|said|write|written|report|reported)"
                  rf"|what(?:'s| is| was) (?:the )?(?:latest|news|latest news|(?:latest|last) message) (?:from|by) (?P<by>{WHO})"
                  rf"|what(?:'s| is| was) (?P<own>{WHO})'s (?:last|latest) message){JUST_NOW}", re.I)

OF_A_TASK = re.compile(rf"{PLEASE}(?:what(?:'s| is) the (?:status|state) (?:of|on)|how(?:'s| is)|where are we (?:on|with)) (?:the|my) (?P<task>[\w'-]+(?: [\w'-]+)*?) task"
                       rf"(?: (?:going|doing|coming along|getting on))?{JUST_NOW}", re.I)
OF_A_QUESTION = re.compile(r"what(?:'s| is| was) the question (?:about|on) (?:the |my )?(?P<about>(?:(?!and\b)[\w'-]+ ?){1,4})", re.I)

NOT_THEM = "Nothing was sent, because the user named someone else. Never pick another agent for them."

# Whoever these mean, the words don't name them.
UNNAMED = re.compile(rf"(?:it|its|he|him|his|she|her|they|them|their|you|your|i|me|we|us|our|this|that|these|those|there|here|nobody|(?:{NOUNS})s|(?:every|any|some)(?:one|body|thing)?)\b.*"
                     rf"|.*\b(?:one|ones|same|other|others|both|all|each|who|whoever|which|whichever|whose|working|called|named)\b.*|(?:{NOUNS}|user|first|second|third|last)", re.I)
SOME_OF_THEM = re.compile(rf"(?:.* )?(?:{NOUNS})s (?:on|in|at|from|for|with|that) .*|(?:idle|busy|running|active|free|sleeping|waiting)(?: (?:{NOUNS})s)?", re.I)  # Which agents, not a name.
# "The current task" and "the task Mira has" need Dory.
NO_NAME = re.compile(r"\b(?:current|open|new|newest|next|latest|previous|only|top|task|'s)\b|'s\b", re.I)
# After the name of the one a message is for, any of these may take back or change what was asked. Dory sorts that out better than a rule.
DOUBT = re.compile(r"\b(?:no|nope|nah|not|never|don't|do not|\w+n't|wait|hang on|hold on|actually|sorry|oops|mean|meant|mind|forget|cancel|scratch|instead|rather|tell|ask)\b", re.I)
YES = re.compile(r"(?:(?:yes|yeah|yep|yup|sure|right|correct|exactly|okay|ok|please|do|that one|that's (?:right|it|the one)|i do|i did)[\s,.!]*)+", re.I)


# Other ways to ask for a message, which Dory takes for something else. It knows "tell Mira that..." and "send a message to Mira".
POLITELY = rf"(?P<lead>{LEAD.replace(' )*', r',? )*')})"
A_NAME = r"(?:the |my )?(?!(?:it|them|him|her|me|us|you|this|that|these|those|all|to|the|every\w+|some\w+|any\w+|received|sent|for|from)\b)[\w'-]+(?: (?!(?:that|to|about|for|from)\b)[\w'-]+){0,3}?"
PASS_IT_ON = re.compile(rf"{POLITELY}(?:(?:pass|relay|forward)(?: (?:it|this))?(?: (?:on|along))?|say|mention|report|explain|write)(?: this)? to (?P<who>{A_NAME}),? (?P<what>(?:that|to) \w.*)", re.I | re.S)
JUST_MESSAGE = re.compile(rf"{POLITELY}(?:message|text) (?P<who>{A_NAME})(?P<what>[.!]?)", re.I)
# Only a name has a capital: "I want the footer to be blue" isn't for anyone.
I_WANT_THEM = re.compile(rf"{POLITELY}(?:I want|I'd like|I need) (?P<who>(?-i:[A-Z])(?<!I)[\w'-]+(?: (?!to\b)[\w'-]+){{0,3}}?) (?P<what>to \w.*)", re.I | re.S)
OF_A_NAME = r"(?:(?:on|in) the )?(?!(?:and|to|that|if|whether|about|know|please|the)\b)[\w#'-]+"
ONE_NAME = rf"{OF_A_NAME}(?: {OF_A_NAME}){{0,5}}"
A_LIST = re.compile(rf"\b(?:tell|ask|let|(?:message|note)(?: to)?) (?:the )?{ONE_NAME}(?:, {ONE_NAME})+,? and ", re.I)


def is_message(words): return bool(MESSAGE.match(in_line(words)))


def says_what(words):
    """Do these words ask for a message and say what is in it?"""
    line = in_line(words)
    first = MESSAGE.match(line)
    asked = [*filter(None, [first]), *AND_TELL.finditer(line, first.end() if first else 0)]
    messages = [line[one.end(one.lastgroup):] for one in asked]
    return any(set(folded(message).split()) - SAYS_LITTLE and not TAKEN_BACK.search(message) for message in messages)


def only_wants_one(words):
    """Is this only that a message should be sent, perhaps with who to?"""
    return re.fullmatch(ASKED_FOR, in_line(words), re.I) or NO_MESSAGE.fullmatch(in_line(words))


def only_names(words, agent):
    """Is this only who a message is for, as in "To Mira"? "Someone" is nobody yet."""
    words = in_line(words)
    found = NO_MESSAGE.fullmatch(words) or ONLY_A_NAME.fullmatch(words)
    return bool(found) and letters(found[found.lastgroup]) in (letters(agent), "someone", "somebody")


def says_nothing(text, agent, words):
    """Is this message only who it is for, or that one should be sent? `words`: what the user said, who may ask an agent to send a message."""
    if FOR_SOME.fullmatch(in_line(words)) and not " ".join(folded(words).split()).endswith(" ".join(folded(text).split())): return True
    return only_names(text, agent) or bool(re.fullmatch(ASKED_FOR, in_line(text), re.I)) and not is_message(words)


def name_in(phrase, side):
    """The name in "the shop builder agent"; None for "it", for "the one on Goblin", and for the agent of a project that Build doesn't list."""
    phrase = re.sub(r"^(?:the|my|an?) ", "", phrase, flags=re.I)
    if UNNAMED.fullmatch(phrase): return None
    if own := side.project_agent(phrase, by_project=False): return own
    if phrase.lower() == "project agent": return "the project agent"
    if side.known(phrase, "project"): return phrase
    if phrase.lower().startswith("agent ") or re.search(r"'s (?:project )?agent\b|\bproject agent\b", phrase, re.I): return None
    if SOME_OF_THEM.fullmatch(phrase) or re.fullmatch(rf"(?:project )?(?:{NOUNS}) (?:on|in|at|from|for) .*", phrase, re.I): return None
    return re.sub(r" agents?$", "", phrase, flags=re.I)


def names_in(phrase, side):
    """Everyone in "Mira and Shop builder"; nobody unless each of them is named."""
    if phrase.endswith(" and"): return []   # "Mira and the other one"
    names = in_a_row(phrase, side.agents()) or [name_in(one, side) for part in phrase.split(" and ") for one in in_a_row(part, side.agents()) or [part]]
    return names if all(names) else []


def in_a_row(phrase, agents):
    """The names in "Mira Shop builder and Bob", if there is nothing but names of agents in it."""
    words, known, rows = phrase.split(), {letters(name) for name in agents}, {0: []}
    for end in range(1, len(words) + 1):
        ways = [[*rows[start], " ".join(words[start:end])] for start in range(end) if start in rows and letters("".join(words[start:end])) in known]
        if words[end - 1] == "and" and rows.get(end - 1): ways.append(rows[end - 1])
        if ways: rows[end] = min(ways, key=len)
    return rows.get(len(words))


def one_by_one(words):
    """ "Tell Mira, Bob and Ann to stop" as "Tell Mira and Bob and Ann to stop": without the commas, two names would look like one."""
    return A_LIST.sub(lambda found: re.sub(r",(?: and)? ", " and ", found[0]), words)


def named(words, side):
    """Everyone a message is for that the user named."""
    words = one_by_one(words)
    line = in_line(words)
    first = MESSAGE.match(line) or NO_MESSAGE.fullmatch(line)
    found = names_in(given(first), side)
    for also in AND_TELL.finditer(line, first.end() if first else 0): found += names_in(given(also), side)
    return found + [name for one in depending(words) for name in names_in(one.who, side) if name not in found]


def first_named(words, side):
    """Those that the first message in the words is for."""
    return names_in(given(MESSAGE.match(in_line(one_by_one(words)))), side)


def reconsidered(words, agents=()):
    """May the user have changed their mind after they began to say who a message is for? `agents`: names of those that Build has listed."""
    line, last = in_line(words), in_line(re.split(r"(?<=[.?!])\s+", words.strip())[-1])
    first = MESSAGE.match(line)
    said = first or AND_TELL.search(line) or NO_MESSAGE.fullmatch(line)
    if not said: return False
    more = line[said.start(said.lastgroup):]
    others = {letters(name) for name in agents} - {letters(name) for name in given(said).split(" and ")}
    return bool(DOUBT.search(more)) or any(says(name, more) for name in others) or bool(first) and not MESSAGE.match(last)


def says(name, words):
    """Is the name among the words, however it is written?"""
    name, words = letters(name), [letters(word) for word in words.split()]
    return any("".join(words[at:end]) in (name, f"{name}s") for at in range(len(words)) for end in range(at + 1, len(words) + 1))


def shares_a_word(name, words):
    """Is any telling word of the name among the words?"""
    return bool({word for word in folded(name).split() if len(word) > 2 and word != "the"} & set(folded(words).split()))


def form(names):
    """What Dory has to write when the user has said who a message is for: everything but the message is given."""
    lines = [f"send({json.dumps(name, ensure_ascii=False)}, ".replace("\\", "\\\\").replace('"', '\\"') for name in names]
    return "root ::= " + ' "\\n" '.join(f'"{line}" text ")"' for line in lines) + '\ntext ::= "\\"" [^"\\\\\\n]+ "\\""'


def question_about(words):
    """What a question about one thing wants to know, and the words that say which thing."""
    found = ((what, given(pattern.fullmatch(in_line(words)))) for what, pattern in (("status", DOING), ("messages", SAID)))
    return next((one for one in found if one[1]), (None, ""))


def asked_about(words, side):
    """What `read` needs for a question about one thing that the user named; None for any other words."""
    what, phrase = question_about(words)
    name = phrase and " and " not in phrase and not re.search(r"[#\d]", phrase) and name_in(phrase, side)
    return {"name": name, "what": what} if name and (side.known(name, "project") or not side.is_place(name, ["device", "environment"])) else None


def asked_to_find(words):
    """What to look for in "What's the status of the voice task?" and "What's the question about the logo?"; None for a number and for "the other task", which name none."""
    line = in_line(words)
    kind, phrase = next(((kind, given(found)) for kind, asks in (("task", OF_A_TASK), ("request", OF_A_QUESTION)) if (found := asks.fullmatch(line))), (None, ""))
    return None if not phrase or re.search(r"\d", phrase) or UNNAMED.fullmatch(phrase) or NO_NAME.search(phrase) else {"kind": kind, "words": phrase}


def asked_about_the_agent(words):
    """What `read` needs to tell for a question about "the project agent", which is the one just talked about; None for any other words."""
    what, phrase = question_about(words)
    return what if re.fullmatch(r"(?:the|that) (?:project )?agent", phrase, re.I) else None


def same(one, other, side):
    """Are these two ways to call an agent? A place that only one of them has says nothing against it."""
    ways = []
    for name in (one, other):
        name = side.project_agent(name, by_project=True) or name
        parts = WITH_PLACE.fullmatch(name)
        ways.append(letters(parts[1] if parts else name))
    return ways[0] == ways[1]


def bare_name(name, side):
    """Without its device, and only the project if it is a project's agent."""
    name = side.split(side.project_agent(name, by_project=True) or name)[0]
    return name.removeprefix("Project agent for ")


def in_usual_words(words, side):
    """A request for a message in words that Dory knows."""
    for form, usual in ((PASS_IT_ON, "tell {who} {what}"), (JUST_MESSAGE, "send a message to {who}{what}"), (I_WANT_THEM, "tell {who} {what}")):
        found = form.fullmatch(words)
        if not found or form is I_WANT_THEM and any(side.known(found["who"], kind) for kind in ("device", "environment", "project")): continue
        usual = found["lead"] + usual.format(who=found["who"], what=found["what"])
        return usual[0].upper() + usual[1:]
    return words


def in_answer(words, name, side):
    """The answer in the form of a request, if the user only said who the message is for, and it is neither who Dory wrote nor a place."""
    only = ONLY_A_NAME.fullmatch(in_line(words))
    if not only or speaks_of(name, words) or any(side.known(only["name"], kind) for kind in ("device", "environment", "project")): return words
    return f"Send a message to {only['name']}"


def only_a_place(words, side):
    """ "The Beast." says where, not who."""
    only = ONLY_A_NAME.fullmatch(in_line(words))
    return bool(only) and any(side.known(only["name"], kind) for kind in ("device", "environment")) and not side.known(only["name"], "project")


def taken_back(found):
    """What the user says after "no, sorry", once they have asked for a message; None if they don't take anything back."""
    line = in_line(" ".join(tell.text for tell in found))
    back = CORRECTS.search(line)
    return line[back.end():] if back else None


def only_of_a_message(name, found):
    """Is it only named in what a message says? In "Ask it to help Mira" Mira isn't the one to ask."""
    first = found[0]
    return any(says(name, one.after) for one in found) and not says(name, in_line(first.before)) and not any(says(name, one.who) for one in found)


def right_name_if(name, words, side, text):
    """The name for "If the pump is done, tell Mira to stop". Dory likes to write to the agent that the condition is about."""
    found, bare = depending(words), bare_name(name, side)
    meant = [one for tell in found for one in names_in(tell.who, side)]
    if theirs := next((one for one in meant if same(one, name, side)), None): return with_device(name, theirs, side)
    correction = taken_back(found)
    if correction and says(bare, correction) or any(letters(one).startswith(letters(bare)) for one in meant): return name
    if not all(names_in(tell.who, side) for tell in found): return None if only_of_a_message(bare, found) else name     # "Tell it to stop": Dory has to find out who.
    of_the_condition = speaks_of(text, found[0].before) and not speaks_of(text, found[0].after)
    return meant[0] if len(meant) == 1 and not of_the_condition and correction is None else None


def still_for_them(name, words, before, side):
    """After "In Orchard.", does "If the pump is done, tell Mira to stop" still say who the message is for?"""
    return bool(depending(before)) and not named(words, side) and not says(bare_name(name, side), in_line(words))


def not_them(words, side):
    """What Dory is told when it writes to somebody else than the user said."""
    names = " or ".join(name for tell in depending(words) for name in names_in(tell.who, side))
    return f"Nothing was sent. The user said it is for {names}, and for nobody else. If you don't know which, ask." if names else NOT_THEM


def with_device(name, theirs, side):
    """The name Dory wrote, on the device that the user gave."""
    device = side.split(theirs)[1]
    return f"{name} on {device}" if device and not side.split(name)[1] else name


def right_name(name, words, side, sent, text=""):
    """The name a message goes out under. `sent`: how many have gone out for the same words. None if the user named others, and this isn't one of them."""
    words = one_by_one(words)
    if depending(words): return right_name_if(name, words, side, text)
    meant = named(words, side)
    if not meant: return name
    if reconsidered(words): return name if says(bare_name(name, side), in_line(words)) else None
    if theirs := next((one for one in meant if same(one, name, side)), None): return with_device(name, theirs, side)
    if sent < len(meant): return meant[sent]
    return name if letters(name) in letters(words) and not side.known(name, "project") else None


def without_who(tell):
    """ "If the pump is done, tell Mira to stop", as it is written to Mira."""
    found = PASSED_ON.fullmatch(re.sub(r"^ask\b", "tell", tell.text, flags=re.I))
    return f"{tell.before}{found['rest']}" if found else None


def repeated(text, words):
    """The message itself, when the text of one begins with the request to pass it on; None if it doesn't."""
    if (own := depending(text)) and len(own) == 1 and depending(words): return without_who(own[0])
    found, asked = PASSED_ON.fullmatch(text), MESSAGE.match(in_line(words))
    if asked and asked["let"] and (short := LET_THEM_KNOW.fullmatch(text)): found = short
    elif not found or not asked or letters(found["let"] or found["told"]) != letters(given(asked)): return None
    return found["rest"][0].upper() + found["rest"][1:]


def says_project(name, words, side):
    """Did the user call the agent by the project's name alone? "Tell Pear to go on" does, "Tell Pear builder to go on" doesn't."""
    asked = asked_about(words, side)
    return any(folded(one) == folded(name) for one in [*named(words, side), *([asked["name"]] if asked else [])])


def offer(name, choices):
    """The one that an unknown name was probably meant for. A project's agent isn't offered in place of another agent."""
    alike = [choice for choice in choices if OF_A_PROJECT.match(name) or PROJECT_AGENT.fullmatch(folded(name)) or not OF_A_PROJECT.match(choice["name"])]
    return closest(name, alike)


def like(name, choices):
    """Those of the near names from Build that are worth asking about."""
    return [choice for choice in choices if likeness(name, choice["name"]) >= .25]


def not_found(name, choices, what="an agent"):
    """What is said when Build knows nothing by the name."""
    return f"I can't find {what} called {name}. " + (f"Do you mean {in_speech(choices[0]['name'])}?" if len(choices) == 1 else "What is it called?")


INSTEAD = re.compile(r"(?:(?:no|sorry|oh|i mean|i meant|i said|it's|it is|its name is|the name is|called)\b ?)+(?P<name>[\w#'-]+(?: [\w#'-]+){0,4})", re.I)
NOT_A_NAME = re.compile(r"(?:never ?mind|forget|thanks|thank|don't|do|not|what|who|when|where|why|how|just|leave|stop|cancel|okay|fine|open|show|tell|ask|wait|yes)\b.*", re.I)


def instead(words, side):
    """The name in "No, Relay fixer", after one that Build doesn't know; None if the words may be about something else."""
    found = "?" not in words and INSTEAD.fullmatch(in_line(words))
    return name_in(found["name"], side) if found and not NOT_A_NAME.fullmatch(found["name"]) else None
