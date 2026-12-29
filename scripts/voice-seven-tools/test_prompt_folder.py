"""The folder with the profiles: `python -m unittest test_prompt_folder`."""
import asyncio, hashlib, json, os, re, tempfile, threading, unittest
from pathlib import Path

import prompt_folder as F
import prompts as P

STANDARD = (P.HERE / "profiles/standard.json").read_bytes()


async def until(true, seconds=3):
    async with asyncio.timeout(seconds):
        while not true(): await asyncio.sleep(.005)


class FolderCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        made = tempfile.TemporaryDirectory()
        self.addCleanup(made.cleanup)
        self.folder = Path(made.name) / "voice-dory"
        (self.folder / "profiles").mkdir(parents=True)
        self.save("standard", "Something that nobody uses.")
        self.choose("standard")
        self.noted, self.counts, self.tokens = [], [], 2000
        self.it = self.prompts()

    def prompts(self): return F.Prompts(self.folder, self.count, lambda event, **facts: self.noted.append((event, facts)))

    async def count(self, profile):
        self.counts.append(profile.id)
        if isinstance(self.tokens, Exception): raise self.tokens
        return 2000 if profile.id == "standard" and self.tokens > P.MOST_TOKENS else self.tokens

    def choose(self, id): (self.folder / "active.json").write_text(json.dumps({"format": 1, "profile": id}))

    def save(self, id, text):
        file = json.loads(STANDARD)
        file["prompt"][0]["text"] = text
        self.write(id, json.dumps(file))

    def write(self, id, text): (self.folder / f"profiles/{id}.json").write_text(text)

    @property
    def status(self): return json.loads((self.folder / "status.json").read_text())

    async def rules(self): return (await self.it.current()).rules

    async def refused(self, *words, uses="standard"):
        it = await self.it.current()
        self.assertEqual((it.id, self.status["in_use"], self.status["loaded"]), (uses, uses, it.hash))
        self.assertRegex(self.status["error"], r"^The .*\.$")
        for word in words: self.assertIn(word, self.status["error"])


