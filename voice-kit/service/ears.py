"""Parakeet or Nemotron, in its sandbox: turns live sound into words.

Reads 16-bit sound at 24,000 samples a second from standard input, each piece after its length in four bytes. Writes a line of JSON
whenever something changed: the words since the last end mark, whether an end mark came, and up to which moment of the sound it has
listened, which it also says every so often without words. Nemotron also says how sure it is of each word, from 0 to 1. `n` counts the
conversations: a length of 0 begins a new one, and what is left of the one before is dropped. With NAMES added to its length, a piece
is a list of names to hear more readily, as JSON. Nothing is kept: sound and words are dropped once they are used.
"""
import ctypes, functools, gc, json, logging, os, queue, re, struct, sys, threading, time, warnings

RATE_IN, RATE = 24_000, 16_000
STILL = .003       # Quieter than this is taken as silence.
REST = 3.0         # After this much silence there is nothing left to hear, so it stops working until there is sound again...
BEFORE = .5        # ...and then starts with the last half second.
TELL = .2          # It says how far it is at least this often.
NAMES = 1 << 31
FLUSH = 1 << 30   # Finish the current utterance without consuming any input samples.
LONGEST, MOST = 60, 400  # Characters of a name, and names.
PAUSE = 3          # After this many steps of .16 s without a new word, the next one may stand alone, such as "no".


class Parakeet:
    """Small, and says itself where a sentence ends."""
    FILE = "ears.nemo"
    ALONE = READY = 1.5  # How much more readily it hears a word than it was trained to. At 0 it misses one in seven lone words such as "yeah".
    CONTEXT = None     # As it comes.
    THREADS = 1        # More would wait for each other while the computer is busy.
    MARKS, FAVOURS, SCORES = True, False, False

    @staticmethod
    def read(text):
        """The words, and whether an end mark came."""
        words = text.replace("<EOU>", " ").replace("<EOB>", " ")
        return " ".join(words.split()), "<EOU>" in text or "<EOB>" in text


class Nemotron:
    """Five times the size. It hears far better, also in noise, but doesn't say where a sentence ends."""
    FILE = "nemotron.nemo"
    ALONE = 2          # How much more readily it hears a word that comes after a pause. At 0 it misses every second "no" of real people.
    READY = 0          # While somebody is speaking, more than this only adds words that nobody said.
    CONTEXT = [70, 1]  # Frames of .08 s before and after: like Parakeet, it takes steps of .16 s.
    THREADS = 3        # Two fall behind the user while the computer is busy. Four are hardly faster, and take a quarter more of the processor.
    MARKS, FAVOURS, SCORES = False, True, True
    INSIDE = re.compile(r"(?<=[a-z])(?=[A-Z])|[^\w\s'.,]")  # "OpenTask"; hyphens.
    AROUND = re.compile(r"(?<!\d)[.,]|[.,](?!\d)|(?<=\d),")

    @classmethod
    def read(cls, text):
        """Written as Parakeet does, without capitals and punctuation, since all else goes by that."""
        return " ".join(cls.AROUND.sub("", cls.INSIDE.sub(" ", text)).lower().split()), False


KINDS = {"parakeet": Parakeet, "nemotron": Nemotron}


class Readiness:
    """Lowers the score of "no word", the last one of the last layer. With the scores being logarithms, 1 makes it e times less likely."""

    def __init__(self, joint_net):
        self.scores = joint_net[-1].bias.data
        self.trained = float(self.scores[-1])

    def be(self, ready): self.scores[-1] = self.trained - ready


def remember(layer, kept):
    """A layer whose input is mostly what it was the last time: the same rows again, or the last `kept` rows and then new ones.
    It works out each row on its own, so what is known of the old rows is used again."""
    import torch
    x = y = None

    def forward(new):
        nonlocal x, y
        if x is not None and x.shape == new.shape and x.equal(new): return y
        if x is not None and min(x.shape[1], new.shape[1] - 1) >= kept and x[:, -kept:].equal(new[:, :kept]):
            y = torch.cat([y[:, -kept:], layer(new[:, kept:])], 1)
        else: y = layer(new)
        x = new
        return y
    return forward


