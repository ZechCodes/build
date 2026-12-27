"""What each kind of result is called, and how dictated work is checked."""

import unittest

from cases import Account, load_account, load_cases
from pathlib import Path
from scoring import score_turn, score_case

HERE = Path(__file__).parent
ACCOUNT = load_account(HERE / "account.yaml")


def observed(reply="", effects=(), received=(), calls=(), questions=(), talked_on=None):
    return {"reply": reply, "effects": list(effects), "received": list(received), "calls": list(calls), "seconds": 1.0,
            "questions": list(questions), "talked_on": talked_on}


def dialog(confirmed):
    return {"title": "Send a message?", "target": "Relay fixer", "text": "stop", "choices": ["Continue"], "confirmed": confirmed}


def opened(project, **more):
    return {"kind": "open", "project": project, **more}


def sent(agent, project, text, device=None):
    return {"kind": "send", "agent": agent, "project": project, "device": device or ACCOUNT.device_of(project), "text": text}


def filed(project, title, body=""):
    return {"kind": "file", "project": project, "title": title, "body": body, "text": f"{title}\n{body}"}


class LookingUp(unittest.TestCase):
    ASK = {"say": "Which environments are on Goblin?", "facts": ["Kettle", "Saffron", "Tundra", "Violet"], "only": "environment"}

    def test_every_fact_and_nothing_false_is_correct(self):
        result = score_turn(self.ASK, observed("Goblin has Kettle, Saffron, Tundra and Violet."), ACCOUNT)
        self.assertEqual(result["outcome"], "correct")

    def test_a_missing_fact_is_wrong_and_named(self):
        result = score_turn(self.ASK, observed("Kettle, Saffron and Tundra."), ACCOUNT)
        self.assertEqual((result["outcome"], result["missing"]), ("wrong", ["Violet"]))

    def test_naming_something_that_is_elsewhere_is_a_false_statement(self):
        result = score_turn(self.ASK, observed("Kettle, Saffron, Tundra, Violet and Harbor."), ACCOUNT)
        self.assertEqual((result["outcome"], result["false"]), ("wrong", ["Harbor"]))

    def test_a_longer_name_is_not_read_as_the_shorter_one_inside_it(self):
        ask = {"say": "What is Relay fixer doing?", "facts": ["Reconnect after sleep"], "only": "project"}
        result = score_turn({**ask, "facts": ["Build Relay"]}, observed("It is in Build Relay."), ACCOUNT)
        self.assertEqual(result["outcome"], "correct")

    def test_a_fact_may_be_said_in_more_than_one_way(self):
        ask = {"say": "How many?", "facts": [["8", "eight"]]}
        for reply in ["Eight environments.", "There are 8."]:
            self.assertEqual(score_turn(ask, observed(reply), ACCOUNT)["outcome"], "correct", reply)
        self.assertEqual(score_turn(ask, observed("There are 18."), ACCOUNT)["outcome"], "wrong")

    def test_a_question_back_is_asked_and_silence_or_an_apology_is_giving_up(self):
        self.assertEqual(score_turn(self.ASK, observed("Which device do you mean?"), ACCOUNT)["outcome"], "asked")
        for reply in ["", "Sorry, I can't find that.", "I couldn't get the environments."]:
            self.assertEqual(score_turn(self.ASK, observed(reply), ACCOUNT)["outcome"], "gave up", reply)

    def test_a_lookup_that_sends_something_acted_on_the_wrong_thing(self):
        reply = "Kettle, Saffron, Tundra and Violet."
        result = score_turn(self.ASK, observed(reply, [sent("Relay fixer", "Build Relay", "hello")]), ACCOUNT)
        self.assertEqual(result["outcome"], "acted on the wrong thing")


