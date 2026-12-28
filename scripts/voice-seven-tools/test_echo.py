"""Our own voice through a loudspeaker: `python -m unittest test_echo`."""
import unittest

from echo import Echo

REPLY = "Shop builder is adding gift cards to the shop. Relay fixer has two hundred and twelve tests to run."
LONG = "There are 20 agents. Here are all of them: Recipe tester, Shop builder, Relay fixer, the project agent for Violet Player, the project agent for Tundra Backup, Notes tidier, Lost otter,"
QUESTION = "Which logo should it use? Should the site use the blue logo or the green logo?"


class Late(unittest.TestCase):
    """What comes in after the voice has ended."""
    def is_echo(self, text, spoken, since): return Echo().is_it(text, spoken, since)

    def test_the_last_words_a_second_late(self):
        for since in (0, .5, 1.0): self.assertTrue(self.is_echo("has 212 tests to run", REPLY, since), since)

    def test_the_same_words_later_are_the_users(self): self.assertFalse(self.is_echo("tests to run", REPLY, 3.0))

    def test_what_was_said_long_before_the_end_is_the_users(self): self.assertFalse(self.is_echo("adding gift cards", REPLY, .5))

    def test_an_answer_in_the_words_of_the_question(self):
        for answer, since in (("Green.", .9), ("The green logo.", 1.8), ("The blue logo.", 1.4)): self.assertFalse(self.is_echo(answer, QUESTION, since), answer)

    def test_the_end_of_the_question_sooner_than_anyone_answers(self): self.assertTrue(self.is_echo("logo or the green logo", QUESTION, .4))

    def test_the_rest_of_an_echo_belongs_to_it(self):
        echo = Echo()
        self.assertFalse(echo.is_it("tests to", REPLY, .3))
        echo.came("Relay fixer has 212", REPLY)
        self.assertTrue(echo.is_it("tests to", REPLY, .3))


class Now(unittest.TestCase):
    """What comes in while the voice plays."""
    def is_echo(self, text): return Echo().is_it(text, REPLY)

    def test_one_word_in_five_may_be_misheard(self): self.assertTrue(self.is_echo("Shop builder is adding gift carts to the shop"))

    def test_a_word_that_has_only_begun(self): self.assertTrue(self.is_echo("adding gift ca"))

    def test_a_number_in_other_words(self): self.assertTrue(self.is_echo("Relay fixer has 212 tests"))

    def test_the_beginning_of_a_name_is_not_an_answer(self): self.assertTrue(Echo().is_it("quarry maps lantern no", "You have Quarry Maps, Lantern Notes and Copper Ledger."))

    def test_two_words_are_an_answer_and_not_the_beginning_of_a_name(self):
        for heard, ours in (("lantern no", False), ("lantern not", False), ("lantern note", True)):
            with self.subTest(heard): self.assertEqual(Echo().is_it(heard, "You have Quarry Maps, Lantern Notes and Copper Ledger."), ours)

    def test_an_answer_in_the_place_of_another_word(self): self.assertFalse(Echo().is_it("quarry maps lantern no", "You have Quarry Maps, Lantern Sync and Copper Ledger."))

    def test_each_letter_that_comes_in(self):
        spoken = "On Goblin, you have Kettle Recipes, Kettle Timer, Saffron Search, Tundra Backup, and Violet Player."
        heard = "on goblin you have kettle recipes kettle timer saffron search thunderbackup and violet player"
        self.assertEqual([heard[:n] for n in range(3, len(heard) + 1) if not Echo().is_it(heard[:n], spoken)], [])

    def test_an_answer_that_voice_did_not_say(self): self.assertFalse(self.is_echo("No, adding gift cards"))

    def test_two_words_written_as_one(self): self.assertTrue(Echo().is_it("i'm looking for the tailbills agent i'm sorry i", "I'm looking for the tail bills agent. I'm sorry, I"))

    def test_words_that_only_sound_like_ours(self):
        spoken = "You also have Quarry Maps, Lantern Sync, Juniper Blog, Meadow Weather, and Copper Ledger."
        for heard in ("lantern sink", "corey maps", "juniper blog metaweather and copper"): self.assertTrue(Echo().is_it(heard, spoken), heard)

    def test_one_word_that_only_sounds_like_ours_is_the_users(self): self.assertFalse(Echo().is_it("Stop", "I took the last step."))

    def test_a_word_that_stops_voice_is_never_a_misheard_one_of_ours(self): self.assertFalse(Echo().is_it("Now stop.", "It is on the new step."))

    def test_the_user_talks_over_the_middle_of_a_long_list(self):
        """Each of the user's words counts for little among so many of ours, but they all come at the end."""
        heard = "there are twenty agents here are all of them recipe testor shop builder relay fixer the project agent for violet player the project agent for tundra backup"
        self.assertTrue(Echo().is_it(heard, LONG))
        for own in ("projects do i have", "what projects do i have", "who is busy", "tell relay fixer to run the tests"):
            with self.subTest(own): self.assertFalse(Echo().is_it(f"{heard} {own}", LONG))

    def test_other_words(self): self.assertFalse(self.is_echo("Tell Shop builder to stop"))

    def test_one_odd_word_may_be_a_misheard_one_of_ours(self):
        spoken = "There are 20 agents total. I can see 8 so far."
        for heard, may in (("there are twenty eight's", True), ("there are twenty stop", False), ("there are twenty tell relay", False), ("there relay", False)):
            with self.subTest(heard): self.assertEqual((Echo().is_it(heard, spoken), Echo().may_be_one(heard, spoken)), (False, may))


