"""Which program hears, and what it is told."""
import asyncio, io, json, struct, tempfile, types, unittest
from pathlib import Path
from unittest import mock

import helpers
from ears import NAMES


class HelpersTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state, self.notes = Path(folder.name), []

    def made(self, choice=None):
        if choice is not None: (self.state / "ears").write_text(choice)
        it = helpers.Helpers(lambda event, **facts: self.notes.append((event, facts)), self.state)
        it.ears = types.SimpleNamespace(stdin=io.BytesIO())
        return it

    def test_parakeet_hears_unless_another_is_chosen(self):
        self.assertEqual(helpers.Helpers(None).kind, "parakeet")
        for choice, kind in ((None, "parakeet"), ("nemotron\n", "nemotron"), ("Parakeet", "parakeet"), ("../x", "parakeet"), ("", "parakeet")):
            self.assertEqual(self.made(choice).kind, kind)

    async def test_the_chosen_one_is_started_and_has_to_be_installed(self):
        for choice, file in (("parakeet", "ears.nemo"), ("nemotron", "nemotron.nemo")):
            it, ran = self.made(choice), []
            async def run(*command):
                ran.append(command)
                async def lines(): yield b'{"ready": true}'
                return types.SimpleNamespace(stdout=lines())
            it.run = run
            with mock.patch.object(helpers, "MODELS", self.state):
                (self.state / "ears").unlink()
                (self.state / "ears").mkdir()
                with self.assertRaises(LookupError): await it.start()
                (self.state / file).touch()
                await it.start()
                (self.state / "ears").rmdir()
            self.assertEqual((ran, self.notes[-1]), ([(helpers.SANDBOX, helpers.HERE / "ears.py", file, choice)], ("ears_ready", {"kind": choice})))

    def test_new_names_are_passed_on_once(self):
        it = self.made("nemotron")
        for names in (["Laptop", "Relay fixer", "Laptop"], ["Laptop"], ["Relay fixer", "Attic"]): it.favour(names)
        sent, told = io.BytesIO(it.ears.stdin.getvalue()), []
        while head := sent.read(4):
            size, = struct.unpack("<I", head)
            self.assertTrue(size & NAMES)
            told.append(json.loads(sent.read(size & ~NAMES)))
        self.assertEqual(told, [["Laptop", "Relay fixer"], ["Relay fixer", "Attic"]])
        self.assertEqual(self.notes, [("names_favoured", {"names": 2})] * 2)

    def test_parakeet_gets_no_names(self):
        it = self.made()
        it.favour(["Laptop"])
        self.assertEqual((it.ears.stdin.getvalue(), self.notes), (b"", []))

    def test_it_knows_how_long_ago_the_sound_began_that_the_words_were_heard_in(self):
        it = self.made()
        it.listen(None)
        it.hear(bytes(4 * 48_000))
        it.on_line(1, 3 * helpers.RATE, "tell mira", since=2 * helpers.RATE)
        self.assertEqual(it.span, 2)
        it.on_line(1, 4 * helpers.RATE)
        it.hear(bytes(48_000))
        self.assertEqual(it.span, 3)
        it.start_again()
        it.hear(bytes(48_000))
        self.assertEqual(it.span, 1)

    def test_the_scores_of_the_words_are_passed_on(self):
        it, told = self.made(), []
        it.listen(lambda *words: told.append(words))
        it.on_line(1, 10, "tell mira", scores=[1, .4])
        it.on_line(1, 20, "tell mira", end=True)
        self.assertEqual(told, [("tell mira", False, [1, .4]), ("tell mira", True, ())])

    async def test_reset_drops_late_words_even_after_new_audio_arrives(self):
        it, told = self.made(), []
        it.listen(lambda *words: told.append(words))
        earlier = it.conversation
        it.start_again()
        it.hear(bytes(1920))

        async def lines():
            yield b'{"ready": true}'
            for generation, text in ((earlier, "delayed damaged words"), (it.conversation, "first intact request")):
                yield json.dumps({"n": generation, "until": 960, "words": text, "end": True}).encode()

        it.ears.stdout = lines()
        await it.read_ears(asyncio.get_running_loop().create_future())
        self.assertEqual(told, [("first intact request", True, ())])


if __name__ == "__main__": unittest.main()