def lighten(encoder):
    """Makes a step take a sixth of the work, which is what lets it keep up while the computer is busy with other things.

    With weights of 8 bits instead of 32, far less has to be fetched from memory, which all programs share. And NeMo works out the
    keys and values of the last 70 frames, and all their positions, again at every step, although only two or three frames are new."""
    import torch
    for layer in encoder.layers:
        conv = layer.conv
        for name in ("pointwise_conv1", "pointwise_conv2"): setattr(conv, name, as_linear(getattr(conv, name)))
        conv._apply_pointwise = lambda x, linear: linear(x)
    one_scale_a_row = torch.ao.quantization.per_channel_dynamic_qconfig       # Hears as well as 32 bits; one for a whole layer was a little worse.
    torch.ao.quantization.quantize_dynamic(encoder, {torch.nn.Linear: one_scale_a_row}, inplace=True)
    kept = encoder.streaming_cfg.last_channel_cache_size
    for layer in encoder.layers:
        for name in ("linear_k", "linear_v", "linear_pos"):
            linear = getattr(layer.self_attn, name)
            linear.forward = remember(linear.forward, kept)


def as_linear(conv):
    """A convolution over one frame is a linear layer, which is how NeMo uses it too."""
    import torch
    linear = torch.nn.Linear(conv.in_channels, conv.out_channels, bias=conv.bias is not None)
    linear.weight.data = conv.weight.data.squeeze(-1)
    if conv.bias is not None: linear.bias.data = conv.bias.data
    return linear


def load(kind, folder):
    import torch
    torch.set_num_threads(kind.THREADS)
    from nemo.utils import logging as nl
    nl.setLevel(logging.ERROR)
    import nemo.collections.asr as A
    from omegaconf import open_dict
    m = A.models.ASRModel.restore_from(f"{folder}/{kind.FILE}", map_location="cpu").eval()
    d = m.cfg.decoding
    with open_dict(d):
        d.preserve_alignments = d.compute_timestamps = d.greedy.preserve_alignments = False
        d.greedy.preserve_frame_confidence = kind.SCORES
        d.confidence_cfg = dict(preserve_frame_confidence=kind.SCORES, preserve_token_confidence=kind.SCORES)
    m.change_decoding_strategy(d)
    if kind.SCORES: score_pieces(m)
    if kind.CONTEXT: m.encoder.set_default_att_context_size(kind.CONTEXT)
    lighten(m.encoder)
    give_back()
    return m


def give_back():
    """The weights of 32 bits aren't needed any more. Without this, Nemotron would hold on to 4 GB."""
    gc.collect()
    ctypes.CDLL(None).malloc_trim(0)


def favour(model, names):
    """Makes these names likelier, and with them words that sound alike. It takes less than .1 s."""
    from omegaconf import open_dict
    d = model.cfg.decoding
    with open_dict(d):
        d.greedy.boosting_tree.key_phrases_list = names
        d.greedy.boosting_tree_alpha = 1.0  # At 3 it hears names that nobody said.
    model.change_decoding_strategy(d, verbose=False)
    score_pieces(model)


def score_pieces(model):
    """Gives NeMo a better score for a piece of a word: how likely it was among all pieces, however it is written, and with the names
    favoured as they were when it was heard. NeMo's own one doubts "Task" because of "task", and every name that had to be favoured."""
    import torch
    computer = model.decoding.decoding.decoding_computer
    pieces = [piece.lower() for piece in model.tokenizer.ids_to_tokens(list(range(model.tokenizer.vocab_size)))]
    same = torch.tensor([pieces.index(piece) for piece in pieces])
    signs = torch.tensor([not re.search(r"[\w▁]", piece) for piece in pieces])
    favoured, advance = 0, computer.advance_fusion_models

    def advanced(*a, **k):
        nonlocal favoured
        result = advance(*a, **k)
        favoured = sum(result[0])
        return result

    def score(likely):
        likely = likely[:, :-1] + favoured  # The last is "no word".
        best = likely.argmax(-1, keepdim=True)
        words = likely.masked_fill(signs, -torch.inf).softmax(-1)
        return (words * (same == same[best])).sum(-1).masked_fill(signs[best[:, 0]], 1)

    if computer.has_fusion_models(): computer.advance_fusion_models = advanced
    computer._get_confidence_tensor = score


def word_scores(kind, pieces, scores):
    """One for each word that `read` makes of these pieces: that of all pieces of the word together."""
    words = []
    for piece, score in zip(pieces, scores):
        if piece.startswith("▁") or not words: words.append(["", 1])
        words[-1][0] += piece.lstrip("▁")
        words[-1][1] *= score
    return [round(score, 2) for text, score in words for _ in kind.read(text)[0].split()]


