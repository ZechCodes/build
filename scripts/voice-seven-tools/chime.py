"""Two soft falling notes, which say without words that something was dropped."""
import array, math

from line import RATE

NOTES = 659.3, 494.0   # Hertz.
STEP = .13             # Seconds from one note to the next.
LASTS = .32   # Whole blocks of 40 ms.
PEAK = .16             # Each note begins about as loud as the voice, and fades.
RISE, FADE = .008, .06 # Seconds.


def note(pitch, at):
    if at < 0: return 0.0
    turn = 2 * math.pi * pitch * at
    return min(1, at / RISE) * math.exp(-at / FADE) * (math.sin(turn) + .2 * math.sin(2 * turn))


def sample(number):
    at = number / RATE
    end = min(1, (LASTS - at) / RISE)   # No click when it stops.
    return round(32767 * PEAK * end * sum(note(pitch, at - which * STEP) for which, pitch in enumerate(NOTES)))


SOUND = array.array("h", map(sample, range(int(LASTS * RATE)))).tobytes()


class Chime:
    """Takes the place of a sentence's sound."""
    samples = len(SOUND) // 2

    def stop(self): pass

    async def __aiter__(self): yield SOUND
