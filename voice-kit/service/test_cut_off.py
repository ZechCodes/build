import unittest

from cut_off import begins_anew, cut_off

AGENTS = ["Shop builder", "Mira", "Billing"]
CUT = """tell Shop builder to|Tell Shop builder|ask Mira|tell them|please tell Mira that|tell Mira to um|Tell Billing to|let Mira know|ask Shop builder if
send a message to Mira saying|send Mira a message that|what is Mira doing and tell her to|open the|show me my|what are the tasks and|open Mira or|create a task to|file a task called
tell Mira to run the|tell Mira to work with|I want to|I need to|send it to|read the task from|what tasks are in the|tell Mira that I'm|open a|look at every|tell Mira that I'm going to|tell Shop builder and Mira that|tell the agent of the project on Goblin to"""
WHOLE = """tell Shop builder to run the tests|What's Mira working on?|what is it for|who is it assigned to|which agent is Mira talking to|open the agent I was talking to|the one I sent it to
open the task I was working with|no wait, don't|never mind|go on|turn it on|log in|plan A|open option a|yes|Mira|the first one|what's that|open that|tell me|send a message to Mira
tell Mira thanks|tell Garden Gate|what should I do about it|read it to me|the page I asked for|what is Shop builder up to|is it done|stop|what's he waiting for|tell Mira that's fine|open the one you came from
also tell them that the voice is a lot clearer than it was this morning, so thanks for that|tell Mira it's great and thank you for that|ask Mira what they mean by that|tell them thanks for that|tell Mira sorry about that"""


class CutOff(unittest.TestCase):
    def all_of(self, lines, expected):
        for words in lines.replace("\n", "|").split("|"):
            with self.subTest(words): self.assertEqual(cut_off(words, AGENTS), expected)

    def test_words_that_end_in_the_middle_of_a_phrase_or_lack_the_message_are_cut_off(self): self.all_of(CUT, True)

    def test_what_comes_after_a_pause_may_be_the_rest_or_begin_again(self):
        for before, words, anew in (("Tell Paper Mill to run the", "tests", False), ("Tell Paper Mill to", "open the page", False), ("Ask Ann", "what it is doing", False),
                                    ("Tell Ann that the", "is down", False), ("Tell Ann to", "stop the build", False), ("Open the", "project page, please", False),
                                    ("Tell Paper Mill to run the", "Tell Paper Mill to run the tests", True), ("Tell Ann to", "What's waiting on me?", True),
                                    ("Tell Ann to", "Is it done?", True), ("Tell Ann to", "Never mind.", True), ("Tell Ann to", "Stop.", True), ("Tell Ann to", "No, tell Bob", True)):
            with self.subTest(words): self.assertEqual(begins_anew(before, words), anew)

    def test_anything_else_is_a_request(self): self.all_of(WHOLE, False)


if __name__ == "__main__": unittest.main()