def as_heard(names):
    """Both as Build writes them and in small letters, which the model writes when it doesn't take the words for a name."""
    names = [name for name in names[:MOST] if len(name) <= LONGEST and re.search(r"\w", name)]
    return list(dict.fromkeys(form for name in names for form in (name, name.lower())))


class Ears:
    """The model's streaming steps on sound that comes in bit by bit."""

    def __init__(self, model, kind):
        import torch
        from nemo.collections.asr.parts.utils.streaming_utils import CacheAwareStreamingAudioBuffer
        self.torch, self.m, self.kind, self.names = torch, model, kind, None
        b = CacheAwareStreamingAudioBuffer(model=model, online_normalization=False)
        self.pre, self.cfg, self.sampling = b.preprocessor, b.streaming_cfg, b.sampling_frames
        self.readiness = Readiness(model.joint.joint_net)
        self.hop = int(round(model.cfg.preprocessor.window_stride * RATE))
        self.start(0)

    def start(self, at):
        """A fresh state; `at` is where in the sound it begins."""
        import numpy as np
        self.sound, self.first = np.zeros(0, "float32"), 0  # Samples not needed any more are cut off; `first` is the frame now at the front.
        self.at, self.frame, self.steps = at, 0, 0
        self.new_words()

    def new_words(self):
        self.cache = list(self.m.encoder.get_initial_cache_state(batch_size=1))
        self.next_sentence()

    def next_sentence(self):
        """The words begin again, while the sound goes on."""
        self.hyp = self.pred = None
        self.text, self.quiet = "", PAUSE

    def favour(self, names):
        """From the next sentence on, because the words so far go with the old names."""
        if self.kind.FAVOURS: self.names = as_heard(names)

    def use_names(self):
        self.hyp = self.pred = None
        names, self.names = self.names, None
        favour(self.m, names)

    def scores(self):
        """How sure it is of each of the words so far."""
        if not (self.kind.SCORES and self.hyp): return []
        heard, = self.hyp
        return word_scores(self.kind, self.m.tokenizer.ids_to_tokens(heard.y_sequence.tolist()), map(float, heard.token_confidence))

    def get_ready(self): self.readiness.be(self.kind.ALONE if self.quiet >= PAUSE else self.kind.READY)

    def heard(self, text):
        self.quiet = self.quiet + 1 if text == self.text else 0
        self.text = text

    @staticmethod
    def pick(x, first): return x[0 if first else 1] if isinstance(x, (list, tuple)) else x

    def hear(self, new):
        """Takes new sound; yields (words so far, ended) for each step that could be done."""
        import numpy as np
        torch = self.torch
        self.sound = np.concatenate([self.sound, new])
        while True:
            if self.names is not None and not self.text: self.use_names()
            first = self.frame == 0
            size, shift, back = self.pick(self.cfg.chunk_size, first), self.pick(self.cfg.shift_size, first), self.pick(self.cfg.pre_encode_cache_size, first)
            # The last frames depend on sound still to come, so two more than the step needs must be in.
            if (self.frame + size + 2 - self.first) * self.hop > len(self.sound): return
            self.get_ready()
            with torch.inference_mode():
                x = torch.from_numpy(self.sound[:(self.frame + size + 2 - self.first) * self.hop].copy())[None]
                frames, _ = self.pre(input_signal=x, length=torch.tensor([x.shape[1]]))
                a = self.frame - self.first
                before = frames[:, :, max(0, a - back):a]
                chunk = torch.cat([torch.zeros(1, frames.shape[1], back - before.shape[2]), before, frames[:, :, a:a + size]], 2)
                self.pred, _, *self.cache, self.hyp = self.m.conformer_stream_step(
                    processed_signal=chunk, processed_signal_length=torch.tensor([chunk.shape[2]]), cache_last_channel=self.cache[0],
                    cache_last_time=self.cache[1], cache_last_channel_len=self.cache[2], keep_all_outputs=False, previous_hypotheses=self.hyp,
                    previous_pred_out=self.pred, drop_extra_pre_encoded=0 if first else self.cfg.drop_extra_pre_encoded, return_transcription=True)
            self.frame += shift
            self.heard(self.hyp[0].text)
            words, ended = self.kind.read(self.text)
            if ended: self.new_words()
            keep = self.frame - self.pick(self.cfg.pre_encode_cache_size, False) - 8  # A few more, so that cutting doesn't touch the frames in use.
            if keep > self.first + 50:
                self.sound, self.first = self.sound[(keep - self.first) * self.hop:], keep
            yield words, ended


