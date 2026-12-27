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


class RememberTest(unittest.TestCase):
    """Rows that slide through a layer are worked out once."""
    def setUp(self):
        import torch
        self.torch, self.worked_out = torch, []
        self.rows = torch.arange(40.).reshape(1, 20, 2)

    def doubled(self, x):
        self.worked_out.append(x.shape[1])
        return x * 2

    def test_only_new_rows_are_worked_out(self):
        layer = ears.remember(self.doubled, kept=6)
        for a, b in ((0, 8), (2, 10), (4, 11), (5, 11)):
            self.assertTrue(self.torch.equal(layer(self.rows[:, a:b]), self.rows[:, a:b] * 2))
        self.assertEqual(self.worked_out, [8, 2, 1, 6])  # The last began elsewhere.

    def test_the_same_rows_again_are_not_worked_out(self):
        layer = ears.remember(self.doubled, kept=6)
        for _ in range(3): self.assertTrue(self.torch.equal(layer(self.rows[:, :9]), self.rows[:, :9] * 2))
        self.assertEqual(self.worked_out, [9])

    def test_other_rows_are_never_taken_for_the_old_ones(self):
        layer = ears.remember(self.doubled, kept=6)
        layer(self.rows[:, :8])
        fresh = self.rows[:, 2:10].clone()
        fresh[0, 3, 1] += .5
        self.assertTrue(self.torch.equal(layer(fresh), fresh * 2))
        self.assertEqual(self.worked_out, [8, 8])


class LightTest(unittest.TestCase):
    """The same layers with weights a quarter of the size."""
    def test_every_layer_is_small_and_gives_nearly_the_same(self):
        import torch
        from types import SimpleNamespace as Part
        torch.manual_seed(1)

        class Layer(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.conv, self.self_attn = torch.nn.Module(), torch.nn.Module()
                for name in ("pointwise_conv1", "pointwise_conv2"): setattr(self.conv, name, torch.nn.Conv1d(8, 8, 1))
                for name in ("linear_k", "linear_v", "linear_pos"): setattr(self.self_attn, name, torch.nn.Linear(8, 8))

        layer, x = Layer(), torch.randn(1, 12, 8)
        convs = [layer.conv.pointwise_conv1, layer.conv.pointwise_conv2]
        linears = [getattr(layer.self_attn, "linear_" + name) for name in ("k", "v", "pos")]
        before = [conv(x.transpose(1, 2)).transpose(1, 2) for conv in convs] + [linear(x) for linear in linears]
        encoder = torch.nn.Module()
        encoder.layers = torch.nn.ModuleList([layer])
        encoder.streaming_cfg = Part(last_channel_cache_size=10)
        ears.lighten(encoder)
        conv, attention = encoder.layers[0].conv, encoder.layers[0].self_attn
        small = [conv.pointwise_conv1, conv.pointwise_conv2, attention.linear_k, attention.linear_v, attention.linear_pos]
        after = [conv._apply_pointwise(x, layer) for layer in small[:2]] + [layer(x) for layer in small[2:]]
        self.assertTrue(all("quantized" in type(layer).__module__ for layer in small))
        for old, new in zip(before, after): self.assertLess((old - new).abs().max(), .1)


class SoundsTest(unittest.TestCase):
    def pieces(self, *sounds): return b"".join(struct.pack("<I", len(sound)) + sound for sound in sounds)

    def test_a_new_conversation_leaves_out_what_was_waiting(self):
        sounds = ears.Sounds(io.BytesIO(self.pieces(b"", b"old", b"old", b"", b"new")))
        while sounds.n < 2: pass
        self.assertEqual(list(sounds), [(2, b""), (2, b"new")])


if __name__ == "__main__": unittest.main()