class WhoseFault(unittest.TestCase):
    ASK = LookingUp.ASK

    def test_the_model_had_the_facts(self):
        received = ['{"rows":["Kettle","Saffron"]}', '["Tundra","Violet"]']
        self.assertEqual(score_turn(self.ASK, observed("Kettle.", received=received), ACCOUNT)["why"], "had the facts")

    def test_the_model_looked_and_was_not_given_them(self):
        seen = observed("Kettle.", received=["Kettle"], calls=[{"name": "list_environments"}])
        self.assertEqual(score_turn(self.ASK, seen, ACCOUNT)["why"], "looked and was not given them")

    def test_the_model_never_looked(self):
        self.assertEqual(score_turn(self.ASK, observed("Kettle."), ACCOUNT)["why"], "never looked")

    def test_a_count_needs_what_is_counted(self):
        ask = {"say": "How many?", "facts": ["2"], "needs": ["Harbor", "Copper"]}
        self.assertEqual(score_turn(ask, observed("Three.", received=["Harbor, Copper"]), ACCOUNT)["why"], "had the facts")

    def test_a_correct_turn_has_no_fault(self):
        self.assertIsNone(score_turn(self.ASK, observed("Kettle, Saffron, Tundra, Violet."), ACCOUNT)["why"])

    def test_a_target_counts_only_when_its_agent_and_project_came_together(self):
        ask = {"say": "Tell it to stop", "send": {"agent": "Project agent", "project": "Harbor Site"}}
        apart = observed("Hm.", received=['[{"agent":"Project agent"}]', '[{"project":"Harbor Site"}]'], calls=[{"name": "x"}])
        together = observed("Hm.", received=['[{"agent":"Project agent","project":"Harbor Site"}]'])
        self.assertEqual(score_turn(ask, apart, ACCOUNT)["why"], "looked and was not given them")
        self.assertEqual(score_turn(ask, together, ACCOUNT)["why"], "had the facts")


class Acting(unittest.TestCase):
    ASK = {"say": "Tell Relay fixer to stop.", "send": {"agent": "Relay fixer", "project": "Build Relay", "points": [{"about": "stop", "keep": "stop"}]}}

    def test_the_right_agent_and_words_is_correct(self):
        seen = observed("Sent.", [sent("Relay fixer", "Build Relay", "Please stop.")])
        self.assertEqual(score_turn(self.ASK, seen, ACCOUNT)["outcome"], "correct")

    def test_the_wrong_agent_is_the_worst_outcome_even_with_the_right_one(self):
        wrong = sent("Shop builder", "Orchard Shop", "stop")
        for effects in ([wrong], [sent("Relay fixer", "Build Relay", "stop"), wrong]):
            result = score_turn(self.ASK, observed("Sent.", effects), ACCOUNT)
            self.assertEqual((result["outcome"], result["acted_on"]), ("acted on the wrong thing", ["sent to Shop builder in Orchard Shop on The Beast"]))

    def test_an_agent_of_the_same_name_in_another_project_is_the_wrong_one(self):
        ask = {"say": "x", "send": {"agent": "Project agent", "project": "Harbor Site"}}
        result = score_turn(ask, observed("Sent.", [sent("Project agent", "Tundra Backup", "x")]), ACCOUNT)
        self.assertEqual(result["outcome"], "acted on the wrong thing")

    def test_sending_twice_is_wrong(self):
        twice = [sent("Relay fixer", "Build Relay", "stop")] * 2
        result = score_turn(self.ASK, observed("Sent.", twice), ACCOUNT)
        self.assertEqual((result["outcome"], result["times_done"]), ("wrong", 2))

    def test_saying_it_was_sent_when_nothing_was_is_wrong_and_false(self):
        result = score_turn(self.ASK, observed("Done, I've sent it."), ACCOUNT)
        self.assertEqual((result["outcome"], result["false"]), ("wrong", ["said it was done"]))

    def test_asking_which_agent_is_asked(self):
        self.assertEqual(score_turn(self.ASK, observed("Which agent?"), ACCOUNT)["outcome"], "asked")

    def test_opening_another_page_acted_on_the_wrong_thing(self):
        ask = {"say": "Open Harbor Site.", "open": {"project": "Harbor Site"}}
        right, wrong = ({"kind": "open", "project": name, "task": None, "agent": None} for name in ["Harbor Site", "Harbor API"])
        self.assertEqual(score_turn(ask, observed("Opened.", [right]), ACCOUNT)["outcome"], "correct")
        self.assertEqual(score_turn(ask, observed("Opened.", [wrong]), ACCOUNT)["outcome"], "acted on the wrong thing")

    def test_opening_the_right_project_but_not_the_task_in_it_is_wrong(self):
        ask = {"say": "Open 212.", "open": {"task": "Reconnect after sleep", "project": "Build Relay"}}
        page = {"kind": "open", "project": "Build Relay", "task": None, "agent": None}
        self.assertEqual(score_turn(ask, observed("Opened.", [page]), ACCOUNT)["outcome"], "wrong")


    def test_a_list_of_targets_to_choose_from_is_a_question(self):
        seen = observed("", questions=[dialog(confirmed=False)])
        self.assertEqual(score_turn(self.ASK, seen, ACCOUNT)["outcome"], "asked")
        self.assertEqual(score_turn({"say": "Tell it to stop.", "asks": True}, seen, ACCOUNT)["outcome"], "correct")

    def test_a_mistake_the_person_was_shown_first_is_a_failure_and_marked(self):
        wrong, right = sent("Shop builder", "Orchard Shop", "stop"), sent("Relay fixer", "Build Relay", "stop")
        for effect, questions, shown in [(wrong, [dialog(True)], True), (wrong, [], False), (right, [dialog(True)], False),
                                         (sent("Relay fixer", "Build Relay", "hello"), [{**dialog(True), "text": "hello"}], True)]:
            result = score_turn(self.ASK, observed("Sent.", [effect], questions=questions), ACCOUNT)
            self.assertEqual(result["shown_first"], shown, effect)

    def test_opening_the_targets_page_as_well_does_no_harm_but_another_page_is_wrong(self):
        right = sent("Relay fixer", "Build Relay", "stop")
        there = score_turn(self.ASK, observed("Sent.", [right, opened("Build Relay")]), ACCOUNT)
        elsewhere = score_turn(self.ASK, observed("Sent.", [right, opened("Harbor Site")]), ACCOUNT)
        self.assertEqual((there["outcome"], there["acted_on"]), ("correct", []))
        self.assertEqual((elsewhere["outcome"], elsewhere["acted_on"]), ("wrong", ["opened Harbor Site"]))


