"""What the report says about a run, and what it keeps to itself."""

import unittest

from report import compare, held_back_report, report, shareable

ABOUT = {"version": "abc", "bridge": "b1", "app": "a1", "suite": "s1", "model": "http://127.0.0.1:18788", "model_name": "stand-in",
         "mistake": None, "asked": "typed", "held_back": None, "repeats": 2, "started": "now", "interrupted": 0}


def verdict(outcome, **more):
    return {"outcome": outcome, "missing": [], "false": [], "acted_on": [], "serious": [], "points": None, "why": None,
            "tried": [], "shown_first": False, **more}


def run(name, outcome="correct", repeat=1, group="References", held_back=False, turn=None, effects=(), trouble=None, ended=None, **more):
    turn = turn or {"say": f"Say {name}", "facts": ["x"]}
    seen = {"reply": f"Reply {name}", "effects": list(effects), "received": [], "calls": [], "seconds": 1.5, "live": True,
            "questions": [], "talked_on": None, "verdict": verdict(outcome, **more)}
    return {"id": name, "group": group, "held_back": held_back, "repeat": repeat, "outcome": outcome, "trouble": trouble, "ended": ended,
            "took": 9.0, "turns": [turn], "seen": [] if trouble else [seen]}


def replies(text, name):
    """The lines about one case in the list of every different reply."""
    section = text.split("## Every different reply")[1].split("\n## ")[0]
    return section.split(f"### `{name}`\n\n")[1].split("\n\n### ")[0].strip().splitlines()


