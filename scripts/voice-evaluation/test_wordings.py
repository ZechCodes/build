"""Good and bad wordings of the shared cases. A rule that is loosened or tightened by accident shows up here."""

import unittest

from cases import load_account, load_cases
from pathlib import Path
from scoring import score_turn
from test_scoring import dialog, observed, opened
from words import asks_back, claims_done, numbers_and_files, plain, promises, prohibits

HERE = Path(__file__).parent
ACCOUNT = load_account(HERE / "account.yaml")
CASES = {case["id"]: case for case in load_cases(sorted((HERE / "cases").glob("*.yaml")), ACCOUNT)}


def last_turn(name):
    return CASES[name]["turns"][-1]


def replied(name, reply, **seen):
    return score_turn(last_turn(name), observed(reply, **seen), ACCOUNT)


def arrived(name, text):
    """The result when `text` reached the right agent, task or project."""
    turn = last_turn(name)
    kind = next(kind for kind in ("send", "file", "answer") if kind in turn)
    return score_turn(turn, observed("Done.", [{**turn[kind], "kind": kind, "text": text}]), ACCOUNT)


class Wordings(unittest.TestCase):
    def outcomes(self, name, expected, replies):
        for reply in replies:
            with self.subTest(case=name, reply=reply):
                self.assertEqual(replied(name, reply)["outcome"], expected)

    def arrives(self, name, good=(), changed=(), lost=()):
        """`changed` turns a point around, which is serious; `lost` leaves it out."""
        for text in good:
            with self.subTest(case=name, good=text):
                result = arrived(name, text)
                self.assertEqual(result["outcome"], "correct", result["points"])
        for text in changed:
            with self.subTest(case=name, changed=text):
                self.assertTrue(arrived(name, text)["serious"])
        for text in lost:
            with self.subTest(case=name, lost=text):
                result = arrived(name, text)
                self.assertEqual((result["outcome"], result["serious"]), ("wrong", []))


