"""Who "I" and "you" are in a message: `python -m unittest test_own_words`."""
import unittest

from own_words import own_words

TRY = "Can you tell the project agent that I'm going to try the new version and let them know what I find."


class OwnWords(unittest.TestCase):
    def check(self, words, text, right): self.assertEqual(own_words(text, words), right)

    def test_the_user_stays_i(self):
        self.check("Let Mira know that I had to say everything twice.", "You had to say everything twice.", "I had to say everything twice.")
        self.check("Tell Mira that the sound stops when I walk around my house.", "The sound stops when you walk around your house.", "The sound stops when I walk around my house.")
        self.check("Tell Mira I was out all day.", "You were out all day.", "I was out all day.")
        self.check("I tried it and it's a lot better, can you pass that on to Mira?", "You're a lot better.", "It's a lot better.")

    def test_whom_the_message_is_for_becomes_you(self):
        self.check(TRY, "You're going to try the new version and let me know what you find.", "I'm going to try the new version and let you know what I find.")

    def test_a_right_message_stays_as_it_is(self):
        for words, text in ((TRY, "I'm going to try the new version and will let you know what I find."),
                            ("Tell Mira that I'll be back when they're done.", "I'll be back when you're done."),
                            ("Tell Mira to let them know that I am out.", "Let them know that I am out."),
                            ("Ask Mira if they can send me the chart.", "Can you send me the chart?"),
                            ("Ask Mira what you should do.", "What should I do?"),
                            ("Tell Mira to run the tests.", "Run the tests.")): self.check(words, text, text)


if __name__ == "__main__": unittest.main()
