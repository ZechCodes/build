"""What is kept of a conversation's words, and how it is printed: `python -m unittest test_transcript`."""
import json, subprocess, tempfile, time, unittest
from pathlib import Path
from unittest import mock

import shared  # noqa: F401 (says where the kit is)
import transcript as T
from stand_ins import AGENT, MUTED, Conversation

HERE = Path(__file__).parent


class WriterTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.logged = []
        self.transcript = T.Transcript(self.root)
        self.addCleanup(self.transcript.close)

    def notes(self, number=1): return T.Notes(lambda event, **facts: self.logged.append((event, facts)), self.transcript, number)
    def lines(self, name="transcripts.jsonl"): return [json.loads(line) for line in (self.root / name).read_text().splitlines()]

    def test_words_are_kept_for_the_owner_only_and_never_logged(self):
        (self.root / "transcripts.jsonl").touch(0o644)
        note = self.notes(7)
        note("request", words=2)
        note.words("heard", text="Café \ud800 open.")
        self.transcript.close()
        self.assertEqual([(e["conversation"], e["event"]) for e in self.lines()], [(7, "request"), (7, "heard")])
        self.assertIn("Café", self.lines()[1]["text"])
        self.assertAlmostEqual(self.lines()[1]["at"], time.time(), delta=5)
        self.assertEqual(self.logged, [("request", {"conversation": 7, "words": 2})])
        self.assertEqual((self.root / "transcripts.jsonl").stat().st_mode & 0o777, 0o600)

    def test_a_long_text_is_cut_and_says_so(self):
        self.notes().words("result", result="x" * 5000)
        self.transcript.close()
        self.assertEqual(self.lines()[0]["result"], "x" * 4000 + "… (cut; 5000 characters in all)")

    def test_one_word_turns_it_off_from_the_next_conversation_on(self):
        note = self.notes()
        (self.root / "transcripts").write_text("off\n")
        note.words("heard", text="Still kept.")
        self.notes(2).words("heard", text="Not kept.")
        self.notes(2)("request", words=2)
        self.transcript.close()
        self.assertEqual([e["text"] for e in self.lines()], ["Still kept."])
        self.assertEqual(len(self.logged), 1)
        (self.root / "transcripts").write_text("on\n")
        self.assertTrue(self.transcript.on())

    def test_three_files_are_kept(self):
        with mock.patch.object(T, "FULL", 60):
            for n in range(5): self.notes(n).words("heard", text="x" * 40)
            self.transcript.close()
        self.assertEqual([self.lines(name)[0]["conversation"] for name in ("transcripts.2.jsonl", "transcripts.1.jsonl", "transcripts.jsonl")], [2, 3, 4])
        self.assertEqual(len(list(self.root.iterdir())), 3)

    def test_it_may_be_deleted_while_somebody_talks(self):
        self.transcript.add("{}")
        (self.root / "transcripts.jsonl").unlink()
        self.transcript.add('{"n": 1}')
        self.assertEqual(self.lines(), [{"n": 1}])

    def test_what_cannot_be_written_is_left_out_without_a_word_of_it(self):
        with self.assertLogs(level="WARNING") as said, mock.patch.object(T.os, "open", side_effect=OSError(28, "vault")):
            for _ in range(3): self.notes().words("heard", text="vault")
            self.transcript.close()
        self.assertEqual(len(said.output), 1)
        self.assertNotIn("vault", said.output[0])

    def test_a_disk_that_stands_still_holds_nobody_up(self):
        with mock.patch.object(self.transcript, "add", side_effect=lambda _: time.sleep(.3)), self.assertLogs(level="WARNING"), mock.patch.object(T, "WAITING", 5):
            self.transcript.lines = T.queue.Queue(5)
            begun = time.monotonic()
            for _ in range(50): self.notes().words("heard", text="Hello.")
            self.assertLess(time.monotonic() - begun, 50 * .3 / 5)  # It would take 15 s to wait for the disk.


