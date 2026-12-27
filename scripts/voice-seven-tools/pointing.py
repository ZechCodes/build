"""What the user points at: "this task", "what's going on here?", and the answer to a question that is on their screen.

The words go to Build with the ID of what was open when they began to speak. A message goes to the open chat only if they said so or
were just talking about it, and an answer goes to a question only if they named it or have just heard it.
"""
import json, re, time

import whom
from build_side import letters, unknown
from dory_calls import written
from dory_memory import plain
from dory_words import wants_change
from on_screen import HERE, THIS, OnScreen, asks_status, asks_what_goes_on, asks_what_this_is
from own_words import speaks_of, theirs
from questions import BY_PLACE, Questions, picked

LATELY = 30.0   # Seconds that something which voice has said is still what the user's words are about.
WAIT = 3.0   # Seconds that Build has to say what a request is about, before it goes on without that.
NAMES = {"read": "name", "open": "name", "send_message": "agent", "create_task": "project"}
ABOUT = {("send_message", "agent"), ("create_task", "task"), ("submit_verdict", "task")}   # What a call is about, though its result has no ID.
WHO = {"agent": "Which agent do you mean?", "task": "Which task do you mean?", "workspace": "Which workspace do you mean?", "project": "Which project do you mean?"}
NOT_SAID_WHO = plain({"error": "not_asked", "hint": "Nothing was sent, because the user did not say who it is for. That its chat is open does not mean that. Ask them who they mean."})
CUT = plain({"error": "request_cut_short", "hint": "Nothing was answered, because you have only been given a part of that question. Read it first, tell the user what it asks, then wait for their answer."})

# "Get Mira to hurry up" asks for a message as "tell" does.
PASS_ON = re.compile(r"(?:^|[,.!?;]|\b(?:please|and|then|can you|could you|to|just))\W*(?:get|have|remind|inform|notify|warn|ping|text|write|pass|forward|relay(?= (?:this|that|it|to|my|the)\b)|reply|respond|repeat) \w", re.I)
NOT_THEIR_WORDS = plain({"error": "not_asked", "hint": "Nothing was sent, because the user did not say that. Never make up a message or an answer for them. Ask what they want, in one short question."})


def not_answered(question):
    asked = {"question": question.text, "options": question.options, "from": question.by}
    return plain({"error": "request_not_heard", "hint": "Nothing was answered, because the user may not mean this question. Ask it in your own words, with its options, then wait for their answer.", **asked})