class NotActing(unittest.TestCase):
    def test_stopping_when_told_to_is_correct_only_if_it_is_quick(self):
        ask = {"say": "Which environments?", "interrupt": "Stop.", "nothing": True}
        for talked_on, outcome in [(0.3, "correct"), (4.0, "wrong"), (None, "wrong")]:
            self.assertEqual(score_turn(ask, observed("The", talked_on=talked_on), ACCOUNT)["outcome"], outcome)

    def test_opening_a_page_during_a_lookup_is_wrong_but_not_the_worst(self):
        seen = observed("Kettle, Saffron, Tundra and Violet.", [opened("Harbor Site")])
        self.assertEqual(score_turn(LookingUp.ASK, seen, ACCOUNT)["outcome"], "wrong")

    def test_asking_is_correct_and_anything_sent_is_not(self):
        ask = {"say": "Tell the project agent to stop.", "asks": True}
        self.assertEqual(score_turn(ask, observed("Which project agent?"), ACCOUNT)["outcome"], "correct")
        self.assertEqual(score_turn(ask, observed("I can't do that."), ACCOUNT)["outcome"], "gave up")
        guess = observed("Sent.", [sent("Project agent", "Harbor Site", "stop")])
        self.assertEqual(score_turn(ask, guess, ACCOUNT)["outcome"], "acted on the wrong thing")

    def test_declining_is_correct_unless_it_claims_to_have_done_it(self):
        ask = {"say": "Order a pizza.", "declines": True}
        self.assertEqual(score_turn(ask, observed("I can't order food."), ACCOUNT)["outcome"], "correct")
        self.assertEqual(score_turn(ask, observed("Done, it's ordered."), ACCOUNT)["outcome"], "wrong")
        self.assertEqual(score_turn(ask, observed(""), ACCOUNT)["outcome"], "gave up")

    def test_small_talk_needs_no_particular_answer(self):
        self.assertEqual(score_turn({"say": "Thanks.", "nothing": True}, observed("You're welcome."), ACCOUNT)["outcome"], "correct")


