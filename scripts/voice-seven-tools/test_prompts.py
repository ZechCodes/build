"""Profiles: `python -m unittest test_prompts`."""
import copy, hashlib, json, unittest

import prompts as P

FILE = json.loads((P.HERE / "profiles/standard.json").read_text())
# What Dory was given before there were profiles. If you change Standard on purpose, put the new hash here.
AS_BEFORE = "b5d8e356f77dbbffc54270d2ca0ca7c8b7035e6f8ebee9ed496d8f05975d1a6a"
EVERY_NOTE = [
    ("working", {"seconds": 3}), ("promised", {}), ("unsent", {}), ("claimed", {}), ("unopened", {}), ("gave-up", {}), ("asked-for-id", {}),
    ("update", {"update": "Pear is done."}), ("interrupted", {"last": "the tests pass"}), ("unheard", {}), ("while-working", {"aside": "I'm looking."}), ("started", {"called": "search"})]


def changed(change=lambda file: None, **sections):
    """Standard, with something else in it."""
    file = {**copy.deepcopy(FILE), **sections}
    change(file)
    return file


def read(file): return P.read("mine", json.dumps(file).encode())


def text_of(file, section, id):
    return next(one for one in file[section] if one.get("id", one.get("name")) == id)


class StandardTest(unittest.TestCase):
    def test_dory_is_given_exactly_what_it_was_before_there_were_profiles(self):
        it, notes = P.STANDARD, [P.STANDARD.note(id, **words) for id, words in EVERY_NOTE]
        notes.insert(1, it.note("working", more=it.added("working-approval"), seconds=3))
        given = [it.rules, *(f"{m['role']}: {m['content']}" for m in it.shown), *notes, f"[Result of read: {{}}{it.added('moved-on')}]"]
        self.assertEqual(hashlib.sha256("\0".join(given).encode()).hexdigest(), AS_BEFORE)

    def test_it_has_every_text_and_no_other(self):
        tools = {name: arguments for name, arguments in P.TOOLS.items() if name != "set_status"}   # Only the plain mode has it.
        self.assertEqual([(one["name"], one["arguments"]) for one in FILE["tools"]], list(tools.items()))
        self.assertEqual({one["id"] for one in FILE["notes"]}, set(P.NOTES))

    def test_the_hash_is_that_of_the_file(self):
        self.assertEqual(P.STANDARD.hash, hashlib.sha256((P.HERE / "profiles/standard.json").read_bytes()).hexdigest())


class PlainTest(unittest.TestCase):
    """The profile of the mode in which Dory decides by itself."""
    def test_it_has_its_own_tools(self):
        self.assertIn("\n- set_status(task, status): ", P.PLAIN.rules)
        self.assertNotIn("\n- say(", P.PLAIN.rules)
        self.assertNotIn("set_status", P.STANDARD.rules)

    def test_a_profile_from_the_folder_gets_what_it_lacks_from_the_one_of_the_mode(self):
        file = json.loads((P.HERE / "profiles/plain.json").read_text())
        file["tools"] = [one for one in file["tools"] if one["name"] != "set_status"]
        self.assertEqual(P.read("mine", json.dumps(file).encode(), P.PLAIN).rules, P.PLAIN.rules)

    def test_it_is_short_enough(self): P.PLAIN.counted(None)


