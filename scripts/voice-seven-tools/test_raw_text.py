import json, unittest

import raw_text
from dory_calls import Pieces
from stand_ins import Conversation

FACTS = '{"status":"queued","sent_to":{"agent":"Paper Mill","device":"Workshop"}}'
MADE_UP = f"[Result of send: The message was sent. {FACTS}]"
IN_TAGS = "<tool_call> <function=read> <parameter=name> Docs writer </parameter> <parameter=what> status </parameter> </function> </tool_call>"
READ = 'read("Paper Mill", "status")'


def pieces(text, size=1):
    """What is made of a reply that comes a few letters at a time."""
    taken, found = Pieces(), []
    for at in range(0, len(text), size): found += taken.add(text[at:at + size])
    return [(kind, piece if kind != "raw" else "") for kind, piece in [*found, *taken.last()]]


class InPieces(unittest.TestCase):
    def same(self, text, expected):
        for size in (1, 3, 7, 1000):
            with self.subTest(text, size=size): self.assertEqual(pieces(text, size), expected)

    def test_a_call_with_marks_around_it_still_counts(self):
        for text in (f"<tool_call>{READ}</tool_call>", f"<tool_call> <tool_call>\n{READ}", f"<tool_call>\n{READ}\n</tool_call>", f"<think></think>\n{READ}<|im_end|>"):
            self.same(text, [("call", READ)])

    def test_the_words_around_a_mark_are_said(self):
        self.same("I'll start with Paper Mill.</think>", [("sentence", "I'll start with Paper Mill.")])
        self.same(f"I'll look. <tool_call>{READ}</tool_call>\nJust a moment.", [("sentence", "I'll look."), ("call", READ), ("sentence", "Just a moment.")])

    def test_a_made_up_result_is_raw(self):
        self.same(MADE_UP, [("raw", "")])
        self.same(FACTS, [("raw", "")])
        self.same(f"The message was sent. {FACTS}", [("sentence", "The message was sent."), ("raw", "")])
        self.same(f"{READ}\n{MADE_UP}\nIt is idle.", [("call", READ), ("raw", ""), ("sentence", "It is idle.")])
        self.same("[The user has moved on.]", [("raw", "")])

    def test_a_made_up_result_in_the_middle_of_a_line(self):
        self.same(f"Let me see {FACTS}\nIt is idle.", [("sentence", "Let me see"), ("raw", ""), ("sentence", "It is idle.")])

    def test_what_may_be_raw_isnt_yet_a_sentence(self):
        for text, is_one in {"[Result of send: it": False, '{"status": "queued", "sent': False, "<function=read> <parameter=name> Docs": False, "It is idle": True}.items():
            taken = Pieces()
            self.assertEqual((list(taken.add(text)), taken.is_sentence()), ([], is_one), text)

    def test_a_call_in_tags_is_raw_as_a_whole(self):
        self.same(IN_TAGS, [("raw", "")])
        self.same(IN_TAGS.replace(" <", "\n<") + "\nOne moment.", [("raw", ""), ("sentence", "One moment.")])
        self.same("<function=read> <parameter=name> Docs writer", [("raw", "")])

    def test_ordinary_words_stay(self):
        for text in ("It is working.", "Paper Mill [the old one] is idle.", "[Bug] The login fails is in progress.", "2 < 3 is true.", 'The task is called "Fix {name}".', "I have <b>two</b> of them."):
            with self.subTest(text): self.assertEqual(" ".join(piece for kind, piece in pieces(text) if kind == "sentence"), text)

    def test_what_a_message_says_stays_whole(self):
        call = 'send("Paper Mill", "Answer with {\\"ok\\": 1} and no <think> marks.")'
        self.same(call, [("call", call)])


class InOneText(unittest.TestCase):
    def test_what_is_left(self):
        for text, left in {f"It was sent. {FACTS}": "It was sent.", MADE_UP: "", IN_TAGS: "", "I'm looking.</think>": "I'm looking.", "It is idle.": "It is idle."}.items():
            self.assertEqual(raw_text.readable(text), left)


class InAConversation(Conversation):
    def nothing_raw(self):
        spoken = " ".join(self.helpers.spoken)
        for bit in ("{", "}", "<", ">", "Result of", "queued", "parameter", "toolcall"): self.assertNotIn(bit, spoken)
        return self.helpers.spoken

    async def test_dory_writes_it_again_when_nothing_was_left(self):
        self.replies |= {"What is": [IN_TAGS], "could not be read": "Paper Mill is working."}
        await self.ask("What is going on with the paper?")
        self.assertEqual(self.nothing_raw(), ["Paper Mill is working."])
        self.assertEqual((self.facts("corrected"), self.facts("raw_text")), ([{"why": "raw"}], [{"times": 1}]))
        self.assertNotIn("parameter", self.remembered())

    async def test_it_never_ends_in_silence(self):
        self.replies |= {"What is": IN_TAGS, "could not be read": MADE_UP}
        await self.ask("What is going on with the paper?")
        self.assertEqual(len(self.nothing_raw()), 1)

    async def test_what_dory_calls_say_with(self):
        self.replies |= {"What is": f"say({json.dumps('It works. ' + FACTS)})", "Result of say": "Anything else?"}
        await self.ask("What is going on with the paper?")
        self.assertEqual(self.nothing_raw()[0], "It works.")

    async def test_while_the_user_waits(self):
        self.helpers.says_aside, self.takes = f"I'm on it {FACTS}.", .7
        self.replies |= {"What is": READ, "Result of read": "It is working."}
        await self.ask("What is going on with the paper?")
        self.assertEqual(self.nothing_raw(), ["One moment.", "It is working."])


if __name__ == "__main__": unittest.main()