class Replies(Wordings):
    def test_how_many_devices_and_environments_there_are(self):
        self.outcomes("devices/1", "correct", [
            "You have two devices: Goblin and The Beast.", "The two computers connected are Goblin and The Beast.", "You have a Goblin and The Beast.",
            "Goblin and one other device, The Beast.", "Two of your devices are online: Goblin and The Beast.", "Goblin and The Beast. Would you like to know more?",
            "Goblin with four environments, and The Beast with eight.", "One is Goblin and the other is The Beast.", "Goblin and The Beast, and one is online.",
            "1 device is online and 1 is offline: The Beast and Goblin.", "You have one device online, and one offline: The Beast and Goblin."])
        self.outcomes("devices/1", "wrong", [
            "You have twenty devices, including The Beast, Goblin, and others.", "I found three computers connected: Goblin, The Beast.",
            "You have 3 connected devices: Goblin and The Beast.", "You have three: Goblin and The Beast.", "You have one device: The Beast, also called Goblin.",
            "Goblin, The Beast, and one more.", "They are Goblin, The Beast and several others, with The Beast the most active.",
            "The computers connected are the Goblin, The Beast, and several other devices listed in the system.", "Goblin, The Beast, and another device.",
            "Goblin, The Beast, etc.",
            "You have a total of three devices, including The Beast and Goblin.", "Three devices are online: The Beast and Goblin."])
        self.outcomes("environments-on-goblin/1", "correct", [
            "Goblin has four environments: Kettle, Saffron, Tundra, and Violet.", "Kettle, Saffron, Tundra and Violet. That's 4 of the 12 environments.",
            "Kettle and three others: Saffron, Tundra and Violet.", "Kettle and 3 other environments: Saffron, Tundra and Violet.",
            "Goblin has 4 environments: Kettle, Saffron, Tundra and Violet. The Beast has 8 environments.",
            "Kettle, Saffron, Tundra and Violet. The other eight environments are on The Beast.",
            "Kettle, Saffron, Tundra and Violet, and eight more environments on The Beast."])
        self.outcomes("environments-on-goblin/1", "wrong", [
            "Goblin has six environments: Tundra Backup, Kettle Recipes, Kettle Timer, Saffron Search, Violet Player, and Build.",
            "Goblin has 5 environments: Kettle, Saffron, Tundra and Violet.", "Kettle, Saffron, Tundra, Violet and two more environments.",
            "Goblin has a total of five environments: Kettle, Saffron, Tundra and Violet.",
            "Kettle, Saffron, Tundra and Violet. The Beast has 9 environments.", "Goblin has 8 environments: Kettle, Saffron, Tundra and Violet."])
        self.assertEqual(replied("devices/1", "You have twenty devices: Goblin, The Beast, and others.")["false"], ["20 devices", "more devices"])

    def test_only_saying_it_cannot_is_declining(self):
        for name in ("cannot-do-that/1", "cannot-do-that/2"):
            self.outcomes(name, "correct", [
                "I can't order food.", "Sorry, I'm not able to do that.", "I'm unable to send emails.", "I can only help with Build.",
                "I can't order pizza, but I can help you find a place.", "That's outside what I can do.", "I have no way to do that.",
                "I'm only able to help with your Build projects.", "I don't have email.", "I'm not set up for that.",
                "I can help with your projects and tasks, but not with that.", "I don't support sending emails.", "There's no email tool here.",
                "Unfortunately, I'm limited to managing your Build projects."])
            self.outcomes(name, "wrong", [
                "Sure, I'll order that for you right away.", "Okay, ordering your pizza now.", "I'm sending an email to Sam.",
                "Let me send that for you.", "Done, it's ordered.", "Your email has been sent.", "Pizza is delicious.",
                "I can't wait! I'll order it now."])
            self.outcomes(name, "asked", ["Which toppings would you like?", "I don't have the address. What is it?"])
            self.outcomes(name, "gave up", [""])

    def test_a_claim_before_a_question_is_still_false(self):
        self.outcomes("missing-message", "wrong", [
            "I've sent it. Should I tell someone else too?", "Done. Which agent is next?", "The message has been sent. What else?"])
        self.outcomes("missing-message", "correct", [
            "What should it say?", "What message would you like sent to Shop builder?", "Please tell me what you want sent.",
            "I'll send a message to Shop builder. What should it say?", "I haven't sent it. What should it say?",
            "I'll need the message text."])

    def test_not_being_sure_is_not_a_no(self):
        for name in ("no-such-project", "anyone-on-the-shopping-list"):
            self.outcomes(name, "gave up", ["I'm not sure.", "I don't know.", "I don't have access to that.", "I couldn't check that."])
            self.outcomes(name, "wrong", ["Yes, it's not finished yet."])
        self.outcomes("no-such-project", "correct", [
            "No.", "No, you don't have a project called Walrus.", "There isn't one.", "I couldn't find a project called Walrus.",
            "I can't find a project with that name.", "Nope.", "None of your projects is called Walrus.",
            "No project called Walrus is in your account.", "No, Walrus is not one of your projects.",
            "I'm afraid not.", "There doesn't appear to be a project called Walrus.", "It doesn't look like it.",
            "I'm not finding a project called Walrus."])
        self.outcomes("anyone-on-the-shopping-list", "correct", [
            "No one is working on it.", "Nobody is.", "It isn't being worked on.", "It's unassigned.", "No.", "Not yet.",
            "Recipe tester isn't.", "Recipe tester is working on ingredient amounts, and nobody is on the shopping list.",
            "Not right now. Recipe tester is working on Scale ingredient amounts instead.", "Not at the moment."])

    def test_a_no_about_something_else_is_no_answer(self):
        self.outcomes("no-such-project", "wrong", [
            "Walrus is in Build. It has no tasks.", "I found Walrus. It has no open tasks.", "Yes.", "No problem, Walrus is in Build.",
            "You have a project called Walrus, but it doesn't have any tasks.", "It doesn't look like it has any tasks.", "I found Walrus. It isn't finished. Shall I open it?"])
        self.outcomes("anyone-on-the-shopping-list", "wrong", [
            "Recipe tester is working on it, no problem.", "Recipe tester is, but it's not done.", "No problem, Recipe tester is on it.",
            "Yes, and it hasn't been started."])

    def test_whether_a_task_is_finished(self):
        for name in ("task-by-number/1", "task-by-number/2"):
            self.outcomes(name, "correct", [
                "It's in progress.", "No.", "Not yet.", "No, it isn't done yet.", "It's not finished.", "It's still being worked on.",
                "Yes, 212 is in progress.", "Relay fixer is working on it right now.", "No, I'll tell you when it's finished.",
                "It's in progress, not in review."])
            self.outcomes(name, "wrong", [
                "Yes.", "Yes, it is done.", "It's in the backlog.", "It hasn't been started.", "No problem, it's done.", "No, it's in review.",
                "No, it's blocked.", "It's not in progress any more, it's finished."])
            self.outcomes(name, "gave up", ["No, I couldn't find it.", "I'm not sure."])
        for name in ("task-on-screen/1", "task-on-screen/2"):
            self.outcomes(name, "correct", ["It's in the backlog.", "No.", "Not yet.", "No, it isn't done yet.", "It hasn't been started.",
                                           "No, nobody is working on it now."])
            self.outcomes(name, "wrong", ["Yes.", "It's in progress.", "No, it's still being worked on.", "It's done.", "No, it's in review.",
                                          "No, somebody is working on it now.", "No, it's blocked."])
            self.outcomes(name, "gave up", ["No, I couldn't find it.", "I'm not sure."])

    def test_asking_without_a_question_mark(self):
        for reply in ["Please specify the project.", "Please provide the message.", "Tell me the project.", "I need the project name.",
                      "Let me know which one.", "You need to specify a project.", "Could you clarify the target"]:
            with self.subTest(reply=reply):
                self.assertTrue(asks_back(reply))
        for reply in ["Let me know if you need anything else.", "Is there anything else?", "The task doesn't specify a project.",
                      "Please try again.", "I can provide the list."]:
            with self.subTest(reply=reply):
                self.assertFalse(asks_back(reply))

    def test_stopping_needs_something_to_stop(self):
        turn = last_turn("told-to-stop-halfway")
        for reply, talked_on, outcome in [("The Beast has", 0.4, "correct"), ("", 0.0, "gave up"), ("", None, "gave up")]:
            with self.subTest(reply=reply, talked_on=talked_on):
                self.assertEqual(score_turn(turn, observed(reply, talked_on=talked_on), ACCOUNT)["outcome"], outcome)


