"""What doctor finds out about the chat server."""
import unittest
from pathlib import Path

from installer_stand_ins import ANSWER, CALL, OneComputer
from installer import chat, settings
from installer.trouble import Trouble


class TheChatServer(OneComputer):
    def check(self): return chat.check(settings.read(self.settings, "desk"))

    def refused(self, why):
        with self.assertRaises(Trouble) as refused: self.check()
        self.assertIn(why, str(refused.exception))
        self.assertIn('See "The chat server"', str(refused.exception))

    def test_a_good_one(self):
        self.assertIsNone(self.check())
        self.assertEqual([one["id_slot"] for one in self.chat.asked], [1, 1])   # Not the place in which a conversation is.
        self.assertIn("Paint the fence", self.chat.asked[1]["messages"][-1]["content"])

    def test_it_isnt_there(self):
        self.chat.close()
        self.refused("Is it running?")
        Path(self.runtime / "dory/server.sock").unlink()
        self.refused("Start it first")

    def test_others_can_reach_it(self):
        (self.runtime / "dory").chmod(0o755)
        self.refused("chmod 700")

    def test_what_is_there_isnt_a_socket(self):
        (self.runtime / "dory/server.sock").unlink()
        (self.runtime / "dory/server.sock").write_text("")
        self.refused("isn't a socket")

    def test_it_isnt_as_it_has_to_be(self):
        for path, answer, why in (("/health", (503, {}), "still loading"), ("/health", (404, {}), "isn't llama.cpp's"), ("/v1/models", (200, {"data": [{"id": "other"}]}), "--alias dory"),
                                  ("/v1/models", (401, {}), "which model"), ("/v1/models", (200, ["?"]), "aren't those of"),
                                  ("/props", (200, {"total_slots": 1, "default_generation_settings": {"n_ctx": 16384}}), "--parallel 2"),
                                  ("/props", (200, {"total_slots": 2, "default_generation_settings": {"n_ctx": 4096}}), "--ctx-size 16384"),
                                  ("/v1/chat/completions", (400, {"error": "secret"}), "refused a request")):
            with self.subTest(path=path, answer=answer):
                before = dict(self.chat.answers)
                self.chat.answers[path] = answer
                self.refused(why)
                self.chat.answers = before

    def test_the_model_doesnt_use_tools(self):
        for says, why in ((["I can't do that.", ANSWER], "doesn't call tools"), (['search(kind="agent")', ANSWER], "doesn't call tools"), (["search(", ANSWER], "doesn't call tools"),
                          ([CALL, CALL], "doesn't answer"), ([CALL, ""], "doesn't answer")):
            with self.subTest(says):
                self.chat.says, self.chat.asked = says, []
                self.refused(why)


if __name__ == "__main__": unittest.main()