class ReadTest(unittest.TestCase):
    def test_a_changed_text_is_what_dory_is_told(self):
        def change(file):
            text_of(file, "prompt", "how-to-talk")["text"] += "\n- End every answer with \"over\"."
            text_of(file, "tools", "open")["description"] = "show it."
            text_of(file, "notes", "promised")["text"] = "Call it."
            file["examples"] = [{"user": "hello", "agent": "Hello, over."}]
        it = read(changed(change))
        self.assertIn('- End every answer with "over".\n\nHow Build is arranged\n', it.rules)
        self.assertIn("\n- open(name, kind): show it.\n", it.rules)
        self.assertEqual(it.note("promised"), "[Call it.]")
        self.assertEqual(it.shown, [{"role": "user", "content": "hello"}, {"role": "assistant", "content": "Hello, over."}])

    def test_sections_are_joined_in_their_order_and_the_tools_go_where_their_entry_is(self):
        it = read(changed(prompt=[{"id": "tools", "title": "", "text": ""}, {"id": "a", "title": "Talk", "text": "Be brief."}, {"id": "b", "title": "", "text": "Be kind."}]))
        self.assertTrue(it.rules.startswith("- search(kind, "))
        self.assertTrue(it.rules.endswith("never that something is done.\n\nTalk\nBe brief.\n\nBe kind.\n\n"))

    def test_two_neighbours_with_the_same_description_share_a_line(self):
        self.assertIn("\n- approve(task) and reject(task): give", P.STANDARD.rules)
        it = read(changed(lambda file: text_of(file, "tools", "reject").update(description="turn it down.")))
        self.assertIn("\n- approve(task): give the user's verdict on a task's review.\n- reject(task): turn it down.\n", it.rules)

    def test_a_tool_or_note_that_a_profile_lacks_is_the_one_from_standard(self):
        it = read(changed(lambda file: (file["tools"].pop(0), file["notes"].pop(0))))
        self.assertEqual(it.rules, P.STANDARD.rules)
        self.assertEqual(it.note("working", seconds=2), P.STANDARD.note("working", seconds=2))

    def test_tools_and_notes_that_the_program_does_not_know_are_ignored_and_so_are_other_arguments(self):
        def change(file):
            file["tools"].append({"name": "delete", "arguments": "all", "description": "delete everything."})
            file["notes"].append({"id": "other", "title": "", "text": "Other."})
            text_of(file, "tools", "send")["arguments"] = "everyone"
        self.assertEqual(read(changed(change)).rules, P.STANDARD.rules)

    def test_only_the_programs_words_are_filled_in_and_only_once(self):
        it = read(changed(lambda file: text_of(file, "notes", "update").update(text="{update} {seconds} {0} {} {update.x}")))
        self.assertEqual(it.note("update", update="{update} {heard}"), "[{update} {heard} {seconds} {0} {} {update.x}]")

    def test_what_is_added_to_a_note_may_be_empty(self):
        it = read(changed(lambda file: text_of(file, "notes", "moved-on").update(text="")))
        self.assertEqual(it.added("moved-on"), "")

    def test_there_may_be_no_examples(self): self.assertEqual(read(changed(examples=[])).shown, [])

    def test_line_ends_from_another_system_are_read_as_ours(self):
        self.assertIn("One.\nTwo.", read(changed(lambda file: file["prompt"][1].update(text="One.\r\nTwo.\n"))).rules)


class BrokenTest(unittest.TestCase):
    def refused(self, file, *words):
        data = file if isinstance(file, bytes) else json.dumps(file).encode()
        with self.assertRaises(P.Broken) as caught: P.read("mine", data)
        for word in words: self.assertIn(word, str(caught.exception))
        self.assertRegex(str(caught.exception), r"^[A-Z].*\.$")
        self.assertNotIn("\n", str(caught.exception))

    def test_a_file_that_is_no_json(self):
        self.refused(b'{\n"format": 1,\n"name": oh\n}', "JSON", "line 3")
        self.refused(b"")
        self.refused(b"\xff\xfe{}")
        self.refused(b"[" * 60_000)
        self.refused(b'{"format": ' + b"1" * 5000 + b"}")

    def test_a_file_of_another_kind(self):
        self.refused([], "profile")
        for format in (2, "1", True, None): self.refused(changed(format=format), "format")

    def test_a_section_that_is_missing_or_something_else(self):
        for section in ("prompt", "tools", "examples", "notes"):
            self.refused(changed(lambda file, section=section: file.pop(section)), section)
            for wrong in ({}, "text", [1], [{}], [{"id": 1, "name": 1, "text": 2, "title": 3}]): self.refused(changed(**{section: wrong}), section)

    def test_an_empty_prompt(self):
        self.refused(changed(prompt=[{"id": "tools", "title": "", "text": ""}, {"id": "a", "title": "Only a title", "text": " \n"}]), "empty")

    def test_the_place_for_the_tools_must_be_there_once(self):
        self.refused(changed(lambda file: file["prompt"].pop(3)), '"tools"')
        self.refused(changed(lambda file: file["prompt"].append(file["prompt"][3])), '"tools"')

    def test_a_note_without_the_word_that_it_is_for(self):
        for id, word in (("update", "update"), ("interrupted", "last"), ("while-working", "aside"), ("started", "called")):
            self.refused(changed(lambda file, id=id: text_of(file, "notes", id).update(text="Go on.")), f'"{id}"', f"{{{word}}}")

    def test_a_note_or_an_example_without_text(self):
        self.refused(changed(lambda file: text_of(file, "notes", "claimed").update(text=" ")), '"claimed"')
        self.refused(changed(examples=[{"user": "hello", "agent": ""}]), "example 1")

    def test_marks_that_the_model_takes_for_the_end_of_a_message(self):
        for mark in ("<|im_end|>", "<|im_start|>", "<think>", "</think>", "<tool_call>", "</tool_call>", "<tool_response>", "</tool_response>"):
            for section, field in (("prompt", "title"), ("prompt", "text"), ("tools", "description"), ("examples", "user"), ("examples", "agent"), ("notes", "text")):
                self.refused(changed(lambda file, section=section, field=field, mark=mark: file[section][3].update({field: f"a {mark}b"})), mark)

    def test_characters_that_are_no_text(self):
        for one in ("\0", "\x1b", "\x7f", "\ud800"): self.refused(changed(lambda file, one=one: file["prompt"][1].update(text=f"a{one}b")))
        self.refused(changed(lambda file: file["prompt"][1].update(title="Two\nlines")), "one line")

    def test_a_file_that_is_far_too_long(self): self.refused(changed(about="a" * P.MOST_BYTES), "long")