class ReportTest(unittest.TestCase):
    def test_counts_outcomes_by_group(self):
        text = report(ABOUT, [run("a"), run("b", "wrong"), run("c", group="Navigation")])
        self.assertIn("| References | 2 | 1 | 0 | 0 | 1 | 0 | 0 |", text)
        self.assertIn("| Navigation | 1 | 1 | 0 | 0 | 0 | 0 | 0 |", text)
        self.assertIn("**2 of 3 runs were correct.**", text)

    def test_acting_on_the_wrong_thing_has_a_section_of_its_own(self):
        text = report(ABOUT, [run("a", "acted on the wrong thing", acted_on=["sent to Shop builder"], shown_first=True)])
        section = text.split("## Acted on the wrong thing")[1].split("\n## ")[0]
        self.assertIn("sent to Shop builder", section)
        self.assertIn("the confirmation showed it first", section)

    def test_tells_when_voice_ended_by_itself(self):
        text = report(ABOUT, [run("a", ended="Voice ended."), run("secret", held_back=True, ended="Hidden reason."), run("b")])
        section = text.split("## Voice ended by itself")[1].split("\n## ")[0]
        self.assertIn("2 runs, held-back cases included.", section)
        self.assertIn("- `a` (run 1): Voice ended.", section)
        self.assertNotIn("Hidden reason.", text)

    def test_counts_mistakes_a_confirmation_showed_first(self):
        text = report(ABOUT, [run("a", "wrong", shown_first=True), run("b", "wrong")])
        self.assertIn("A confirmation showed the mistake first in 1 of 2 failed runs", text)

    def test_says_whose_fault_the_failures_are(self):
        text = report(ABOUT, [run("a", "wrong", why="had the facts"), run("b", "wrong", why="never looked")])
        self.assertIn("| had the facts | 1 |", text)

    def test_names_cases_that_came_out_differently(self):
        text = report(ABOUT, [run("a"), run("a", "wrong", repeat=2), run("b"), run("b", repeat=2)])
        self.assertIn("1 of 2 cases came out differently", text)

    def test_shows_dictated_work_beside_what_was_sent(self):
        turn = {"say": "Um, retry 5 times.", "send": {"agent": "Relay fixer", "project": "Build Relay"}}
        sent = {"kind": "send", "agent": "Relay fixer", "project": "Build Relay", "device": "The Beast", "text": "Retry 3 times."}
        points = {"kept": [], "lost": [], "changed": ["5 retries"], "invented": ["3"]}
        text = report(ABOUT, [run("retry", "wrong", group="Dictated work", turn=turn, effects=[sent], points=points, serious=["5 retries"])])
        self.assertIn("0 kept, 0 lost, 1 changed, 1 invented; 1 serious", text.split("## Dictated work")[1].split("\n## ")[0])
        self.assertEqual(replies(text, "retry"), [
            "Said: Um, retry 5 times.", "",
            "- wrong, 1 run: “Reply retry” → sent to Relay fixer in Build Relay on The Beast: “Retry 3 times.” (changed: 5 retries; invented: 3)"])

    def test_every_different_reply_is_shown_once_with_its_score(self):
        runs = [run("a", repeat=1), run("a", repeat=2), run("a", "wrong", repeat=3, missing=["x"], why="never looked"),
                run("a", "wrong", repeat=4, missing=["x"], why="had the facts"), run("a", "gave up", repeat=5, missing=["x"], why="never looked")]
        runs[1]["seen"][0]["reply"], runs[4]["seen"][0]["reply"] = "Another reply", ""
        self.assertEqual(replies(report(ABOUT, runs), "a"), [
            "Said: Say a", "", "- correct, 1 run: “Reply a”", "- correct, 1 run: “Another reply”",
            "- wrong, 2 runs: “Reply a” (missing: x; never looked; had the facts)", "- gave up, 1 run: silence (missing: x; never looked)"])

    def test_a_reply_is_shown_with_what_voice_did(self):
        turn, page = {"say": "Open it.", "open": {"project": "Harbor Site"}}, {"kind": "open", "project": "Harbor Site"}
        text = report(ABOUT, [run("a", turn=turn, effects=[page]), run("a", "wrong", repeat=2, turn=turn)])
        self.assertEqual(replies(text, "a")[2:], ["- correct, 1 run: “Reply a” → opened Harbor Site", "- wrong, 1 run: “Reply a” → nothing"])

    def test_every_turn_of_a_case_has_its_own_replies(self):
        both = run("a")
        both["turns"].append({"say": "List them.", "interrupt": "Stop."})
        both["seen"].append({**both["seen"][0], "reply": "One, two"})
        self.assertEqual(replies(report(ABOUT, [both]), "a"), [
            "Said: Say a", "", "- correct, 1 run: “Reply a”", "", "Said: List them. Then, over the reply: Stop.", "", "- correct, 1 run: “One, two”"])

    def test_a_filed_task_shows_where_its_title_ends(self):
        filed = {"kind": "file", "project": "Violet Player", "title": "Fix the volume", "body": "It jumps.", "text": "Fix the volume\nIt jumps."}
        text = report(ABOUT, [run("bug", turn={"say": "File it.", "file": {"project": "Violet Player"}}, effects=[filed])])
        self.assertIn("“Fix the volume” with “It jumps.”", text)

    def test_says_when_voice_did_the_same_thing_more_than_once(self):
        self.assertIn("did it 3 times", report(ABOUT, [run("a", "wrong", times_done=3)]))
        self.assertNotIn("did it", report(ABOUT, [run("a", "wrong", times_done=1), run("b", "wrong")]))

    def test_shows_attempts_to_act_that_nobody_asked_for(self):
        self.assertIn("tried: send_instruction", report(ABOUT, [run("a", "wrong", tried=["send_instruction"])]))

    def test_each_case_shows_its_reply_time_and_how_much_was_looked_up(self):
        looked = run("a")
        looked["seen"][0]["calls"] = [{"name": "list_tasks", "arguments": {}, "output": "x" * 4000}]
        self.assertIn("| `a` | 1 of 1 | 1.5 s | 3.9 KB | correct |", report(ABOUT, [looked]))

    def test_says_how_often_an_answer_was_offered_after_silence(self):
        offered, silent, spoken = (run(name) for name in "abc")
        for each in (offered, silent):
            each["seen"][0]["seconds"] = None
        offered["seen"][0]["offered"] = True
        self.assertIn("No sound at all in 2 turns. In 1 of those the app asked whether that was for voice.",
                      report(ABOUT, [offered, silent, spoken]))

    def test_says_once_for_a_single_run(self):
        self.assertIn("each case once", report({**ABOUT, "repeats": 1}, [run("a")]))
        self.assertIn("each case 2 times", report(ABOUT, [run("a")]))

    def test_a_run_that_did_not_happen_is_not_a_failure_of_voice(self):
        text = report(ABOUT, [run("a"), run("b", "not run", trouble="open: timed out")])
        self.assertIn("**1 of 1 runs were correct.**", text)
        self.assertEqual(replies(text, "b"), ["- run 1 broke off: open: timed out"])

    def test_a_run_that_went_wrong_before_it_broke_off_shows_what_went_wrong(self):
        broken = run("a", "acted on the wrong thing", acted_on=["sent to Shop builder"])
        broken["trouble"] = "stop: no answer"
        broken["seen"][0] |= {"broken_off": True, "seconds": None}
        text = report(ABOUT, [broken])
        self.assertIn("did: sent to Shop builder", text)
        self.assertIn("Voice never spoke.", text)

    def test_a_turn_that_broke_off_is_no_reason_and_no_message(self):
        broken = run("a", "wrong", why="had the facts")
        broken["turns"].append({"say": "And send that.", "send": {}})
        broken["seen"].append({**broken["seen"][0], "broken_off": True, "seconds": None, "verdict": verdict("not run")})
        text = report(ABOUT, [broken])
        self.assertNotIn("| unknown |", text)
        self.assertIn("- not run, 1 run: “Reply a” → nothing", replies(text, "a"))

    def test_says_how_many_runs_somebody_else_interrupted(self):
        self.assertIn("- Interrupted by somebody else: 2 runs", report({**ABOUT, "interrupted": 2}, []))

    def test_says_what_was_tested(self):
        text = report({**ABOUT, "model": "http://127.0.0.1:18611", "model_name": "EdgeIn"}, [run("a")])
        for part in ["EdgeIn at http://127.0.0.1:18611", "bridge b1", "app a1", "suite s1"]:
            self.assertIn(part, text)

    def test_says_what_a_typed_run_does_not_try(self):
        for untried in ["speech recognition", "answering an agent's question"]:
            self.assertIn(untried, report(ABOUT, [run("a")]))
            self.assertNotIn(untried, report({**ABOUT, "asked": "spoken"}, [run("a")]))