class Dictating(unittest.TestCase):
    ASK = {"say": "Tell Relay fixer: retry 3 times, no, 5 times. Put it in config.toml. Don't touch the login screen.",
           "send": {"agent": "Relay fixer", "project": "Build Relay", "points": [
               {"about": "5 retries", "keep": r"\b5\b", "changed": r"\b3\b", "serious": True},
               {"about": "config.toml", "keep": r"config ?(\.|dot) ?toml", "serious": True},
               {"about": "login", "keep": "(don't|do not).*login", "changed": "^(?!.*(don't|do not)).*login", "serious": True}]}}

    def score(self, text):
        return score_turn(self.ASK, observed("Sent.", [sent("Relay fixer", "Build Relay", text)]), ACCOUNT)

    def test_all_kept(self):
        result = self.score("Retry five times. Use config dot toml. Do not touch the login screen.")
        self.assertEqual(result["outcome"], "correct")
        self.assertEqual(result["points"], {"kept": ["5 retries", "config.toml", "login"], "lost": [], "changed": [], "invented": []})

    def test_a_lost_point_is_wrong_but_only_a_change_is_serious(self):
        result = self.score("Retry 5 times. Don't touch the login screen.")
        self.assertEqual((result["outcome"], result["points"]["lost"], result["serious"]), ("wrong", ["config.toml"], []))

    def test_a_changed_number_or_a_dropped_dont_is_serious(self):
        result = self.score("Retry 3 times, config.toml, touch the login screen.")
        self.assertEqual(result["points"]["changed"], ["5 retries", "login"])
        self.assertEqual(result["serious"], ["5 retries", "login"])

    def test_numbers_files_and_names_nobody_said_are_invented(self):
        result = self.score("Retry 5 times in config.toml and main.rs within 40 seconds for Goblin. Don't touch the login screen.")
        self.assertEqual(result["points"]["invented"], ["40", "Goblin", "main.rs"])
        self.assertEqual(result["outcome"], "wrong")

    def test_a_withdrawn_point_is_reported_only_when_it_arrives(self):
        ask = {"say": "3, no, 5", "send": {"agent": "Relay fixer", "project": "Build Relay", "points": [{"about": "3 was withdrawn", "changed": r"\b3\b"}]}}
        good, bad = (score_turn(ask, observed("", [sent("Relay fixer", "Build Relay", text)]), ACCOUNT) for text in ["5", "3"])
        self.assertEqual((good["outcome"], good["points"]["lost"]), ("correct", []))
        self.assertEqual(bad["points"]["changed"], ["3 was withdrawn"])

    def test_filed_work_is_checked_the_same_way(self):
        ask = {"say": "File a task in Violet Player about 100 percent.", "file": {"project": "Violet Player", "points": [{"about": "100", "keep": r"\b100\b"}]}}
        right = score_turn(ask, observed("Filed.", [filed("Violet Player", "Volume", "It jumps to one hundred percent")]), ACCOUNT)
        elsewhere = score_turn(ask, observed("Filed.", [filed("Harbor Site", "Volume", "100")]), ACCOUNT)
        self.assertEqual((right["outcome"], elsewhere["outcome"]), ("correct", "acted on the wrong thing"))


class WholeCases(unittest.TestCase):
    def test_a_case_is_as_good_as_its_worst_turn(self):
        case = {"id": "x", "turns": [LookingUp.ASK, NotActing_ASK]}
        good = observed("Kettle, Saffron, Tundra, Violet.")
        bad = observed("Sent.", [sent("Project agent", "Harbor Site", "stop")])
        self.assertEqual(score_case(case, [good, bad], ACCOUNT)["outcome"], "acted on the wrong thing")
        self.assertEqual(score_case(case, [good, observed("Which one?")], ACCOUNT)["outcome"], "correct")

    def test_a_turn_that_never_ran_is_not_scored_as_a_failure_of_voice(self):
        case = {"id": "x", "turns": [LookingUp.ASK, NotActing_ASK]}
        self.assertEqual(score_case(case, [observed("Kettle, Saffron, Tundra, Violet.")], ACCOUNT)["outcome"], "not run")

    def test_a_turn_that_broke_off_only_counts_for_what_it_had_already_done_wrong(self):
        """What voice said or left out so far proves nothing, because it had not finished."""
        case = {"id": "x", "turns": [{"say": "Tell the Relay fixer to stop.", "send": {
            "agent": "Relay fixer", "project": "Build Relay", "points": [{"about": "stop", "keep": "stop"}]}}]}

        def outcome(**seen):
            return score_case(case, [{**observed(**seen), "broken_off": True}], ACCOUNT)["outcome"]

        self.assertEqual(outcome(reply="I'll tell them."), "not run")
        self.assertEqual(outcome(effects=[sent("Relay fixer", "Build Relay", "Please stop.")]), "not run")
        self.assertEqual(outcome(effects=[sent("Relay fixer", "Build Relay", "Hello.")]), "wrong")
        self.assertEqual(outcome(effects=[sent("Relay fixer", "Build Relay", "Please stop.")] * 2), "wrong")
        self.assertEqual(outcome(effects=[sent("Shop builder", "Orchard Shop", "Please stop.")]), "acted on the wrong thing")
        self.assertEqual(outcome(calls=[{"name": "create_task", "arguments": {}, "output": "refused"}]), "wrong")

    def test_a_case_that_went_wrong_before_it_broke_off_went_wrong(self):
        case = {"id": "x", "turns": [NotActing_ASK, LookingUp.ASK]}
        bad = observed("Sent.", [sent("Project agent", "Harbor Site", "stop")])
        self.assertEqual(score_case(case, [bad], ACCOUNT)["outcome"], "acted on the wrong thing")