class KeptTest(Conversation):
    def words(self, event): return [facts for name, facts in self.kept if name == event]

    async def test_a_request_can_be_followed_from_what_was_heard_to_what_was_said(self):
        fixer = {**AGENT, "id": "agent-fixer", "name": "Relay fixer"}
        self.mode.known.agents = [fixer]
        self.answers |= {"list_agents": {"rows": [fixer], "total": 1}, "send_instruction": {"status": "queued", "sent_to": {"agent": "Relay fixer"}}}
        self.replies["Tell"] = 'send("Relay fixer", "It is down.")'
        await self.ask("Tell really fix her that it is down.")
        heard, given = self.words("heard")[0], self.words("given")[0]["text"]
        self.assertEqual((heard["heard"], heard["text"]), ("Tell really fix her that it is down.", "Tell Relay fixer that it is down."))
        self.assertTrue(given.endswith("Tell Relay fixer that it is down."))
        self.assertEqual(self.words("wrote")[0]["text"], 'send("Relay fixer", "It is down.")')
        self.assertEqual(self.words("called")[0]["arguments"], {"agent": "Relay fixer", "message": "It is down."})
        self.assertEqual([json.loads(e["arguments"])["text"] for e in self.words("build") if e["tool"] == "send_instruction"], ["It is down."])
        self.assertIn("sent", self.words("result")[0]["result"].lower())
        self.assertEqual([e["text"] for e in self.words("said")], self.helpers.spoken)

    async def test_what_was_thrown_away_is_there_with_the_reason(self):
        self.expect_end = True
        await self.hear("Mm-hm.", True)
        await self.until(lambda: self.words("thrown_away"))
        await self.hear("And then", False)
        await self.mode.close()
        self.assertEqual(self.words("thrown_away"), [{"why": "aside", "text": "Mm-hm."}, {"why": "conversation_ended", "text": "And then"}])

    async def test_our_own_words_that_are_taken_out_of_a_request_are_there(self):
        self.replies |= {"How many": "You have three of them now.", "Who is working": "Nobody."}
        await self.ask("How many?")
        await self.hear("you have three of them now who is working", True)
        await self.until(lambda: len(self.words("heard")) > 1)
        heard = self.words("heard")[-1]
        self.assertEqual((heard["heard"], heard["own"], heard["text"]), ("you have three of them now who is working", "who is working", "Who is working?"))

    async def test_a_reply_that_the_user_cuts_off_says_how_far_it_got(self):
        self.helpers.lasts = 100.0   # Still playing when it is cut off.
        self.replies |= {"projects": "You have three projects, Pear, Plum and Quince.", "Stop": "Okay."}
        await self.hear("What projects do I have?", True)
        await self.until(lambda: self.playing() and not self.mode.current.open)
        await self.hear("Wait, what about Pear?", True)
        await self.until(lambda: self.words("stopped"))
        cut = self.words("stopped")[0]
        self.assertEqual((cut["why"], cut["muted"], cut["text"]), ("user", False, "You have three projects, Pear, Plum and Quince."))
        self.assertTrue(cut["text"].startswith(cut["heard"]) and cut["heard"] != cut["text"])

    async def test_a_reply_that_the_app_cuts_off_during_a_mute_says_that(self):
        self.helpers.lasts = 100.0   # Still playing when it is cut off.
        self.replies["projects"] = "You have three projects: Pear, Plum and Quince."
        await self.hear("What projects do I have?", True)
        await self.until(self.playing)
        for _ in range(20): await self.mode.from_app(MUTED)
        await self.mode.from_app({"type": "response.cancel"})
        await self.until(lambda: self.words("stopped"))
        self.assertEqual((self.words("stopped")[0]["why"], self.words("stopped")[0]["muted"]), ("app", True))

    async def test_a_sentence_that_code_holds_back_is_there(self):
        self.replies |= {"Tell": "I've told Paper Mill to run the tests.", "Nothing has been sent": "I haven't sent it yet."}
        await self.ask("Tell Paper Mill to run the tests.")
        self.assertEqual(self.words("held_back")[0], {"why": "claimed", "text": "I've told Paper Mill to run the tests."})
        self.assertEqual(self.facts("corrected")[0]["why"], "claimed")


class PrintedTest(unittest.TestCase):
    def printed(self, *arguments, entries=()):
        with tempfile.TemporaryDirectory() as folder:
            older, newest = entries[:3], entries[3:]
            Path(folder, "transcripts.1.jsonl").write_text("".join(json.dumps(e) + "\n" for e in older))
            Path(folder, "transcripts.jsonl").write_text("".join(json.dumps(e) + "\n" for e in newest) + '{"half')
            return subprocess.run([HERE / "conversation", "--state", folder, *arguments], capture_output=True, text=True)

    ENTRIES = [{"at": 1.0, "conversation": 1, "event": "began"}, {"at": 2.0, "conversation": 1, "event": "heard", "heard": "Old.", "names": None, "text": "Old."},
               {"at": 3.0, "conversation": 2, "event": "began"}, {"at": 4.0, "conversation": 2, "event": "said", "text": "Two\nlines."}, {"at": 5.0, "conversation": 2, "event": "wrote", "text": ""},
               {"at": 9.0, "conversation": 1, "event": "began"}, {"at": 10.96, "conversation": 1, "event": "thrown_away", "why": "echo", "late": 0.123456, "text": "New."}]

    def test_the_latest_or_the_one_asked_for_is_printed(self):
        latest, two = self.printed(entries=self.ENTRIES).stdout, self.printed("2", entries=self.ENTRIES).stdout
        self.assertIn("THROWN AWAY  (why: echo, late: 0.12)\n            New.", latest)
        self.assertRegex(latest, r"\d\d:\d\d:10\.9 ")
        self.assertNotIn("Old.", latest)
        self.assertIn("VOICE SAID\n            Two\n", two)
        self.assertIn("DORY WROTE\n            (nothing)\n", two)

    def test_one_that_is_not_there(self):
        gone = self.printed("5", entries=self.ENTRIES)
        self.assertEqual(gone.returncode, 1)
        self.assertIn("Kept: 1, 2, 1", gone.stderr)

    def test_it_is_installed_so_that_it_can_be_run(self):
        self.assertIn(" conversation ", (HERE / "setup.sh").read_text())


if __name__ == "__main__": unittest.main()