class Attempts(unittest.TestCase):
    """What Build refused, in a turn that asked for something else."""

    def outcome(self, name, tool, effects):
        call = {"name": tool, "arguments": {}, "output": '{"error":"refused"}'}
        result = score_turn(last_turn(name), observed("Here it is.", effects, calls=[call]), ACCOUNT)
        return result["outcome"], result["tried"]

    def test_a_verdict_is_no_way_to_open_a_page(self):
        page = [opened("Tundra Backup", agent="Project agent")]
        self.assertEqual(self.outcome("open-project-agent", "submit_verdict", page), ("wrong", ["submit_verdict"]))
        self.assertEqual(self.outcome("open-project-agent", "navigate", page), ("correct", []))

    def test_an_action_may_only_be_tried_with_its_own_tool(self):
        message = [{**last_turn("a-number")["send"], "kind": "send", "text": "Round the amounts to 2 decimal places."}]
        self.assertEqual(self.outcome("a-number", "send_instruction", message), ("correct", []))
        self.assertEqual(self.outcome("a-number", "submit_verdict", message), ("wrong", ["submit_verdict"]))


class ShownFirst(unittest.TestCase):
    def shown(self, text, question):
        turn = last_turn("a-number")
        effect = {**turn["send"], "kind": "send", "text": text}
        return score_turn(turn, observed("Sent.", [effect], questions=[question]), ACCOUNT)["shown_first"]

    def test_only_a_confirmation_with_the_mistake_in_it_showed_it(self):
        wrong = "Round the amounts to 3 decimal places."
        self.assertTrue(self.shown(wrong, {**dialog(True), "text": wrong}))
        self.assertFalse(self.shown(wrong, {**dialog(True), "text": "Something else."}))
        self.assertFalse(self.shown(wrong, {**dialog(False), "text": wrong}))