class Listening:
    """One conversation's sound on its way through the model. `say` writes a line."""

    def __init__(self, ears, say):
        self.ears, self.say = ears, say
        self.taken, self.told, self.still, self.resting = 0, 0, REST, True  # Samples, samples, seconds.
        self.last, self.recent, self.shrink = "", [], None
        self.new_at = 0  # When the last word came.
        self.since = 0   # Where there was last sound after a silence, or a word before a long time without any.

    def take(self, x):
        import numpy as np
        self.taken += len(x)
        self.still = 0 if np.sqrt((x ** 2).mean()) > STILL else self.still + len(x) / RATE_IN
        if self.resting: x = self.wake(x)
        if x is not None: self.hear(x)
        if self.taken - self.told >= TELL * RATE_IN: self.tell()

    def tell(self, **words):
        self.told = self.taken
        self.say(until=self.taken, **words)

    def tell_words(self, words, **more):
        if scores := self.ears.scores(): more["scores"] = scores
        self.tell(words=words, since=self.since, **more)

    def wake(self, x):
        """All that is to be heard once there is sound again; None until then."""
        import numpy as np, soxr
        self.recent.append(x)
        while sum(map(len, self.recent[1:])) > BEFORE * RATE_IN: self.recent.pop(0)
        if self.still: return None
        x, self.recent, self.resting = np.concatenate(self.recent), [], False
        self.since = self.taken - len(x)
        self.shrink = soxr.ResampleStream(RATE_IN, RATE, 1, dtype="float32", quality="HQ")
        self.ears.start(0)
        return x

    def hear(self, x):
        begun = time.monotonic()
        for words, ended in self.ears.hear(self.shrink.resample_chunk(x)):
            if words != self.last or ended:
                self.tell_words(words, end=ended, took=round(time.monotonic() - begun, 3))
                self.new_at = self.taken
            self.last = "" if ended else words
        if self.still >= REST:
            self.end()
            self.resting = True
        elif self.last and not self.ears.kind.MARKS and self.taken - self.new_at >= REST * RATE_IN:  # It is never still where there is noise.
            self.end()
            self.since = self.new_at  # A word is written well within REST, so the next one began after the last.
            self.ears.next_sentence()

    def end(self):
        if self.last: self.tell_words(self.last, end=True)
        self.last = ""

    def flush(self):
        import numpy as np
        if not self.resting:
            # Give the streaming encoder its lookahead without counting padding as captured sound.
            self.hear(np.zeros(RATE_IN, dtype="float32"))
            self.end()
            self.resting, self.recent = True, []
        self.tell(flushed=True)


class Sounds:
    """Reads ahead, so that a new conversation begins at once, however much of the last one is still waiting."""

    def __init__(self, file):
        self.file, self.n, self.waiting = file, 0, queue.SimpleQueue()
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        while len(head := self.file.read(4)) == 4:
            size, = struct.unpack("<I", head)
            self.n += not size
            if size == FLUSH:
                self.waiting.put((self.n, FLUSH))
                continue
            piece = self.file.read(size & ~NAMES)
            self.waiting.put((self.n, json.loads(piece) if size & NAMES else piece))
        self.waiting.put(None)

    def __iter__(self):
        """The number of the conversation and a piece of its sound, which is empty when it begins, or a list of names."""
        while piece := self.waiting.get():
            if piece[0] == self.n or isinstance(piece[1], list): yield piece


def main():
    out = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    warnings.simplefilter("ignore")
    import numpy as np
    kind = KINDS[sys.argv[2]]
    ears = Ears(load(kind, sys.argv[1]), kind)
    for _ in ears.hear(np.zeros(3 * RATE, "float32")): pass  # The first steps are slow.
    say = lambda **m: out.write(json.dumps(m) + "\n")
    say(ready=True)
    listening = None
    for n, sound in Sounds(sys.stdin.buffer):
        if isinstance(sound, list): ears.favour(sound)
        elif sound == FLUSH: listening.flush()
        elif sound: listening.take(np.frombuffer(sound, "<i2").astype("float32") / 32768)
        else:
            ears.start(0)
            listening = Listening(ears, functools.partial(say, n=n))


if __name__ == "__main__": main()
