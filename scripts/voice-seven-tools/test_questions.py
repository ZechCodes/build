"""Whether what the user said answers a question on screen. All names are made up."""
import unittest

from questions import Question, Questions, picked, short

RETRY = {"id": "request-1", "asked_by": "Paper Mill", "about": "#42 Retry uploads", "request": "How often should a failed upload be retried?", "options": ["Three times", "Five times"], "choose": "one"}
MERGE = {"id": "request-2", "asked_by": "Shop builder", "about": "#7 New basket", "request": "Should I merge the basket change into main now?"}
READ_OUT = "Paper Mill asks how often a failed upload should be retried: three times or five times?"


class QuestionsTest(unittest.TestCase):
    def setUp(self):
        self.questions = Questions()
        self.questions.show([Question(RETRY), Question(MERGE)])

    def meant(self, words, said=""):
        found = self.questions.meant(words, said)
        return found and found.id

    def test_a_question_that_was_just_read_out_is_answered(self):
        for words in ("The second one.", "Three times.", "Yes.", "Tell it to use the first option."):
            self.assertEqual(self.meant(words, READ_OUT), "request-1", words)

    def test_a_bare_answer_to_anything_else_is_not_for_a_question(self):
        for said in ("", "I've opened Pear.", "Do you want me to open the project?", "Paper Mill has a question.",
                     f"{READ_OUT} Shall I open the Pear project?"):
            for words in ("Yes.", "The second one.", "Okay, do it."): self.assertIsNone(self.meant(words, said), (words, said))

    def test_an_offer_to_answer_still_belongs_to_the_question(self):
        self.assertEqual(self.meant("Three times.", "Paper Mill asks how often a failed upload should be retried. What should I answer?"), "request-1")

    def test_a_question_is_named_by_who_asks_or_what_it_is_about(self):
        for words in ("Answer Shop builder's question with yes.", "Answer the question about the new basket with yes.", "My answer for task 7 is yes."):
            self.assertEqual(self.meant(words), "request-2", words)

    def test_a_question_is_named_by_words_of_its_own(self):
        for words in ("Answer the question about failed uploads with five times.", "The answer to the question about the upload is three times."):
            self.assertEqual(self.meant(words), "request-1", words)
        self.assertEqual(self.questions.called("How often should a failed upload be retried?").id, "request-1")

    def test_a_message_to_who_asks_is_no_answer(self): self.assertIsNone(self.meant("Tell Shop builder yes."))

    def test_a_named_question_counts_and_not_the_one_just_heard(self): self.assertEqual(self.meant("Answer Shop builder's question with yes.", READ_OUT), "request-2")

    def test_the_question_is_the_only_one_on_screen(self):
        self.assertIsNone(self.meant("Answer that question with yes."))
        self.questions.show([Question(MERGE)])
        self.assertEqual(self.meant("Answer that question with yes."), "request-2")
        self.assertIsNone(self.meant("Yes."))
        self.assertIsNone(self.meant("Answer the question about the invoices with yes."))

    def test_after_two_were_read_out_it_has_to_be_named(self):
        self.assertIsNone(self.meant("Yes.", f"{READ_OUT} And Shop builder asks: should I merge the basket change into main now?"))

    def test_dory_may_call_it_by_who_asks_its_task_or_number(self):
        for name in ("Paper Mill", "paper mill", "#42", "42", "Retry uploads", "request-1"): self.assertEqual(self.questions.called(name).id, "request-1", name)
        self.assertIsNone(self.questions.called("Relay fixer"))

    def test_of_two_from_one_agent_build_says_which(self):
        self.questions.show([Question(RETRY), Question({**MERGE, "asked_by": "Paper Mill"})])
        self.assertIsNone(self.questions.called("Paper Mill"))

    def test_options_are_given_as_they_are_written(self):
        question = Question(RETRY)
        for words, option in {"The second one.": "Five times", "Tell it to use the first option.": "Three times", "Option two, please.": "Five times", "three times": "Three times",
                              "The last one.": "Five times", "Let's go with five times.": "Five times", "The third one.": None, "Yes.": None, "What is the second one?": None,
                              "Not the first one.": None, "The first one or the second one.": None, "Open the second one.": None}.items():
            self.assertEqual(question.option(words), option, words)
        self.assertIsNone(Question(MERGE).option("The first one."))

    def test_part_of_an_option_is_enough_if_only_one_has_it(self):
        logo = Question({**RETRY, "options": ["The blue logo", "The green logo"]})
        for words, option in {"Green.": "The green logo", "I'd go with blue, please.": "The blue logo", "The logo.": None, "Not green.": None, "Blue or green?": None, "Please.": None}.items():
            self.assertEqual(logo.option(words), option, words)

    def test_a_question_read_out_names_its_options(self):
        self.assertEqual(Question(RETRY).aloud(), "Paper Mill asks: How often should a failed upload be retried? The options are: Three times; Five times. What should I answer?")

    def test_the_answer_comes_after_the_question(self):
        question = Question(RETRY)
        for words, option in {"Answer the question about failed uploads with five times.": "Five times", "Okay, answer Paper Mill's question with the first option.": "Three times",
                              "My answer to the question about uploads is three.": "Three times", "What's the question about uploads with five times?": None,
                              "Answer the question about uploads.": None, "Answer the question about uploads with not three.": None}.items():
            self.assertEqual(question.chosen(words), option, words)

    def test_a_question_that_dory_was_given_in_part_is_cut(self):
        self.assertFalse(Question(RETRY).cut)
        self.assertTrue(Question({**RETRY, "request_cut": True}).cut)
        for long in (Question({**RETRY, "request": "word " * 100}), Question({**RETRY, "options": ["word " * 30]})):
            self.assertEqual((long.cut, long.may_be_answered("")), (False, False))
            self.assertTrue(long.may_be_answered(long.aloud()))

    def test_what_was_read_in_full_is_not_forgotten(self):
        cut = {**MERGE, "request_cut": True, "request": "Should I"}
        self.questions = Questions()
        self.questions.learn([cut])
        self.assertTrue(self.questions.called("Shop builder").cut)
        self.questions.learn([MERGE, {"id": "agent-1", "name": "No question"}, "odd"])
        self.assertFalse(self.questions.called("Shop builder").cut)
        self.questions.show([Question(cut)])
        self.assertFalse(self.questions.called("Shop builder").cut)

    def test_after_a_list_the_user_picks_a_question_by_place_or_by_its_words(self):
        listed = [Question(RETRY), Question(MERGE)]
        for words, said in (("The first one.", "request-1"), ("Okay, the second one.", "request-2"), ("What about the last one?", "request-2"), ("The one about the basket.", "request-2"),
                            ("Shop builder's.", "request-2"), ("Tell me more about the upload.", "request-1"), ("Three times.", "request-1"),
                            ("Yes.", None), ("The third one.", None), ("Open the first one.", None), ("What's the weather?", None), ("The main question.", "request-2")):
            found = picked(words, listed)
            self.assertEqual(found and found.id, said, words)
        self.assertIsNone(picked("The first one.", listed[:1]))

    def test_yes_and_no_answer_a_question_without_options(self):
        merge = Question(MERGE)
        self.assertEqual([merge.chosen(words) for words in ("Yes.", "No, thanks.", "Yes, but wait for the tests.", "Maybe.")], ["Yes", "No", None, None])

    def test_rows_of_the_older_app(self):
        question = Question({"id": "request-3", "name": "Retry uploads", "number": 42, "request": "Now?", "options": ["Yes", "No"]})
        self.assertTrue(question.is_called("#42") and question.is_called("Retry uploads"))
        self.assertEqual(question.option("Yes."), "Yes")
        self.assertFalse(question.is_named("Answer an agent's question."))
        self.assertEqual(question.aloud(), "An agent asks: Now? What should I answer?")

    def test_short(self): self.assertEqual((short("one two", 7), short("one two three", 8)), ("one two", "one two…"))


if __name__ == "__main__": unittest.main()
