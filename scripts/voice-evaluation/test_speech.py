"""python -m unittest test_speech"""

from pathlib import Path
import tempfile
import unittest
import wave

from speech import EDGE_SECONDS, PAUSE_SECONDS, Speech, as_typed

RATE = 1000
SOUND = b"\1\0" * RATE


class Recorder(Speech):
    """Says every part as one second of sound."""

    said = ()

    def _say(self, text, voice):
        self.said = (*self.said, (text, voice))
        return wave._wave_params(1, 2, RATE, 0, "NONE", "not compressed"), SOUND


class SpeechTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.speech = Recorder(None, ["amy", "ryan"], Path(folder.name) / "speech")

    def test_a_pause_for_thought_becomes_silence_and_is_never_read_out(self):
        with wave.open(str(self.speech.recording("Wait 2 seconds. ... Then retry.", "amy"))) as sound:
            seconds, frames = sound.getnframes() / RATE, sound.readframes(sound.getnframes())
        self.assertEqual(self.speech.said, (("Wait 2 seconds.", "amy"), ("Then retry.", "amy")))
        self.assertAlmostEqual(seconds, 2 + PAUSE_SECONDS + 2 * EDGE_SECONDS, places=2)
        first = int(EDGE_SECONDS * RATE) * 2
        self.assertEqual(frames[first:first + len(SOUND)], SOUND)

    def test_a_recording_is_made_once_for_each_voice(self):
        for _ in range(2):
            self.speech.prepare(["Hello."])
        self.assertCountEqual(self.speech.said, [("Hello.", "amy"), ("Hello.", "ryan")])

    def test_typing_leaves_the_pauses_out(self):
        self.assertEqual(as_typed("Tell them ... to wait."), "Tell them to wait.")


if __name__ == "__main__":
    unittest.main()
