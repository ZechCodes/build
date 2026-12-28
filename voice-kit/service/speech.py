"""Turns sentences into sound with Pocket TTS, on two processor cores.

    speech.py MODELS VOICE

stdin:  a JSON line per sentence, {"id": 3, "text": "..."}; {"stop": 3} drops one that is waiting or being made
stdout: its sound in pieces: the id and the number of bytes (4 bytes each), then 24 kHz 16-bit sound. No bytes means it is finished.
"""
import json, os, queue, struct, sys, threading
from pathlib import Path

import numpy as np

QUIET = .01     # The model often begins with a fifth of a second of near silence,
KEEP = 960      # of which 40 ms is kept.
PIECE = 1920


def said(chunks):
    """The sound without the silence in front."""
    begun, waiting = False, None
    for chunk in chunks:
        if begun:
            yield chunk
            continue
        waiting = chunk if waiting is None else np.concatenate([waiting, chunk])
        loud = np.flatnonzero(np.abs(waiting) > QUIET)
        if len(loud):
            begun = True
            yield waiting[max(0, loud[0] - KEEP):]
        else: waiting = waiting[-KEEP:]


def load(folder, voice):
    import pocket_tts, torch, yaml
    torch.set_num_threads(2)
    settings = yaml.safe_load((Path(pocket_tts.__file__).parent / "config/english.yaml").read_text())
    settings["weights_path"] = settings["weights_path_without_voice_cloning"] = str(folder / "model.safetensors")
    settings["flow_lm"]["lookup_table"]["tokenizer_path"] = str(folder / "tokenizer.json")
    here = Path("/tmp/english.yaml")
    here.write_text(yaml.safe_dump(settings))
    # Weights of 8 bits: they are read from memory for every bit of sound, and memory is what a busy computer has too little of.
    model = pocket_tts.TTSModel.load_model(config=here, quantize=True)
    return model, model.get_state_for_audio_prompt(folder / f"{voice}.safetensors")


class Speaker:
    def __init__(self, out):
        self.out, self.waiting = out, queue.Queue()
        self.now, self.stopping, self.dropped = None, threading.Event(), set()
        self.lock = threading.Lock()

    def take(self, line):
        m = json.loads(line)
        with self.lock:
            if "stop" not in m: self.waiting.put((m["id"], m["text"]))
            elif m["stop"] == self.now: self.stopping.set()
            else: self.dropped.add(m["stop"])

    def begin(self, number):
        with self.lock:
            if number in self.dropped: return False
            self.now = number
            self.stopping.clear()
            return True

    def send(self, number, sound=b""):
        self.out.write(struct.pack("<II", number, len(sound)) + sound)
        self.out.flush()

    def speak(self, make):
        """Makes one sentence after another; `make(text, stopping)` gives pieces of sound between -1 and 1."""
        while True:
            number, text = self.waiting.get()
            if self.begin(number):
                for chunk in said(make(text, self.stopping)):  # A stopped sentence is still read to its end, which comes at once.
                    if self.stopping.is_set(): continue
                    sound = (np.clip(chunk, -1, 1) * 32767).astype("<i2")
                    for at in range(0, len(sound), PIECE): self.send(number, sound[at:at + PIECE].tobytes())
            self.dropped.discard(number)
            self.send(number)


def main():
    model, voice = load(Path(sys.argv[1]) / "speech-model", sys.argv[2])
    make = lambda text, stopping: (chunk.numpy().reshape(-1) for chunk in model.generate_audio_stream(voice, text, stop=stopping))
    for _ in make("Ready when you are.", threading.Event()): pass  # The first sentence takes longer.
    speaker = Speaker(sys.stdout.buffer)
    speaker.send(0)
    def listen():
        for line in sys.stdin: speaker.take(line)
        os._exit(0)  # The front has gone.
    threading.Thread(target=listen, daemon=True).start()
    speaker.speak(make)


if __name__ == "__main__": main()
