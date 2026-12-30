"""Profiles: `python -m unittest test_prompts`."""
import copy, hashlib, json, unittest

import prompts as P
from v1_plain import Plain

FILE = json.loads((P.HERE / "profiles/plain.json").read_text())


def changed(change=lambda file: None, **sections):
    """The built-in profile, with something else in it."""
    file = {**copy.deepcopy(FILE), **sections}
    change(file)
    return file


def read(file): return P.read("mine", json.dumps(file).encode())


def text_of(file, section, id):
    return next(one for one in file[section] if one.get("id", one.get("name")) == id)


class BuiltInTest(unittest.TestCase):
    def test_it_has_every_text_and_no_other(self):
        tools = {name: arguments for name, arguments in P.TOOLS.items() if name != "say"}   # Dory just speaks.
        self.assertEqual([(one["name"], one["arguments"]) for one in FILE["tools"]], list(tools.items()))
        self.assertEqual({one["id"] for one in FILE["notes"]}, set(P.NOTES))

    def test_the_hash_is_that_of_the_file(self):
        self.assertEqual(P.PLAIN.hash, hashlib.sha256((P.HERE / "profiles/plain.json").read_bytes()).hexdigest())

    def test_plain_renders_assignment_and_v1_uses_its_own_tool_rules(self):
        self.assertIn("\n- assign(task, agent): ", P.PLAIN.rules)
        self.assertIn('assign("#31", "Night owl")', P.PLAIN.rules)
        v1 = Plain(None, P.PLAIN, [{"name": "get_context"}])
        self.assertIn("get_context()", v1.rules)
        self.assertNotIn("assign(", v1.rules)
        self.assertEqual(v1.memory.to_send(), [{"role": "system", "content": v1.rules}])

    def test_it_is_short_enough(self): P.PLAIN.counted(None)


class ReadTest(unittest.TestCase):
    def test_a_changed_text_is_what_dory_is_told(self):
        def change(file):
            text_of(file, "prompt", "how-to-talk")["text"] += "\n- End every answer with \"over\"."
            text_of(file, "tools", "open")["description"] = "show it."
            text_of(file, "notes", "unheard")["text"] = "Call it."
            file["examples"] = [{"user": "hello", "agent": "Hello, over."}]
        it = read(changed(change))
        self.assertIn('- End every answer with "over".\n\nHow Build is arranged\n', it.rules)
        self.assertIn("\n- open(name, kind): show it.\n", it.rules)
        self.assertEqual(it.note("unheard"), "[Call it.]")
        self.assertEqual(it.shown, [{"role": "user", "content": "hello"}, {"role": "assistant", "content": "Hello, over."}])

    def test_sections_are_joined_in_their_order_and_the_tools_go_where_their_entry_is(self):
        it = read(changed(prompt=[{"id": "tools", "title": "", "text": ""}, {"id": "a", "title": "Talk", "text": "Be brief."}, {"id": "b", "title": "", "text": "Be kind."}]))
        self.assertTrue(it.rules.startswith("- search(kind, "))
        self.assertTrue(it.rules.endswith("\n\nTalk\nBe brief.\n\nBe kind.\n\n"))

    def test_two_neighbours_with_the_same_description_share_a_line(self):
        self.assertIn("\n- approve(task) and reject(task): give", P.PLAIN.rules)
        it = read(changed(lambda file: text_of(file, "tools", "reject").update(description="turn it down.")))
        self.assertIn("\n- approve(task): give the user's verdict on a task's review.\n- reject(task): turn it down.\n", it.rules)

    def test_a_tool_or_note_that_a_profile_lacks_is_the_built_in_one(self):
        it = read(changed(lambda file: (file["tools"].pop(0), file["notes"].pop(0))))
        self.assertEqual(it.rules, P.PLAIN.rules)
        self.assertEqual(it.note("working", seconds=2), P.PLAIN.note("working", seconds=2))

    def test_an_older_profile_inherits_assignment_and_approval_notes(self):
        def older(file):
            file["tools"] = [one for one in file["tools"] if one["name"] != "assign"]
            file["notes"] = [one for one in file["notes"] if one["id"] not in ("working-approval", "working-unsure")]
        it = read(changed(older))
        self.assertIn("\n- assign(task, agent): ", it.rules)
        self.assertEqual(it.added("working-approval"), P.PLAIN.added("working-approval"))
        self.assertEqual(it.added("working-unsure"), P.PLAIN.added("working-unsure"))
        self.assertIn("until they approve it", it.added("working-approval"))
        self.assertIn("may have to approve it", it.added("working-unsure"))

    def test_tools_and_notes_that_the_program_does_not_know_are_ignored_and_so_are_other_arguments(self):
        def change(file):
            file["tools"].append({"name": "delete", "arguments": "all", "description": "delete everything."})
            file["notes"].append({"id": "other", "title": "", "text": "Other."})
            text_of(file, "tools", "send")["arguments"] = "everyone"
        self.assertEqual(read(changed(change)).rules, P.PLAIN.rules)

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
        self.refused(changed(lambda file: text_of(file, "notes", "unheard").update(text=" ")), '"unheard"')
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
        self.assertEqual(P.PLAIN.counted(P.MOST_TOKENS).tokens, P.MOST_TOKENS)
        with self.assertRaises(P.Broken) as caught: P.PLAIN.counted(5234)
        self.assertEqual(str(caught.exception), "The chosen profile is too long: it has about 5,300 tokens, and 4,000 is the most.")

    def test_without_a_count_it_is_estimated_and_not_told(self):
        self.assertIsNone(P.PLAIN.counted(None).tokens)
        with self.assertRaises(P.Broken): read(changed(lambda file: file["prompt"][1].update(text="word " * 3000))).counted(None)

    def test_a_longer_prompt_leaves_less_room_for_the_conversation_and_always_enough(self):
        self.assertEqual(P.PLAIN.counted(2352).room, 16_000)
        longest = P.PLAIN.counted(P.MOST_TOKENS).room
        self.assertTrue(8_000 < longest < 16_000)


if __name__ == "__main__": unittest.main()