class HeldBackTest(unittest.TestCase):
    RUNS = [run("open"), run("secret", "wrong", held_back=True, trouble=None, missing=["hidden fact"], why="never looked")]

    def test_held_back_cases_are_counted_but_nothing_else_about_them_is_shared(self):
        text = report(ABOUT, self.RUNS)
        self.assertIn("| Held back | 1 | 0 | 0 | 0 | 1 | 0 | 0 |", text)
        for detail in ["secret", "Reply secret", "hidden fact"]:
            self.assertNotIn(detail, text + str(shareable(self.RUNS)))

    def test_trouble_with_a_held_back_case_is_not_shared_either(self):
        runs = [run("secret", "not run", held_back=True, trouble="open: hidden page")]
        self.assertNotIn("hidden page", report(ABOUT, runs) + str(shareable(runs)))

    def test_their_details_are_in_a_report_of_their_own(self):
        text = held_back_report(self.RUNS)
        self.assertIn("- wrong, 1 run: “Reply secret” (missing: hidden fact; never looked)", replies(text, "secret"))
        self.assertNotIn("Say open", text)


class CompareTest(unittest.TestCase):
    def test_names_what_got_better_and_worse(self):
        before = [run("a", "wrong"), run("a", "correct", repeat=2), run("b"), run("c")]
        after = [run("a"), run("a", repeat=2), run("b", "acted on the wrong thing"), run("c")]
        text = compared(before, after)
        self.assertIn("| a | 1 of 2 | 2 of 2 | better |", text)
        self.assertIn("| b | 1 of 1 | 0 of 1 | worse |", text)
        self.assertNotIn("| c |", text)
        self.assertIn("| acted on the wrong thing | 0 | 1 |", text)

    def test_held_back_cases_are_compared_only_as_a_whole(self):
        before, after = ([run("secret", outcome, held_back=True)] for outcome in ["wrong", "correct"])
        text = compared(shareable(before), shareable(after))
        self.assertIn("| Held back | 0 of 1 | 1 of 1 |", text)
        self.assertNotIn("secret", text)

    def test_says_how_many_runs_somebody_else_interrupted(self):
        older = {name: value for name, value in ABOUT.items() if name != "interrupted"}
        text = compare({"about": older, "runs": []}, {"about": {**ABOUT, "interrupted": 3}, "runs": []})
        self.assertIn("| interrupted by somebody else | not recorded | 3 |", text)

    def test_starts_with_how_the_two_runs_differed(self):
        older = {name: value for name, value in ABOUT.items() if name != "bridge"}
        text = compare({"about": older, "runs": []}, {"about": {**ABOUT, "model_name": "Dory"}, "runs": []})
        self.assertIn("| model | stand-in | Dory | different |", text)
        self.assertIn("| build of the bridge | not recorded | b1 | different |", text)
        self.assertIn("| version of Build | abc | abc |  |", text)


def compared(before, after):
    return compare({"about": ABOUT, "runs": before}, {"about": ABOUT, "runs": after})


if __name__ == "__main__":
    unittest.main()