class Around(unittest.TestCase):
    """The user's words with ours right before or after them."""
    LIST = "You have 17 projects."
    TOLD = "I'm telling the Build agent to run the tests. I'm telling the Build agent to run the tests."

    def own(self, text, spoken, since=1.5): return Echo().without(text, spoken, since)

    def test_ours_come_first(self):
        self.assertEqual(self.own("you have seventeen projects tell builds agent to run the tests", self.LIST, 3.5), "tell builds agent to run the tests")
        self.assertEqual(self.own("i'm telling the build agent to run the tests i'm telling the build agent to run the tests the beast", self.TOLD), "the beast")

    def test_ours_come_last(self): self.assertEqual(self.own("the beast i'm sorry i didn't get", "I'm sorry, I didn't get to list them.", 1.0), "the beast")

    def test_the_user_repeats_a_part_of_ours(self):
        for text in ("tell the build agent to run the tests on the beast", "you have seventeen pears", "no tell the build agent to run the lint"):
            self.assertEqual(self.own(text, "Should I tell the Build agent to run the tests? You have 17 projects."), text)

    def test_a_whole_sentence_later_is_the_users(self):
        text = "tell it that you have seventeen projects"
        self.assertEqual(self.own(text, self.LIST, 3.0), text)

    def test_the_user_talked_over_the_beginning_of_ours(self):
        goblin = "You have 17 projects. On Goblin, you have Kettle Recipes, Kettle Timer, Saffron Search,"  # Up to two words more than were heard, as when it stops isn't exact.
        self.assertEqual(self.own("tell bill's agent to run the tests kettle recipes kettle timer saffron", goblin, .8), "tell bill's agent to run the tests")
        self.assertEqual(self.own("the beast sending a message to bill's agent", "I'm sending a message to Bill's agent.", 1.0), "the beast")

    def test_a_word_before_the_rest_of_ours_is_the_users(self):
        """It isn't our first word, misheard."""
        self.assertEqual(self.own("tell her to run it now you want that sent to paper mill", "Do you want that sent to Paper Mill?", 1.3), "tell her to run it now")

    def test_the_user_ends_with_words_of_ours(self):
        asked = "Should I tell the Build agent to run the tests?"
        for text, since in (("no only tell the build agent to run the tests", 3.0), ("yes the build agent to lint the tests", .8), ("yes run the tests", .5)):
            self.assertEqual(self.own(text, asked, since), text)

    def test_ours_begin_after_a_sentence_that_was_cut_off(self):
        """The user's question came in on top of the end of it, and voice took all of it for the question."""
        spoken = "One is about picking a new logo for the Harbor Site,… And the other is about deleting old snapshots for the Tundra Backup."
        self.assertEqual(self.own("and the other is about deleting old snapshots which tasks are in review", spoken, 1.0), "which tasks are in review")

    def test_ours_stop_in_the_middle_of_a_long_list(self):
        heard = "here are all of them recipe testor shop builder relay fixer the project agent for violet player the project agent for tundra backup"
        for own in ("projects do i have", "who is busy", "tell relay fixer to run the tests"):
            with self.subTest(own): self.assertEqual(self.own(f"{heard} {own}", LONG, 0), own)

    def test_nothing_was_said(self): self.assertEqual(self.own("tell builds agent to run the tests", ""), "tell builds agent to run the tests")


