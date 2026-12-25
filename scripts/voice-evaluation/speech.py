"""Turns what a case says into recordings, with the voice lab's own speech generator."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import os
import subprocess
import wave

# The text of a case marks a pause for thought with "...".
PAUSE = "..."
PAUSE_SECONDS = 0.9
EDGE_SECONDS = 0.3
AT_ONCE = 3


def as_typed(text):
    return " ".join(text.replace(PAUSE, " ").split())


class Speech:
    """Recordings of `texts` in each of `voices`, kept in `folder` for the next run."""

    def __init__(self, lab, voices, folder):
        self.lab = lab
        self.voices = voices
        self.folder = folder
        folder.mkdir(parents=True, exist_ok=True)

    def prepare(self, texts):
        with ThreadPoolExecutor(AT_ONCE) as pool:
            list(pool.map(lambda pair: self.recording(*pair), [(text, voice) for text in texts for voice in self.voices]))

    def recording(self, text, voice):
        name = hashlib.sha256(f"{voice}\n{text}".encode()).hexdigest()[:24]
        path = self.folder / f"{name}.wav"
        if not path.exists():
            unfinished = path.with_suffix(".part")
            self._write(unfinished, [self._say(part.strip(), voice) for part in text.split(PAUSE) if part.strip()])
            unfinished.replace(path)
        return path

    def _say(self, text, voice):
        command = [self.lab / "client/bin/python", "-m", "piper", "-m", self.lab / f"tts/{voice}.onnx", "-f", "-",
                   "--sentence-silence", "0.12", "--noise-scale", "0", "--noise-w-scale", "0"]
        made = subprocess.run(command, input=text.encode(), capture_output=True, check=True, cwd=self.folder,
                              env={"PATH": os.environ["PATH"], "PYTHONDONTWRITEBYTECODE": "1", "OMP_NUM_THREADS": "2"})
        with wave.open(io.BytesIO(made.stdout)) as sound:
            return sound.getparams(), sound.readframes(sound.getnframes())

    @staticmethod
    def _write(path, parts):
        params = parts[0][0]

        def silence(seconds):
            return bytes(int(params.framerate * seconds) * params.sampwidth * params.nchannels)

        with wave.open(str(path), "wb") as sound:
            sound.setparams(params)
            sound.writeframes(silence(EDGE_SECONDS) + silence(PAUSE_SECONDS).join(frames for _, frames in parts)
                              + silence(EDGE_SECONDS))


def write_silence(path, seconds=2, rate=48_000):
    with wave.open(str(path), "wb") as sound:
        sound.setnchannels(1)
        sound.setsampwidth(2)
        sound.setframerate(rate)
        sound.writeframes(bytes(seconds * rate * 2))
    return path
