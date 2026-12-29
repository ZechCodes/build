import unittest

from dory_calls import Pieces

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


if __name__ == "__main__": unittest.main()