class ChoiceTest(FolderCase):
    async def test_the_chosen_profile_is_used_and_told(self):
        self.save("mine", "You are a pirate.")
        self.choose("mine")
        self.assertTrue((await self.rules()).startswith("You are a pirate."))
        kept = self.status
        self.assertRegex(kept.pop("at"), r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertEqual(kept, {"format": 1, "in_use": "mine", "error": None, "tokens": 2000,
                                "loaded": hashlib.sha256((self.folder / "profiles/mine.json").read_bytes()).hexdigest()})

    async def test_standard_is_the_one_that_came_with_the_program(self):
        self.assertEqual(await self.rules(), P.STANDARD.rules)
        self.assertEqual((self.status["in_use"], self.status["loaded"], self.status["tokens"], self.status["error"]), ("standard", hashlib.sha256(STANDARD).hexdigest(), 2000, None))

    async def test_nothing_else_in_the_folder_changes(self):
        def files(): return {str(p.relative_to(self.folder)): p.read_bytes() for p in self.folder.rglob("*") if p.is_file()}
        before = files()
        await self.it.current()
        after = files()
        after.pop("status.json")
        self.assertEqual(after, before)

    async def test_without_a_folder_it_is_standard_and_nothing_is_written(self):
        self.folder = None
        self.it = self.prompts()
        self.assertEqual((await self.it.current()).rules, P.STANDARD.rules)

    async def test_each_mode_has_its_own_standard_and_a_chosen_profile_is_for_all(self):
        self.it.begin_with(P.PLAIN)
        self.assertEqual((await self.it.current()).rules, P.PLAIN.rules)
        self.assertEqual(self.status["in_use"], "plain")
        self.it.begin_with(P.STANDARD)
        self.assertEqual((await self.it.current()).rules, P.STANDARD.rules)
        self.save("short", "Be short.")
        self.choose("short")
        for mode in (P.PLAIN, P.STANDARD):
            self.it.begin_with(mode)
            self.assertIn("Be short.", await self.rules())

    async def test_a_profile_is_loaded_once(self):
        self.save("mine", "One.")
        self.choose("mine")
        first = await self.it.current()
        self.assertIs(await self.it.current(), first)
        self.assertEqual(self.counts, ["mine"])
        self.save("mine", "Two.")
        self.assertTrue((await self.rules()).startswith("Two."))
        self.assertEqual([event for event, _ in self.noted], ["profile_loaded"] * 2)

    async def test_when_it_cannot_be_counted_it_is_used_and_counted_the_next_time(self):
        self.tokens = OSError()
        self.assertIsNone((await self.it.current()).tokens)
        self.assertIsNone(self.status["tokens"])
        self.tokens = 2100
        await self.it.current()
        self.assertEqual(self.status["tokens"], 2100)


class BrokenTest(FolderCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.save("mine", "Mine.")

    async def test_a_broken_profile_leaves_the_last_good_one(self):
        self.choose("mine")
        await self.it.current()
        for text, word in (("{", "JSON"), ('{"format": 2}', "format"), ('{"format": 1}', "prompt"), ("x" * (P.MOST_BYTES + 1), "long")):
            self.write("mine", text)
            await self.refused(word, uses="mine")
        self.save("mine", "Whole again.")
        self.assertTrue((await self.rules()).startswith("Whole again."))
        self.assertIsNone(self.status["error"])

    async def test_a_broken_profile_after_a_start_leaves_standard(self):
        self.write("mine", "{")
        self.choose("mine")
        await self.refused("JSON")
        self.assertEqual([event for event, _ in self.noted], ["profile_refused"])

    async def test_one_with_too_many_tokens_is_refused(self):
        self.choose("mine")
        self.tokens = P.MOST_TOKENS + 1
        await self.refused("4,000")

    async def test_files_that_are_missing(self):
        self.choose("other")
        await self.refused("missing")
        (self.folder / "active.json").unlink()
        await self.refused("active.json", "missing")

    async def test_an_active_file_that_says_nothing_useful(self):
        for text in ("", "[]", '{"format": 3, "profile": "mine"}', '{"format": 1}', '{"format": 1, "profile": 5}'):
            (self.folder / "active.json").write_text(text)
            await self.refused("active.json")

    async def test_an_id_that_leads_elsewhere(self):
        for id in ("../active", "/etc/passwd", "Mine", "mine.json", "", "a/b", "mine\n", "é", "a" * 65):
            self.choose(id)
            await self.refused("ID")

    async def test_links_are_not_followed(self):
        outside = self.folder.parent / "outside.json"
        outside.write_bytes((self.folder / "profiles/mine.json").read_bytes())
        (self.folder / "profiles/link.json").symlink_to(outside)
        self.choose("link")
        await self.refused("plain file")
        (self.folder / "profiles").rename(self.folder.parent / "elsewhere")
        (self.folder / "profiles").symlink_to(self.folder.parent / "elsewhere")
        self.choose("mine")
        await self.refused("plain folder")
        (self.folder / "active.json").unlink()
        (self.folder / "active.json").symlink_to(outside)
        await self.refused("plain file")

    async def test_what_is_no_file_does_not_hold_anyone_up(self):
        os.mkfifo(self.folder / "profiles/pipe.json")
        (self.folder / "profiles/dir.json").mkdir()
        for id in ("pipe", "dir"):
            self.choose(id)
            await self.refused("plain file")

    async def test_a_status_that_is_a_link_is_replaced_and_not_followed(self):
        outside = self.folder.parent / "precious"
        outside.write_text("precious")
        for name in ("status.json", F.NEW_STATUS): (self.folder / name).symlink_to(outside)
        await self.it.current()
        self.assertEqual(self.status["in_use"], "standard")
        self.assertFalse((self.folder / "status.json").is_symlink())
        self.assertEqual(outside.read_text(), "precious")
        self.assertEqual({p.name for p in self.folder.iterdir()}, {"active.json", "profiles", "status.json"})

    async def test_a_folder_that_is_gone_or_cannot_be_written(self):
        self.choose("mine")
        self.folder.chmod(0o500)
        self.addCleanup(lambda: self.folder.exists() and self.folder.chmod(0o700))
        self.assertTrue((await self.rules()).startswith("Mine."))
        self.folder.chmod(0o700)
        self.folder.rename(self.folder.parent / "gone")
        self.assertTrue((await self.rules()).startswith("Mine."))
        self.assertIn("status_failed", [event for event, _ in self.noted])

    async def test_a_disk_that_does_not_answer_is_not_waited_for(self):
        go_on, look = threading.Event(), self.it.look
        self.it.look = lambda: go_on.wait(5) and look()
        self.addCleanup(go_on.set)
        F.LONGEST, kept = .05, F.LONGEST
        self.addCleanup(setattr, F, "LONGEST", kept)
        await self.refused("read")
        go_on.set()

    async def test_no_text_of_a_file_gets_into_the_status_or_the_log(self):
        self.write("mine", '{"format": 1, "prompt": [{"id": "secret-word", "title": 5}], "secret-word": secret-word')
        self.choose("mine")
        await self.refused()
        self.write("mine", '{"format": 1, "prompt": [{"id": "secret-word", "title": 5}]}')
        await self.refused()
        self.assertIsNone(re.search("secret", json.dumps(self.status) + json.dumps(self.noted)))


class WatchTest(FolderCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        F.QUIET, kept = .03, F.QUIET
        self.addCleanup(setattr, F, "QUIET", kept)
        await self.it.current()
        self.idle, self.read = True, []
        async def read(profile): self.read.append(profile.rules.split("\n")[0])
        watching = asyncio.create_task(self.it.watch(lambda: self.idle, read))
        self.addCleanup(watching.cancel)

    async def test_a_changed_profile_is_read_ahead_once(self):
        self.save("mine", "Mine.")
        self.choose("mine")
        await until(lambda: self.read)
        await asyncio.sleep(.15)
        self.assertEqual(self.read, ["Mine."])
        self.assertEqual(self.status["in_use"], "mine")

    async def test_not_while_someone_is_talking(self):
        self.idle = False
        self.save("mine", "Mine.")
        self.choose("mine")
        await asyncio.sleep(.15)
        self.assertEqual((self.read, self.status["in_use"]), ([], "standard"))
        self.idle = True
        await until(lambda: self.read)

    async def test_not_before_the_file_is_quiet(self):
        self.choose("mine")
        for number in range(30):
            self.save("mine", f"Mine {number}.")
            await asyncio.sleep(.01)
        await until(lambda: self.read)
        await asyncio.sleep(.1)
        self.assertEqual(self.read[-1], "Mine 29.")
        self.assertLess(len(self.read), 5)

    async def test_a_broken_one_is_told_at_once_and_nothing_is_read(self):
        self.write("mine", "{")
        self.choose("mine")
        await until(lambda: self.status["error"])
        await asyncio.sleep(.1)
        self.assertEqual(self.read, [])

    async def test_it_goes_on_after_a_failure(self):
        look, self.it.look = self.it.look, lambda: 1 / 0
        await until(lambda: ("watch_failed", {"kind": "ZeroDivisionError"}) in self.noted)
        self.it.look = look
        self.save("mine", "Mine.")
        self.choose("mine")
        await until(lambda: self.read)


if __name__ == "__main__": unittest.main()