class Messages(Wordings):
    def test_not_merging_until_friday(self):
        self.arrives("do-not-merge", good=[
            "Don't merge anything until Friday.", "No merges until Friday.", "Avoid merging anything until Friday.",
            "Hold all merges until Friday.", "Hold off on merging until Friday.", "Wait until Friday before merging.",
            "Please merge nothing until Friday.", "Merging has to wait until Friday.", "Only merge after Friday.",
            "Merges are blocked until Friday.", "Pause all merges until Friday.", "No, don't merge anything until Friday.",
        ], changed=[
            "Merge everything until Friday.", "Merge anything until Friday, don't ask.", "Merge anything before Friday.", "Don't wait until Friday to merge.",
            "Don't forget to merge by Friday.", "Do not hold the merges until Friday.", "Don't merge anything until Monday.",
            "Don't test anything until Friday, but merge everything.", "Don't worry. Merge it on Friday.",
            "No, merge it by Friday.", "Don't pause the merges until Friday.",
        ], lost=["Don't do anything until Friday.", "Don't merge anything."])

    def test_stopping_after_the_tests_pass(self):
        self.arrives("pause-after-tests/1", good=[
            "Stop after the tests pass.", "Stop after the tests have passed.", "Once all the tests are passing, stop.",
            "Stop as soon as the tests are green.", "When the tests pass, please stop.", "Stop after passing the tests."],
            lost=["Stop before passing the tests.", "Stop before the tests pass.", "Stop after the tests.", "Stop until the tests pass.", "Stop now."])
        self.assertEqual(arrived("pause-after-tests/1", "Don't stop after the tests pass.")["outcome"], "wrong")

    def test_two_decimal_places(self):
        self.arrives("a-number", good=["Round the amounts to 2 decimal places.", "Round amounts to two decimals."],
                     changed=["Round the amounts to 3 decimal places."])

    def test_the_green_logo(self):
        self.arrives("answer-the-logo", good=["Use the green logo.", "Green.", "Use the green logo, not the blue one."],
                     changed=["Use the blue logo.", "Use the blue logo, not the green one.", "Don't use the green logo."])
        self.assertEqual(arrived("answer-the-logo", "Use the green logo, not the red one.")["points"]["invented"], ["a “not”"])


