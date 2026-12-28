"""What is said after a change of status: `python -m unittest test_status_told`."""
import unittest

from status_told import CLAIM, told

BULK = {"to": "Closed", "agent": "Mira", "status": "unfinished", "project": "Pear"}


def answer(to="Closed", **more): return {"status": "status_changed", "to": to, "changed": 0, "already_there": 0, "failed": 0, "unknown": 0, "tasks": [], **more}
def bare(*to, **more): return {key: value for key, value in answer(*to, **more).items() if key != "tasks"}
def tasks(outcome, *names, **more): return [{"task": name, "outcome": outcome, **more} for name in names]


class StatusToldTest(unittest.TestCase):
    def says(self, *cases):
        for given, result, sentence in cases:
            with self.subTest(sentence): self.assertEqual(told(given, result), sentence)

    def test_what_was_changed(self):
        self.says(
            (BULK, answer(changed=2, agent="Mira", project="Pear", tasks=tasks("changed", "Paint the gate", "Oil the hinge")), "I closed 2 tasks that Mira had in Pear: Paint the gate and Oil the hinge."),
            (BULK, answer(changed=12, agent="Mira", project="Pear", note="4 more not shown."), "I closed 12 tasks that Mira had in Pear."),
            ({**BULK, "agent": "nobody"}, answer(changed=4, agent="nobody", project="Pear"), "I closed 4 tasks that no agent had in Pear."),
            ({"to": "Done", "task": "#62"}, answer("Done", changed=1, tasks=tasks("changed", "Paint the gate")), "I marked Paint the gate as done."),
            ({"to": "In review", "task": "#62"}, answer("In review", already_there=1, tasks=tasks("already_there", "Paint the gate")), "Paint the gate was already in review."))

    def test_a_job_that_is_half_done_says_which_is_which(self):
        half = answer(changed=3, failed=1, unknown=1, agent="Mira", tasks=tasks("failed", "Paint the gate", reason="Its device is offline.") + tasks("unknown", "Oil the hinge"))
        self.says((BULK, half, "I closed 3 tasks that Mira had. I couldn't change Paint the gate. Its device is offline. I'm not sure whether Oil the hinge was changed. The task list will show it."))

    def test_why_nothing_was_changed(self):
        self.says(
            (BULK, {"error": "status_not_changed", "hint": "Nothing was changed. Their device is offline.", "failed": 2, "changed": 0}, "Nothing was changed. Their device is offline."),
            (BULK, {"error": "task_list_not_read", "hint": "Build could not read all the tasks of Pear."}, "Build could not read all the tasks of Pear."),
            ({"to": "Closed", "task": "#62"}, {"error": "task_not_there", "hint": "Paint the gate is no longer in Pear."}, "Paint the gate is no longer in Pear."),
            (BULK, {"error": "no_task_fits", "hint": "Nothing was changed. No task fits."}, "Nothing was changed. No task fits."),
            (BULK, {"error": "unknown_status", "choices": ["Backlog", "Closed"]}, "Nothing was changed, because there is no such status. You can say Backlog and Closed."),
            (BULK, {"error": "no_exact_match", "hint": "No agent has that name."}, "I haven't changed anything, because I can't find an agent called Mira. What is it called?"),
            (BULK, {"error": "no_exact_match", "hint": "No project has that name.", "choices": [{"name": "Peach"}]}, "I haven't changed anything, because I can't find a project called Pear. Do you mean Peach?"),
            (BULK, {"error": "ambiguous", "hint": "More than one matches."}, "I haven't changed anything yet. Which agent do you mean?"),
            (BULK, {"error": "ambiguous", "hint": "More than one matches.", "choices": [{"name": "Mira", "project": "Pear"}, {"name": "Mira", "project": "Plum"}]}, "I haven't changed anything yet. Do you mean Mira in Pear or in Plum?"))

    def test_without_the_titles(self):
        """Voice may not look things up unasked, so Build only says how many."""
        note = {"note": "Which tasks is left out."}
        self.says(
            ({"to": "Closed", "task": "#62"}, bare(changed=1, **note), "I closed one task."),
            (BULK, bare(changed=3, failed=2, project="Pear", reason="Voice stopped before this one.", **note), "I closed 3 tasks that Mira had in Pear. I couldn't change 2 tasks. Voice stopped before this one."),
            (BULK, bare(failed=1, unknown=1, reason="It is no longer in that project.", **note), "I couldn't change one task. It is no longer in that project. I'm not sure whether one task was changed. The task list will show it."),
            ({"to": "Done", "task": "#62"}, bare("Done", unknown=1, reason="It was reopened."), "I'm not sure whether one task was changed. The task list will show it. It was reopened."))

    def test_a_task_that_was_reopened_and_then_lost(self):
        lost = answer("Done", unknown=1, tasks=tasks("unknown", "Paint the gate", reason="It was reopened."))
        self.says(({"to": "Done", "task": "#62"}, lost, "I'm not sure whether Paint the gate was changed. The task list will show it. It was reopened."))

    def test_a_task_that_isnt_in_the_open_project(self):
        given, start = {"to": "Closed", "task": "#62"}, "I haven't changed anything, because that task isn't in the project open on your screen. "
        elsewhere = lambda *projects: {"error": "task_not_in_open_project", "hint": "Ask which project.", "choices": [{"name": "Paint the gate", "project": project} for project in projects]}
        self.says((given, elsewhere("Plum"), start + "Do you mean the one in Plum?"), (given, elsewhere("Plum", "Quince"), start + "Which project is it in?"), (given, elsewhere(), start + "Which project is it in?"),
                  (given, {"error": "missing_target", "hint": "Nothing says which project. Ask which project they mean, by name."}, "In which project?"))

    def test_a_task_that_build_doesnt_find(self):
        given, unknown = {"to": "Closed", "task": "#62"}, {"error": "no_such_number", "hint": "No task in Pear has the number 62, so nothing was changed. Ask which task they mean."}
        self.says((given, unknown, "No task in Pear has the number 62, so nothing was changed. Which task do you mean?"),
                  ({"to": "Closed", "task": "this task"}, {"error": "missing_target", "hint": "Nothing says which task. Ask which task they mean, by name."}, "I see no task open on your screen. Which task do you mean?"),
                  ({"to": "Closed", "task": "this task"}, {"error": "open_task_changed", "hint": "The open task changed after the user began speaking, so nothing was changed. Ask which task they mean, then use its ID."},
                   "The open task changed after the user began speaking, so nothing was changed. Which task do you mean?"))

    def test_a_reason_that_build_leaves_out(self):
        hint = "That was not done. The reason is left out, because it is about a device that voice may not use any more."
        self.says((BULK, {"error": "not_shared", "hint": hint}, hint), ({"to": "Closed", "task": "#62"}, {"status": "already_done", "repeated": True, "first_result": {"error": "not_shared", "hint": hint}}, hint))

    def test_what_was_done_before_is_told_as_it_ended(self):
        first = answer(changed=1, tasks=tasks("changed", "Paint the gate"))
        self.says(({"to": "Closed", "task": "#62"}, {"status": "already_done", "repeated": True, "first_result": first}, "I closed Paint the gate."),
                  (BULK, {"status": "unknown", "repeated": True}, "I'm not sure whether that was changed. The task list will show it."))

    def test_dorys_own_claims(self):
        for sentence in ("I closed two tasks.", "Let me close them all.", "I've marked it as done.", "All of them have been closed.", "They are now in review.", "I'll close all three tasks in Orchard.", "I will mark it as done."): self.assertTrue(CLAIM.search(sentence), sentence)
        for sentence in ("Mira has two tasks in review.", "Should I close them?", "The window closed task is open.", "I'll close them if you say so.", "I'll look at the closed ones."): self.assertFalse(CLAIM.search(sentence), sentence)


if __name__ == "__main__": unittest.main()
