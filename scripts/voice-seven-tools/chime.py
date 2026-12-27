"""Two soft notes. Rising, they say that the user can begin to talk; falling, that what they said was cut off and dropped."""
import array, math

from line import RATE

CUT_OFF = False        # Play the falling notes. The app plays its own whenever the user mutes, so this is only for an app without them.
LOW, HIGH = 494.0, 659.3   # Hertz.
STEP = .13             # Seconds from one note to the next.
LASTS = .32   # Whole blocks of 40 ms.
PEAK = .16             # Each note begins about as loud as the voice, and fades.
RISE, FADE = .008, .06 # Seconds.


def note(pitch, at):
    if at < 0: return 0.0
    turn = 2 * math.pi * pitch * at
    return min(1, at / RISE) * math.exp(-at / FADE) * (math.sin(turn) + .2 * math.sin(2 * turn))


def sample(notes, number):
    at = number / RATE
    end = min(1, (LASTS - at) / RISE)   # No click when it stops.
    return round(32767 * PEAK * end * sum(note(pitch, at - which * STEP) for which, pitch in enumerate(notes)))


def sound(*notes): return array.array("h", (sample(notes, number) for number in range(int(LASTS * RATE)))).tobytes()


RISING, FALLING = sound(LOW, HIGH), sound(HIGH, LOW)


class Chime:
    """Takes the place of a sentence's sound."""
    samples = len(RISING) // 2

    def __init__(self, sound): self.sound = sound

    def stop(self): pass

    async def __aiter__(self): yield self.sound