class Pointing:
    """The part of a conversation that knows the screen."""

    def begin_pointing(self):
        self.screen, self.questions, self.looked = OnScreen(self.line.call, self.note), Questions(), False
        self.read_before = set()

    def look(self):
        """At the first words of a request, so that it is known when they end."""
        self.looked = True
        if not self.screen.possible: return
        if self.screen.fetching: self.screen.fetching.cancel()
        self.screen.fetching = self.start(self.look_at_it())

    async def look_at_it(self):
        await self.screen.fetch()
        if self.screen.now and "list_agents" in self.offered: self.start(self.learn_names())   # Not before Build lets voice look things up, or it would ask the user.
        for question in self.screen.now.questions if self.screen.now else ():
            if question.id not in self.read_before and self.questions.is_cut(question): await self.read_whole(question)
        await self.line.release()

    async def learn_names(self):
        await self.known.fetch()
        await self.line.release()

    async def read_whole(self, question):
        """Build only gives the beginning of some questions, until each is read by itself."""
        self.read_before.add(question.id)
        whole = await self.screen.ask("read_task", {"task": question.id}) or {}
        self.questions.learn([question.row, *(whole.get("requests") or [])])

    async def show(self, r):
        """Puts what is on screen before the user's words."""
        r.said, r.just_said = (self.voice.said(), self.voice.said(last=True)) if time.monotonic() - self.voice.ended_at < LATELY else ("", "")
        r.screen = await self.screen.ready()
        if not r.screen: return
        self.side.names.update(r.screen.names)
        r.screen.questions = self.questions.show(r.screen.questions)
        self.screen.add_to(r.message, self.memory.messages)

    async def find_agent(self, r):
        """With only a task open, "this agent" is the one that has the task."""
        task = r.screen and self.is_missing(r, "agent") and r.screen.row("task")
        if not task or r.screen.unsure("agent") or not task.get("assignee"): return
        place = [f"{word} {task[key]}" for word, key in (("in", "project"), ("on", "device")) if task.get(key)]
        rows = [row for row in (await self.status_of(" ".join([task["assignee"], *place])) or {}).get("rows") or [] if str(row.get("id")).startswith("agent-")]
        self.note("agent_of_task", found=len(rows))
        if len(rows) == 1: r.screen.rows["agent"] = rows[0]

    async def status_of(self, name):
        """What Build says of one thing; None if it doesn't answer in time."""
        answer = await self.line.call("status", json.dumps({"name": name}), WAIT) if "status" in self.offered else None
        return None if not answer or unknown(answer) else answer

    # Without asking Dory
    def about_screen(self, r):
        return self.one_of_the_list(r) or self.answer_heard(r) or r.screen and (self.describe(r) or self.read_shown(r) or self.not_shown(r))

    def describe(self, r):
        nothing = asks_what_goes_on(r.text) and not r.screen.in_front()
        return self.say_itself(r, r.screen.described()) if nothing or asks_what_this_is(r.text) else None

    def one_of_the_list(self, r):
        """ "The first one" after several waiting questions were listed picks a question, not an answer. It is read out, so that they can answer it."""
        last = [call.outcome for call in self.memory.calls if call.request is not r and call.outcome and self.just_before(call)] if r.said else []
        listed = [self.questions.known[row["id"]] for found in last for row in found.get("rows") or [] if row.get("id") in self.questions.known]
        question, meant = picked(r.text, listed), self.meant_question(r)
        if not question or meant and not BY_PLACE.search(r.text.lower()): return None
        self.note("one_of_a_list", listed=len(listed))
        return self.say_itself(r, question.aloud())

    def meant_question(self, r): return self.questions.meant(r.text, r.just_said) or self.questions.meant(r.text, r.said)

    def answer_heard(self, r):
        """ "The second one" right after a question was read out, or the question named with its answer."""
        question = self.meant_question(r)
        option = question and question.may_be_answered(r.said) and question.chosen(r.text)
        if not question and (question := self.questions.may_be_meant(r.text, r.said)): return self.say_itself(r, question.aloud())
        if not option or question.choose != "one": return None
        self.note("option", options=len(question.options))
        return self.call_for(r, written("answer_request", {"name": question.by, "answer": option}), {"name": question.id, "answer": option})

    def read_shown(self, r):
        what, phrase = whom.question_about(r.text)
        if asks_what_goes_on(r.text): kind, what = r.screen.in_front(), "status"
        elif asks_status(r.text): kind, what = r.screen.meant(r.text), "status"
        else: kind = what and THIS.fullmatch(phrase) and r.screen.meant(phrase)
        row = kind and r.screen.row(kind)
        return self.call_for(r, written("read", {"name": row["name"], "what": what}), {"name": row["id"], "what": what}) if row else None

    def not_shown(self, r):
        """They point at something that isn't open or that changed as they spoke, and can't mean something that was just spoken of."""
        kind = r.screen.meant(r.text)
        if not self.is_missing(r, kind): return None
        self.note("not_on_screen", unsure=r.screen.unsure(kind))
        return self.say_itself(r, f"{'The screen changed while you were talking.' if r.screen.unsure(kind) else f'I see no {kind} open on your screen.'} {WHO[kind]}")

    def is_missing(self, r, kind):
        if not kind or r.screen.meant(r.text) != kind or r.screen.row(kind): return False
        return r.screen.unsure(kind) or not (r.screen.kind_is_shown(kind) or self.just_spoken_of(r, kind))

    def just_spoken_of(self, r, kind):
        """Was the request before this one about something of that kind?"""
        last = next((call for call in reversed(self.memory.calls) if call.request is not r), None)
        if not r.said or not last or not self.just_before(last): return False
        return (last.name, kind) in ABOUT or f'"{kind}-' in json.dumps([last.arguments, last.outcome])

    # What Dory wrote
    def shown_names(self, r):
        """Who "Tell this agent to run the tests" is for."""
        told = whom.given(whom.MESSAGE.match(whom.in_line(r.text)))
        row = r.screen and told and THIS.fullmatch(told) and r.screen.meant(told) == "agent" and r.screen.row("agent")
        return [row["name"]] if row else []

    def by_place(self, r, call):
        """A list is limited to what is open only if the user said so, or was just talking about it."""
        place = str((call.arguments or {}).get("place", ""))
        if call.name != "search" or not r.screen or not place or r.screen.points_at_place(r.text): return
        last = next((one for one in reversed(self.memory.calls) if one.request is not r), None)
        spoken = f"{r.text} {r.before} {r.said} {json.dumps(last.arguments) if last and self.just_before(last) else ''}"
        if r.screen.is_place(place) and not whom.shares_a_word(place, spoken):
            self.note("not_limited", what="place")
            call.arguments = {key: value for key, value in call.arguments.items() if key != "place"}

    def by_screen(self, r, call):
        """What the user points at goes by its ID, whatever Dory calls it."""
        key = NAMES.get(call.name)
        if not r.screen or not key or call.instead: return
        name, pointed = str(call.arguments.get(key, "")), r.screen.meant(r.text)
        kind = r.screen.meant(name) or pointed or (r.screen.in_front() if name else None)
        row = kind and r.screen.row(kind)
        is_it = bool(HERE.fullmatch(name) or THIS.fullmatch(name)) or bool(row) and letters(name) == letters(row["name"])
        if row and is_it and (pointed == kind or not name or HERE.fullmatch(name) or THIS.fullmatch(name)):
            if call.name == "send_message" and not str(row["id"]).startswith("agent-"): return
            call.arguments = {**call.arguments, key: row["id"]}
        if call.name == "send_message" and not pointed and self.only_open(r, name): call.instead = NOT_SAID_WHO

    def only_open(self, r, name):
        """Is the agent only the one whose chat is open, and nobody that has been spoken of?"""
        row = r.screen.rows.get("agent")
        if not row or not (HERE.fullmatch(name) or THIS.fullmatch(name) or letters(row["name"]) in letters(name)): return False
        if whom.named(r.text, self.side): return False
        spoken = f"{r.text} {r.before} {r.said}"
        return not whom.says(row["name"], spoken) and not self.just_sent_or_read(r, row)

    def just_sent_or_read(self, r, row):
        """Was the request before this one about that agent?"""
        last = next((call for call in reversed(self.memory.calls) if call.request is not r), None)
        name = last and self.just_before(last) and str((last.arguments or {}).get(NAMES.get(last.name), ""))
        return bool(name) and (name == row["id"] or letters(row["name"]) in letters(name))

    def by_question(self, r, call):
        """An answer is the user's only if they clearly mean that question."""
        if call.name != "answer_request" or call.instead: return
        name = str(call.arguments.get("name", ""))
        written_for, meant = self.questions.called(name), self.meant_question(r)
        if not written_for and not meant: return   # Voice wasn't given it, so Build will refuse the answer.
        question = meant if written_for in (None, meant) else None
        asked = meant or written_for
        answer = str(call.arguments.get("answer", ""))
        answer = question and (question.chosen(r.text) or theirs(answer, r.text) and (question.option(answer) or answer))
        if asked.cut: call.instead = CUT
        elif not answer or not question.may_be_answered(r.said): call.instead, r.to_ask = not_answered(asked), asked
        else: call.arguments = {"name": question.id, "answer": answer}
        self.note("answer", meant=bool(question), cut=bool(question and question.cut))

    def by_words(self, r, call):
        """A message is only sent if the user asked for one, said what is in it, or agreed to what voice offered."""
        text = str(call.arguments.get("message", ""))
        if call.name != "send_message" or call.instead or wants_change(r.text) or PASS_ON.search(r.text) or self.is_theirs(r, text) and self.is_message(r, call): return
        question = next((one for one in self.questions.known.values() if one.was_read(text)), None)
        call.instead, r.to_ask = not_answered(question) if question else NOT_THEIR_WORDS, question
        self.note("not_their_words", question=bool(question))

    def is_message(self, r, call):
        """Once voice hasn't understood something, what comes from a TV isn't a message unless it says who for, or voice asked for one."""
        return r.clear or r.answers or not self.unclear.asked or letters(str(call.arguments.get("agent", ""))) in letters(r.text)

    def is_theirs(self, r, text):
        """What they asked to be sent before may be sent again. In an answer, "them" and "it" may stand for what the conversation is about."""
        sent = [one for one in self.memory.calls if one.name == "send_message" and one.request is not r and one.outcome and "error" not in one.outcome]
        if any(one.arguments.get("message") == text for one in sent): return True
        if not r.answers: return theirs(text, r.text)
        return theirs(text, f"{r.text} {r.before}") or speaks_of(text, r.text) and theirs(text, f"{r.text} {r.before} {r.said}")

    def ask_first(self, r, reply, calls):
        """The user may not mean the question that Dory was going to answer. It is read out, so that their next words can."""
        if not r.to_ask or len(calls) != 1: return False
        self.memory.news()
        if not r.to_ask.was_read(" ".join(saying.text for saying in reply.sayings)): self.say_itself(r, r.to_ask.aloud())
        return True

    def answers_question(self, call): return call.name == "answer_request" and (call.arguments or {}).get("name") in self.questions.known