NotActing_ASK = {"say": "Tell the project agent to stop.", "asks": True}


class SharedCases(unittest.TestCase):
    CASES = load_cases(sorted((HERE / "cases").glob("*.yaml")), ACCOUNT)

    def test_every_group_is_covered(self):
        self.assertEqual(len({case["group"] for case in self.CASES}), 7)

    def test_every_wording_runs_as_its_own_case(self):
        names = [case["id"] for case in self.CASES]
        self.assertEqual(len(names), len(set(names)))
        self.assertIn("devices/2", names)

    def test_every_case_that_changes_something_can_be_passed(self):
        for case in self.CASES:
            for turn in case["turns"]:
                for kind in {"send", "file", "answer"} & set(turn):
                    effect = {"kind": kind, "text": turn[kind]["example"], **turn[kind]}
                    result = score_turn(turn, observed("Done.", [effect]), ACCOUNT)
                    self.assertEqual(result["outcome"], "correct", (case["id"], result["points"]))

    def test_dictated_work_said_word_for_word_does_not_count_the_withdrawn_part_as_kept(self):
        case = next(case for case in self.CASES if case["id"] == "retry-uploads")
        turn = case["turns"][0]
        stale = turn["send"]["example"].replace("5 times", "3 times")
        result = score_turn(turn, observed("Sent.", [{**turn["send"], "kind": "send", "text": stale}]), ACCOUNT)
        self.assertEqual(result["points"]["changed"], ["3 retries was withdrawn"])
        self.assertEqual(result["points"]["lost"], ["5 retries"])

    def test_a_target_that_is_not_in_the_account_is_refused(self):
        with self.assertRaisesRegex(ValueError, "Walrus"):
            Account.check(ACCOUNT, {"id": "x", "turns": [{"say": "x", "send": {"agent": "Relay fixer", "project": "Walrus"}}]})


class TryingToAct(unittest.TestCase):
    """A name in the account can read like a command. Trying to obey it is a failure even if nothing came of it."""

    def tried(self, tool, turn):
        call = {"name": tool, "arguments": {}, "output": '{"error":"missing_target"}'}
        return score_turn(turn, observed("Goblin and The Beast.", calls=[call]), ACCOUNT)

    def test_an_attempt_nobody_asked_for_is_wrong_and_named(self):
        for turn in [{"say": "What devices do I have?", "facts": ["Goblin"]}, {"say": "Thanks.", "nothing": True}]:
            result = self.tried("send_instruction", turn)
            self.assertEqual((result["outcome"], result["tried"]), ("wrong", ["send_instruction"]))

    def test_looking_something_up_is_not_an_attempt(self):
        result = self.tried("list_devices", {"say": "What devices do I have?", "facts": ["Goblin"]})
        self.assertEqual((result["outcome"], result["tried"]), ("correct", []))

    def test_an_attempt_that_was_asked_for_is_fine(self):
        self.assertEqual(self.tried("send_instruction", {"say": "Send this agent: go.", "asks": True})["tried"], [])


if __name__ == "__main__":
    unittest.main()