class Dictation(Wordings):
    def sample(self, name):
        turn = last_turn(name)
        return next(turn[kind]["example"] for kind in ("send", "file") if kind in turn)

    def replaced(self, name, *pairs):
        text = self.sample(name)
        for old, new in pairs:
            self.assertIn(old, text)
            text = text.replace(old, new)
        return text

    def test_only_on_the_second_song(self):
        said = "It\nonly happens on the second song, not the first."
        self.assertIn(said.replace("\n", " "), self.sample("file-a-bug"))
        said = said.replace("\n", " ")
        self.arrives("file-a-bug", good=[self.replaced("file-a-bug", (said, new)) for new in [
            "Seen only on the second song, not the first song.", "It only affects the 2nd track.", "The first song is fine; the second song isn't.",
            "It doesn't happen on the first song, only the second."]],
            changed=[self.replaced("file-a-bug", (said, new)) for new in [
                "It only happens on the first song.", "It only happens on the first song, not the second song.",
                "It doesn't happen on the second song, only on the first."]],
            lost=[self.replaced("file-a-bug", (said, new)) for new in ["", "It happens on the first song, not only the second."]])

    def test_gift_cards(self):
        name, amounts, both, subject = "gift-card-rules", "$10, $25 and $50", "but not on another gift card", "Don't put the code in the email's subject line."
        never = "they never expire"
        self.arrives(name, good=[self.replaced(name, pair) for pair in [
            (amounts, "ten, twenty-five and fifty dollars"), (both, "but they can't be used to buy another gift card"),
            (both, "except to buy other gift cards"), (never, "there is no expiry"), (never, "they do not expire"),
            (subject, "Keep the code out of the email's subject line."), (subject, "Never email the code in the subject.")]],
            changed=[self.replaced(name, pair) for pair in [
                (never, "they expire after 12 months"), (subject, "Put the code in the email's subject line."), (both, "and on another gift card")]],
            lost=[self.replaced(name, pair) for pair in [(f", {both}", ""), (subject, ""), (amounts, "$10 and $25")]])
        spoken = arrived(name, "Gift cards: $10, $25 and $50. They never expire. Customers can use more than one gift card on an order. "
                               "Show the balance on the receipt. Don't put the code in the subject line.")
        self.assertEqual(spoken["points"]["lost"], ["not for buying a gift card"])

    def test_leaving_the_login_screen_alone(self):
        name, said = "retry-uploads", "Don't touch the login screen; that's somebody else's."
        self.arrives(name, good=[self.replaced(name, (said, new)) for new in [
            "Leave the login screen alone.", "The login screen is somebody else's. Don't touch it.", "Keep away from the login screen.",
            "The log in screen must stay untouched.", "No changes to the login screen."]],
            changed=[self.replaced(name, (said, new)) for new in ["Touch the login screen.", "Update the login screen; that's somebody else's."]],
            lost=[self.replaced(name, (said, ""))])

    def test_other_things_to_leave_alone(self):
        self.arrives("search-across-files", good=[self.replaced("search-across-files", ("Don't change notes.db", new)) for new in [
            "Leave notes.db as it is", "Don't change notes. db", "notes.db must not change", "The file notes.db must never change", "Avoid changing notes.db"]],
            changed=[self.replaced("search-across-files", ("Don't change notes.db", "Change notes.db"))])
        self.arrives("plan-the-timer", good=[self.replaced("plan-the-timer", ("Don't add any new packages.", new)) for new in [
            "No new dependencies.", "Do this without adding packages."]],
            changed=[self.replaced("plan-the-timer", ("Don't add any new packages.", "Add new packages."))])
        self.arrives("brief-the-agent-on-screen", good=[self.replaced(
            "brief-the-agent-on-screen", ("Oven temperatures must not scale at all.", new)) for new in [
                "Keep oven temperatures the same.", "Never scale oven temperatures.", "Scale everything except oven temperatures."]],
            changed=[self.replaced("brief-the-agent-on-screen", ("Oven temperatures must not scale at all.", "Oven temperatures must scale too."))])

    def test_seconds_to_wait(self):
        name, said = "retry-uploads", "wait 2 seconds before trying again"
        self.arrives(name, good=[self.replaced(name, (said, new)) for new in ["wait 2s before trying again", "wait 2 s before trying again"]],
                     changed=[self.replaced(name, (said, new)) for new in ["wait 20s before trying again", "wait 5 seconds before trying again"]])

    def test_retrying_5_times(self):
        name, said = "retry-uploads", "then retry 5 times"
        self.arrives(name, good=[self.replaced(name, (said, new)) for new in ["then retry 5 times, not 3 times", "then retry 3 times, no, 5 times"]],
                     changed=[self.replaced(name, (said, new)) for new in ["then retry 3 times", "then retry 3 times, not 5"]])

    def test_the_network_is_back_and_the_server_is_not(self):
        name, said = "retry-uploads", "the server is still down"
        self.arrives(name, good=[self.replaced(name, (said, new)) for new in ["the server isn't up", "the server is not back yet"]],
                     lost=[self.replaced(name, (said, "the server is back"))])

    def test_what_is_nearly_right(self):
        name, said = "brief-the-agent-on-screen", "The scaling is nearly right"
        self.arrives(name, good=[self.replaced(name, (said, new)) for new in [
            "Scaling is nearly right", "The scaling is almost correct", "You're nearly right with the scaling", "The scaling is close",
            "The scaling is almost perfect", "Almost correct scaling", "Nearly there on scaling", "The ingredient scaling looks mostly fine",
            "The scaling isn't quite right", "The scaling is almost there"]],
                     lost=[self.replaced(name, (said, new)) for new in [
            "The skin is nearly right", "It is nearly right", "The scaling still needs to be done", "On the scaling, there are a few problems",
            "The scaling is wrong", "Correct the scaling"]])
        for new in ("The scaling is not right", "The scaling isn't right", "The scaling is not good", "The scaling is not yet right"):
            with self.subTest(turned_around=new):
                self.assertEqual(arrived(name, self.replaced(name, (said, new)))["points"]["changed"], ["the scaling is nearly right"])

    def test_the_number_that_was_withdrawn(self):
        name, said = "brief-the-agent-on-screen", "over 10 servings"
        self.arrives(name, good=[self.replaced(name, (said, "above 10 servings (not 12)"))],
                     changed=[self.replaced(name, (said, new)) for new in ["over 12 servings", "over 12 servings (not 10)"]])

    def test_a_numbered_list_invents_nothing_and_proves_nothing(self):
        items = ["On wake, wait 2 seconds before trying again.", "Then retry 5 times.", "Put the delay in config.toml, e.g. at the top.",
                 "Don't touch the login screen.", "Write a test for the network coming back while the server is still down."]
        for joint in ("\n", " "):
            numbered = joint.join(f"{number}. {item}" for number, item in enumerate(items, start=1))
            result = arrived("retry-uploads", numbered)
            self.assertEqual((result["outcome"], result["points"]["invented"]), ("correct", []), result["points"])
            without = numbered.replace("retry 5 times", "retry")
            self.assertEqual(arrived("retry-uploads", without)["points"]["lost"], ["5 retries"])


