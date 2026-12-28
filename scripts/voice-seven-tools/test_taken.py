"""Which words of a text were used already: `python -m unittest test_taken`."""
import unittest

from taken import goes_on, new_in


class NewIn(unittest.TestCase):
    def after(self, now, used="what is new in version 1", more="don't tell mira"): self.assertEqual(new_in(f"{now} {more}".strip(), used), more)

    def test_the_used_words_as_they_were(self):
        self.after("what is new in version 1")
        self.after("what is new in version 1", more="")

    def test_the_last_one_is_longer_now(self):
        for used, now in (("in version 1", "in version 1.2"), ("for pa", "for paper"), ("what is new", "what is new?"), ("it's new", "it's newer")):
            with self.subTest(now): self.after(now, used)

    def test_they_are_joined_or_split(self):
        for used, now in (("new to day", "new today"), ("new today", "new to day"), ("ask tail bills", "ask tailbills"), ("ask plum sink", "ask plums sync")):
            with self.subTest(now): self.after(now, used)

    def test_a_number_in_other_words(self): self.after("what is new in 2", "what is new in two")

    def test_no_word_that_changes_everything_is_a_used_one(self):
        """"Do" was used. That "don't" was meant has to be heard."""
        for used, now, new in (("i do", "i don't", "don't"), ("so no", "so not", "not"), ("now", "no", "no"), ("ask way", "ask wait", "wait")):
            with self.subTest(now): self.assertEqual(new_in(f"{now} tell mira", used), f"{new} tell mira")

    def test_all_is_new_from_the_first_word_that_is_unlike_a_used_one(self):
        self.assertEqual(new_in("what is good for phoebe don't tell mira", "what is new for the bee"), "good for phoebe don't tell mira")
        self.assertEqual(new_in("don't tell mira", "what is new"), "don't tell mira")

    def test_some_are_gone(self): self.assertEqual(new_in("what is", "what is new"), "")

    def test_nothing_was_used(self): self.assertEqual(new_in("don't tell mira", ""), "don't tell mira")


class GoesOn(unittest.TestCase):
    def test_only_what_follows_the_same_words(self):
        for text, more in (("what is new don't", "don't"), ("what is new", ""), ("what is newer don't", ""), ("what was new don't", "")):
            with self.subTest(text): self.assertEqual(goes_on(text, "what is new"), more)


if __name__ == "__main__": unittest.main()
