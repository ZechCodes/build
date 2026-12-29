"""How sound goes through to Parakeet, with a stand-in for it. It needs numpy, which Parakeet's own Python has."""
import io, json, struct, unittest
from unittest import mock

try: import numpy as np
except ImportError as e: raise unittest.SkipTest("needs numpy") from e

import ears

LOUD, SILENT = np.full(1920, .1, "float32"), np.zeros(1920, "float32")  # .08 s.


class Model:
    """Hears a word in every piece of sound."""
    kind = ears.Parakeet

    def __init__(self): self.starts, self.pieces, self.said, self.sentences, self.new = 0, 0, 0, 0, True

    def start(self, _): self.starts += 1

    def next_sentence(self): self.sentences, self.said = self.sentences + 1, self.pieces

    def scores(self): return [.5, 1.0] if self.kind.SCORES else []

    def hear(self, _):
        self.pieces += self.new
        yield f"word {self.pieces}" if self.pieces > self.said else "", False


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

    def test_flush_finishes_the_captured_words_once_at_the_delivered_position(self):
        self.listening.take(LOUD)
        self.model.new = False
        self.listening.flush()
        self.listening.flush()
        ended = [line for line in self.told if line.get("end")]
        self.assertEqual([(line["words"], line["until"]) for line in ended], [("word 1", len(LOUD))])
        self.assertEqual(self.told[-1], {"until": len(LOUD), "flushed": True})

    def test_words_say_where_the_sound_began_that_they_were_heard_in(self):
        """Only what comes before a long silence is certain not to belong to them."""
        def since(): return [m["since"] for m in self.told if "words" in m][-1]
        for _ in range(20): self.listening.take(SILENT)
        for _ in range(60): self.listening.take(LOUD)
        began = 20 * 1920 - int(ears.BEFORE * ears.RATE_IN) // 1920 * 1920
        self.assertEqual(since(), began)
        for _ in range(30): self.listening.take(SILENT)
        self.listening.take(LOUD)
        self.assertEqual(since(), began)
        silent = round(ears.REST / .08) + 5
        for _ in range(silent): self.listening.take(SILENT)
        self.assertEqual(since(), began)
        self.listening.take(LOUD)
        self.assertEqual(since(), (112 + silent) * 1920 - int(ears.BEFORE * ears.RATE_IN) // 1920 * 1920)

    def ends_in_noise(self):
        self.model.new = False   # Noise without words.
        for _ in range(round(ears.REST / .08) + 5): self.listening.take(LOUD)
        return [m["words"] for m in self.told if m.get("end")], self.model.sentences

    def test_without_end_marks_the_words_also_end_after_a_long_time_without_new_ones(self):
        self.model.kind = ears.Nemotron
        self.listening.take(LOUD)
        self.assertEqual(self.ends_in_noise(), (["word 1"], 1))
        self.assertEqual(self.model.starts, 1)  # The sound goes on: a word that has just begun isn't lost.

    def test_after_a_long_time_without_words_in_noise_the_next_ones_began_after_the_last(self):
        """Or everything the user says there would seem to have begun with the noise, and to be half lost if anything was lost then."""
        self.model.kind = ears.Nemotron
        for _ in range(20): self.listening.take(LOUD)
        last = self.listening.taken
        self.ends_in_noise()
        self.assertEqual({m["since"] for m in self.told if "words" in m}, {0})
        self.model.new = True
        self.listening.take(LOUD)
        self.assertEqual(self.told[-1]["since"], last)

    def test_every_word_comes_with_how_sure_nemotron_is_of_it(self):
        self.model.kind = ears.Nemotron
        self.listening.take(LOUD)
        self.ends_in_noise()
        self.assertEqual({(m["end"], *m["scores"]) for m in self.told if "words" in m}, {(False, .5, 1.0), (True, .5, 1.0)})

    def test_parakeet_doesnt_say_how_sure_it_is(self):
        self.listening.take(LOUD)
        self.assertNotIn("scores", self.told[0])

    def test_parakeet_says_itself_when_they_end(self):
        self.listening.take(LOUD)
        self.assertEqual(self.ends_in_noise(), ([], 0))


class WordsTest(unittest.TestCase):
    def test_nemotron_is_read_as_if_parakeet_had_written_it(self):
        for written, words in (("Tell the agent on Task Two One Two that I'm going out. For lunch.", "tell the agent on task two one two that i'm going out for lunch"),
                               ("OpenTask 1,993, please!", "open task 1993 please"), ("What's the re-run at 3.5?", "what's the re run at 3.5"),
                               ("Open task 212.", "open task 212"), ("One, two", "one two"), ("", "")):
            self.assertEqual(ears.Nemotron.read(written), (words, False))

    def test_parakeets_end_marks(self):
        self.assertEqual(ears.Parakeet.read("open task two<EOU>"), ("open task two", True))
        self.assertEqual(ears.Parakeet.read("open  task"), ("open task", False))


class NamesTest(unittest.TestCase):
    def test_a_name_is_favoured_as_written_and_in_small_letters(self):
        self.assertEqual(ears.as_heard(["Relay fixer", "laptop", "", " ", "🦊", "x" * 61, "Relay fixer"]), ["Relay fixer", "relay fixer", "laptop"])
        self.assertLessEqual(len(ears.as_heard([f"Agent {n}" for n in range(1000)])), 2 * ears.MOST)

    def made(self, kind):
        made = ears.Ears.__new__(ears.Ears)
        made.kind, made.names, made.m, made.text, made.hyp, made.pred, made.sound = kind, None, "model", "", None, None, np.zeros(0, "float32")
        made.torch, made.frame, made.first, made.hop = None, 0, 0, 160
        made.quiet = 0
        made.cfg = mock.Mock(chunk_size=9, shift_size=16, pre_encode_cache_size=9)
        return made

    def test_new_names_wait_for_the_next_sentence(self):
        made = self.made(ears.Nemotron)
        with mock.patch.object(ears, "favour") as favour:
            made.text = "open"
            made.favour(["Laptop"])
            list(made.hear(np.zeros(1, "float32")))
            favour.assert_not_called()
            made.next_sentence()
            for _ in range(2): list(made.hear(np.zeros(1, "float32")))
            favour.assert_called_once_with("model", ["Laptop", "laptop"])

    def test_parakeet_hears_as_it_did(self):
        made = self.made(ears.Parakeet)
        with mock.patch.object(ears, "favour") as favour:
            made.favour(["Laptop"])
            list(made.hear(np.zeros(1, "float32")))
            favour.assert_not_called()


class ScoresTest(unittest.TestCase):
    """How sure the model is of each word, with a stand-in for its pieces of words."""
    PIECES = ["▁task", "▁Task", "▁tusk", "▁", "2", "1", ",", "▁Goblin", "▁goblet"]

    def computer(self, names=None):
        """What finds the words in NeMo. `names` is how much more readily each piece is heard."""
        computer = mock.Mock(has_fusion_models=lambda: names is not None, advance_fusion_models=lambda: ([self.torch.tensor([names])], "state"))
        model = mock.Mock(decoding=mock.Mock(decoding=mock.Mock(decoding_computer=computer)))
        model.tokenizer.vocab_size, model.tokenizer.ids_to_tokens = len(self.PIECES), lambda ids: [self.PIECES[i] for i in ids]
        ears.score_pieces(model)
        if names: self.assertEqual(computer.advance_fusion_models()[1], "state")
        return computer

    def setUp(self):
        import torch
        self.torch = torch

    def score(self, computer, blank=.0, **likely):
        likely = {self.PIECES.index(piece): p for piece, p in likely.items()}
        p = self.torch.tensor([[*(likely.get(i, 1e-9) for i in range(len(self.PIECES))), blank + 1e-9]])
        return round(computer._get_confidence_tensor(p.log()).item(), 3)

    def test_another_word_that_is_likely_too_makes_it_less_sure(self):
        self.assertEqual(self.score(self.computer(), **{"▁task": .6, "▁tusk": .4}), .6)

    def test_a_capital_or_a_comma_doesnt(self):
        self.assertEqual(self.score(self.computer(), **{"▁task": .5, "▁Task": .4, ",": .1}), 1)

    def test_nor_does_silence_or_a_comma_that_was_heard(self):
        self.assertEqual(self.score(self.computer(), blank=.5, **{"▁task": .5}), 1)
        self.assertEqual(self.score(self.computer(), **{"▁task": .4, ",": .6}), 1)

    def test_a_favoured_name_is_as_sure_as_it_was_heard(self):
        goblin = {"▁Goblin": .4, "▁goblet": .6}
        self.assertEqual(self.score(self.computer(), **goblin), .6)
        self.assertGreater(self.score(self.computer([0.] * 7 + [3., 0.]), **goblin), .9)

    def words(self, *pieces): return ears.word_scores(ears.Nemotron, *zip(*pieces))

    def test_a_word_is_as_sure_as_all_its_pieces_together(self):
        self.assertEqual(self.words(("▁Open", 1), ("Task", .5), ("▁", 1), ("2", .5), ("1", .5), (".", 1), ("▁no", .9)), [.5, .5, .25, .9])

    def test_a_piece_without_a_word_counts_for_none(self): self.assertEqual(self.words(("▁-", .1), ("▁no", .9)), [.9])

    def test_nothing_heard_has_no_scores(self): self.assertEqual(ears.word_scores(ears.Nemotron, [], []), [])


class ReadinessTest(unittest.TestCase):
    """How readily it hears a word at every step, with a stand-in for the model."""
    def setUp(self):
        import torch
        self.torch, self.layer = torch, torch.nn.Linear(2, 3)
        self.layer.bias.data = torch.tensor([.1, .2, .5])

    def ears(self, kind, texts):
        """Hears one of `texts` at every step; `ready` gets how much likelier a word was made for it."""
        made, texts, self.ready = ears.Ears.__new__(ears.Ears), iter(texts), []

        def step(**_):
            self.ready.append(round(.5 - self.layer.bias[-1].item(), 4))
            return None, None, 0, 0, 0, [mock.Mock(text=next(texts))]
        made.m = mock.Mock(conformer_stream_step=step)
        made.m.encoder.get_initial_cache_state.return_value = (0, 0, 0)
        made.torch, made.kind, made.names, made.hop = self.torch, kind, None, 160
        made.readiness = ears.Readiness(self.torch.nn.Sequential(self.torch.nn.ReLU(), self.layer))
        made.cfg = mock.Mock(chunk_size=16, shift_size=16, pre_encode_cache_size=9, drop_extra_pre_encoded=2)
        made.pre = lambda input_signal, length: (self.torch.zeros(1, 80, input_signal.shape[1] // 160), None)
        made.start(0)
        return made

    def hear(self, kind, texts):
        list(self.ears(kind, texts).hear(np.zeros((16 * len(texts) + 2) * 160, "float32")))
        return self.ready

    def test_nemotron_hears_a_word_more_readily_at_the_start_and_after_a_pause(self):
        texts = ["", "", "Open", "Open task", "Open task", "Open task", "Open task", "Open task", "Open task. No."]
        self.assertEqual(self.hear(ears.Nemotron, [*texts, texts[-1]]), [2, 2, 2, 0, 0, 0, 0, 2, 2, 0])

    def test_the_next_sentence_is_a_new_start(self):
        made = self.ears(ears.Nemotron, ["Open", "Open", ""])
        for sound in ((16 * 2 + 2) * 160, 16 * 160):
            list(made.hear(np.zeros(sound, "float32")))
            made.next_sentence()
        self.assertEqual(self.ready, [2, 0, 2])

    def test_parakeet_is_as_ready_as_ever(self): self.assertEqual(self.hear(ears.Parakeet, ["", "open", "open task", "open task"]), [1.5] * 4)

    def test_only_the_score_of_no_word_is_lowered(self):
        self.hear(ears.Nemotron, ["", ""])
        self.assertEqual([round(x, 4) for x in self.layer.bias.tolist()], [.1, .2, -1.5])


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

    def test_names_are_never_left_out(self):
        names = json.dumps(["Relay fixer"]).encode()
        sounds = ears.Sounds(io.BytesIO(self.pieces(b"", b"old") + struct.pack("<I", ears.NAMES | len(names)) + names + self.pieces(b"", b"new")))
        while sounds.n < 2: pass
        self.assertEqual(list(sounds), [(1, ["Relay fixer"]), (2, b""), (2, b"new")])

    def test_flush_is_ordered_with_sound_and_is_discarded_on_reset(self):
        flush = struct.pack("<I", ears.FLUSH)
        source = self.pieces(b"", b"old") + flush + self.pieces(b"", b"new") + flush
        sounds = ears.Sounds(io.BytesIO(source))
        while sounds.n < 2: pass
        self.assertEqual(list(sounds), [(2, b""), (2, b"new"), (2, ears.FLUSH)])


if __name__ == "__main__": unittest.main()