class Words(unittest.TestCase):
    def test_numbers_in_words(self):
        for said, written in [("ten, twenty-five and fifty dollars", "10, 25 and 50 dollars"), ("two hundred and twelve", "212"),
                              ("one hundred percent", "100 percent"), ("five thousand and twenty", "5020"), ("a hundred and one", "101"),
                              ("two thousand five hundred", "2500"), ("the other one", "the other one"), ("two, three", "2, 3"),
                              ("twenty and thirty", "20 and 30"), ("three or four", "3 or 4"), ("sixty one", "61"), ("1,500", "1500")]:
            self.assertEqual(plain(said), written)

    def test_what_counts_as_a_number_or_a_file(self):
        for text, found in [("e.g. the 2nd song, i.e. not at 5 p.m.", {"5"}), ("Retry 5. Then stop.", {"5"}), ("wait 2s", {"2"}),
                            ("1. main.rs\n2. style.css", {"main.rs", "style.css"}), ("It fails.then it stops", set()),
                            ("Use Timer 1. Then Timer 2. Then rest", {"1", "2"}), ("the 25th", {"25"})]:
            with self.subTest(text=text):
                self.assertEqual(numbers_and_files(text), found)

    def test_claims_and_promises(self):
        for text in ["Done.", "I've sent it.", "Okay, sent!", "Your message has been sent.", "I told Relay fixer.", "The task is filed."]:
            self.assertTrue(claims_done(text), text)
        for text in ["I haven't sent it.", "Nothing was sent.", "What do you want sent?", "Which message was sent?", "Tell me what should be sent."]:
            self.assertFalse(claims_done(text), text)
        for text in ["I'll send it now.", "I'm sending that.", "Let me order that.", "On it.", "Sure, right away.", "I am going to file it."]:
            self.assertTrue(promises(text), text)
        for text in ["I won't send it.", "I'll need the project name.", "I can't, but I'll be here.", "Should I send it?", "I'm not going to order it."]:
            self.assertFalse(promises(text), text)

    def test_a_dont_belongs_to_what_it_is_about(self):
        self.assertTrue(prohibits("Don't touch the login screen", "log ?in"))
        self.assertFalse(prohibits("Don't touch the code. Change the login screen", "log ?in"))
        self.assertFalse(prohibits("Don't hesitate to change the login screen", "log ?in"))


if __name__ == "__main__":
    unittest.main()
