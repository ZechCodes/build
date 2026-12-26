"""Parakeet, in its sandbox: turns live sound into words.

Reads 16-bit sound at 24,000 samples a second from standard input, each piece after its length in four bytes. Writes a line of JSON
whenever something changed: the words since the last end mark, whether an end mark came, and up to which moment of the sound it has
listened. `n` counts the conversations: a length of 0 begins a new one. Nothing is kept: sound and words are dropped once they are used.
"""
import json, logging, os, struct, sys, time, warnings

RATE_IN, RATE = 24_000, 16_000
STILL = .003       # Quieter than this is taken as silence.
REST = 3.0         # After this much silence there is nothing left to hear, so it stops working until there is sound again...
BEFORE = .5        # ...and then starts with the last half second.


def load(path):
    import torch
    torch.set_num_threads(8)
    from nemo.utils import logging as nl
    nl.setLevel(logging.ERROR)
    import nemo.collections.asr as A
    from omegaconf import open_dict
    m = A.models.ASRModel.restore_from(path, map_location="cpu").eval()
    d = m.cfg.decoding
    with open_dict(d):
        d.preserve_alignments = d.compute_timestamps = d.greedy.preserve_alignments = d.greedy.preserve_frame_confidence = False
        d.confidence_cfg = dict(preserve_frame_confidence=False)
    m.change_decoding_strategy(d)
    return m


class Ears:
    """The model's streaming steps on sound that comes in bit by bit."""

    def __init__(self, model):
        import torch
        from nemo.collections.asr.parts.utils.streaming_utils import CacheAwareStreamingAudioBuffer
        self.torch, self.m = torch, model
        b = CacheAwareStreamingAudioBuffer(model=model, online_normalization=False)
        self.pre, self.cfg, self.sampling = b.preprocessor, b.streaming_cfg, b.sampling_frames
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
        self.hyp = self.pred = None
        self.text = ""

    @staticmethod
    def pick(x, first): return x[0 if first else 1] if isinstance(x, (list, tuple)) else x

    def hear(self, new):
        """Takes new sound; yields (words so far, ended) for each step that could be done."""
        import numpy as np
        torch = self.torch
        self.sound = np.concatenate([self.sound, new])
        while True:
            first = self.frame == 0
            size, shift, back = self.pick(self.cfg.chunk_size, first), self.pick(self.cfg.shift_size, first), self.pick(self.cfg.pre_encode_cache_size, first)
            # The last frames depend on sound still to come, so two more than the step needs must be in.
            if (self.frame + size + 2 - self.first) * self.hop > len(self.sound): return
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
            self.text = self.hyp[0].text
            ended = "<EOU>" in self.text or "<EOB>" in self.text
            words = " ".join(self.text.replace("<EOU>", " ").replace("<EOB>", " ").split())
            if ended: self.new_words()
            keep = self.frame - self.pick(self.cfg.pre_encode_cache_size, False) - 8  # A few more, so that cutting doesn't touch the frames in use.
            if keep > self.first + 50:
                self.sound, self.first = self.sound[(keep - self.first) * self.hop:], keep
            yield words, ended


def main():
    out = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    warnings.simplefilter("ignore")
    import numpy as np, soxr
    ears = Ears(load(sys.argv[1] + "/ears.nemo"))
    for _ in ears.hear(np.zeros(3 * RATE, "float32")): pass  # The first steps are slow.
    ears.start(0)
    say = lambda **m: out.write(json.dumps(m) + "\n")
    say(ready=True)
    read = sys.stdin.buffer
    n, taken, still, resting = 0, 0, REST, True
    last, recent, shrink = "", [], None
    while True:
        head = read.read(4)
        if len(head) < 4: return
        size, = struct.unpack("<I", head)
        if size == 0:  # A new conversation.
            n, taken, still, resting, last, recent = n + 1, 0, REST, True, "", []
            continue
        x = np.frombuffer(read.read(size), "<i2").astype("float32") / 32768
        taken += len(x)
        still = 0 if np.sqrt((x ** 2).mean()) > STILL else still + len(x) / RATE_IN
        if resting:
            recent.append(x)
            while sum(map(len, recent[1:])) > BEFORE * RATE_IN: recent.pop(0)
            if still:
                continue
            x, resting = np.concatenate(recent), False
            recent = []
            shrink = soxr.ResampleStream(RATE_IN, RATE, 1, dtype="float32", quality="HQ")
            ears.start(0)
        begun = time.monotonic()
        for words, ended in ears.hear(shrink.resample_chunk(x)):
            if words != last or ended: say(n=n, words=words, end=ended, until=taken, took=round(time.monotonic() - begun, 3))
            last = "" if ended else words
        if still >= REST:
            if last: say(n=n, words=last, end=True, until=taken, took=0)
            resting, last, recent = True, "", []


if __name__ == "__main__": main()