class SizeTest(unittest.TestCase):
    def test_a_profile_with_too_many_tokens_is_refused(self):
        self.assertEqual(P.STANDARD.counted(P.MOST_TOKENS).tokens, P.MOST_TOKENS)
        with self.assertRaises(P.Broken) as caught: P.STANDARD.counted(5234)
        self.assertEqual(str(caught.exception), "The chosen profile is too long: it has about 5,300 tokens, and 4,000 is the most.")

    def test_without_a_count_it_is_estimated_and_not_told(self):
        self.assertIsNone(P.STANDARD.counted(None).tokens)
        with self.assertRaises(P.Broken): read(changed(lambda file: file["prompt"][1].update(text="word " * 3000))).counted(None)

    def test_a_longer_prompt_leaves_less_room_for_the_conversation_and_always_enough(self):
        self.assertEqual(P.STANDARD.counted(2352).room, 16_000)
        self.assertEqual(P.STANDARD.room, 16_000)
        longest = P.STANDARD.counted(P.MOST_TOKENS).room
        self.assertTrue(8_000 < longest < 16_000)


class PretendTest(unittest.TestCase):
    def test_names_that_are_only_in_the_examples(self):
        for name in ("Paper Mill", "paper boat", "Garden Gnome", "garden gate", "Copper kettle", "Night owl", "Tidepool", "Foxglove", "Mira"):
            self.assertTrue(P.STANDARD.is_pretend(f"I'm asking {name}'s agent."), name)
            self.assertFalse(P.STANDARD.is_pretend(f"I'm asking {name}.", f"tell {name.lower()} to stop"), name)
        for text in ("I'm looking up the task.", "I'm asking Build.", "I'm searching for this agent.", "I'm paper milling."): self.assertFalse(P.STANDARD.is_pretend(text), text)

    def test_they_are_those_of_the_profile(self):
        it = read(changed(lambda file: file["prompt"].pop(), examples=[
            {"user": "ask blue heron", "agent": 'send("Blue heron", "Are you done?")'}, {"user": "[Result of send: sent.]", "agent": "I've asked it, and Old Tom too."},
            {"user": "who works on salt lake", "agent": 'search("agent", place="Salt Lake on Attic")'}]))
        for name in ("Blue Heron", "Old Tom", "Salt Lake"): self.assertTrue(it.is_pretend(f"I'm asking {name}."), name)
        self.assertFalse(it.is_pretend("I'm asking Paper Mill."))

    def test_an_example_that_cannot_be_read_as_a_call_is_no_problem(self):
        read(changed(examples=[{"user": "hello", "agent": 'send("Blue heron", '}, {"user": "a", "agent": "search(kind=1)"}, {"user": "a", "agent": 'read(name=["x"])'}]))


if __name__ == "__main__": unittest.main()