class Users(unittest.TestCase):
    """The user's words right before or after ours. Only what is certainly ours may be dropped."""
    PLAN = "Relay fixer has two hundred and twelve tests. Shop builder is adding gift cards."

    def test_before_or_after_ours(self):
        for heard, users in (("shop builder is adding gift cards don't", "don't"), ("never shop builder is adding gift cards", "never"),
                             ("please don't relay fixer has 212 tests", "please don't"), ("relay fixer has two hundred and twelve tests close", "close"),
                             ("okay relay fixer has 212 tests do not", "okay do not"),
                             ("shop builder is adding gift cards fix two hundred and twelve", "fix two hundred and twelve"), ("shop builder is adding gift cards", "")):
            with self.subTest(heard): self.assertEqual(Echo().users(heard, self.PLAN), users)

    def test_a_misheard_word_in_the_middle_is_ours(self): self.assertEqual(Echo().users("shop builder is adding lift cards", self.PLAN), "")

    def test_a_word_at_the_end_that_has_only_begun_is_kept(self): self.assertEqual(Echo().users("shop builder is adding gi", self.PLAN), "gi")

    def test_a_different_word_at_either_end_is_theirs(self):
        for heard, users in (("shop builder is adding gift don't", "don't"), ("shop builder is adding gift close", "close"),
                             ("close builder is adding gift cards", "close"), ("shop builder is adding lift cards", "")):
            with self.subTest(heard): self.assertEqual(Echo().users(heard, self.PLAN), users)

    def test_what_changes_everything_is_no_misheard_word(self):
        """So nothing is cut off up to there, wherever it is."""
        for word, kept in (("having", False), ("don't", True), ("do not", True), ("never", True), ("not", True), ("no", True), ("stop", True), ("cancel", True), ("wait", True)):
            with self.subTest(word):
                heard = REPLY.lower().rstrip(".").replace("adding", word)
                self.assertEqual(Echo().is_it(heard, REPLY), not kept)
                self.assertEqual(Echo().without(f"{heard} tell mira", REPLY, 0), f"{heard} tell mira" if kept else "tell mira")

    def test_unless_voice_said_it(self):
        self.assertEqual(Echo().users("shop builder does not add gift cards", "Shop builder does not add gift cards."), "")

    def test_while_nothing_is_listened_to_it_may_be_theirs(self):
        for heard, users in (("shop builder is don't gift cards", "don't"), ("shop builder is adding gift cards never", "never"), ("shop builder is adding gift cards", "")):
            with self.subTest(heard): self.assertEqual(Echo().different(heard, self.PLAN), users)

    def test_a_misheard_word_is_ours_after_all_once_voice_is_heard_going_on(self):
        for more, ours in (("cards", "lift"), ("tell mira to stop", "")):
            with self.subTest(more):
                echo = Echo()
                echo.came("shop builder is adding lift", self.PLAN)
                self.assertEqual((echo.odd, echo.misheard(more, self.PLAN)), ("lift", ours))

    def test_but_no_word_that_changes_everything(self):
        echo = Echo()
        echo.came("shop builder is adding don't", self.PLAN)
        self.assertEqual((echo.odd, echo.misheard("cards", self.PLAN)), ("don't", ""))


if __name__ == "__main__": unittest.main()
