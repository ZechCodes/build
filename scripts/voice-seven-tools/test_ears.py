"""How sound goes through to Parakeet, with a stand-in for it. It needs numpy, which Parakeet's own Python has."""
import io, struct, unittest

try: import numpy as np
except ImportError as e: raise unittest.SkipTest("needs numpy") from e

import ears

LOUD, SILENT = np.full(1920, .1, "float32"), np.zeros(1920, "float32")  # .08 s.


class Model:
    """Hears a word in every piece of sound."""
    def __init__(self): self.starts, self.pieces = 0, 0

    def start(self, _): self.starts += 1

    def hear(self, _):
        self.pieces += 1
        yield f"word {self.pieces}", False


class ListeningTest(unittest.TestCase):
    def setUp(self):
        self.model, self.told = Model(), []
        self.listening = ears.Listening(self.model, lambda **m: self.told.append(m))

    def test_it_says_how_far_it_is_also_when_nothing_is_heard(self):
        for _ in range(10): self.listening.take(SILENT)
        self.assertEqual((self.told, self.model.pieces), ([{"until": 5760}, {"until": 11520}, {"until": 17280}], 0))

    def test_it_says_words_and_after_a_long_silence_that_they_have_ended(self):
        self.listening.take(LOUD)
        self.assertEqual((self.told[0]["words"], self.told[0]["end"], self.told[0]["until"]), ("word 1", False, 1920))
        for _ in range(round(ears.REST / .08) + 5): self.listening.take(SILENT)
        ended = [m for m in self.told if m.get("end")]
        self.assertEqual((len(ended), self.model.starts, self.listening.resting), (1, 1, True))
        self.listening.take(LOUD)
        self.assertEqual(self.model.starts, 2)


class ReadinessTest(unittest.TestCase):
    def test_only_the_score_of_no_word_is_lowered(self):
        import torch
        layer = torch.nn.Linear(2, 3)
        before = layer.bias.detach().clone()
        ears.hear_more(torch.nn.Sequential(torch.nn.ReLU(), layer))
        self.assertEqual([round(x, 4) for x in (layer.bias - before).tolist()], [0, 0, -ears.READY])


class SoundsTest(unittest.TestCase):
    def pieces(self, *sounds): return b"".join(struct.pack("<I", len(sound)) + sound for sound in sounds)

    def test_a_new_conversation_leaves_out_what_was_waiting(self):
        sounds = ears.Sounds(io.BytesIO(self.pieces(b"", b"old", b"old", b"", b"new")))
        while sounds.n < 2: pass
        self.assertEqual(list(sounds), [(2, b""), (2, b"new")])


if __name__ == "__main__": unittest.main()
