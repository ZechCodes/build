//! Cuts a recording into pieces the model can hold.
//!
//! Past about a minute the model drops and repeats sentences, and its memory
//! grows with the square of the length. Cut to 20 seconds it does neither.
//!
//! It also tends to hear nothing at all in a piece that opens with more than
//! half a second of quiet. Quiet later on does no harm. So the opening is cut
//! off, and sent as a part of its own rather than dropped, in case the guess
//! about where speech starts is wrong.

use crate::transcription::SAMPLE_RATE;
use std::ops::Range;

const SECOND: usize = SAMPLE_RATE as usize;
const LONGEST_PIECE: usize = 20 * SECOND;
/// How far before the limit a pause is looked for.
const LOOK_BACK: usize = 8 * SECOND;
const PAUSE: usize = SECOND / 5;
const STEP: usize = SECOND / 50;

/// Sound is judged in slices this long.
const SLICE: usize = SECOND / 10;
/// How much sound a piece needs before saying nothing about it is a failure.
const SPOKEN_SLICES: usize = 5;
/// Quieter than this on average, a slice is room noise in any recording.
const FLOOR: u64 = 150;
/// So is a slice below this share of the recording's loudest one.
const SHARE_OF_LOUDEST: u64 = 5;

/// Speech keeps this much of the quiet before it, so a soft first sound does.
const MARGIN: usize = 3 * SLICE;
/// A shorter opening than this does no harm.
const SHORTEST_OPENING: usize = 4 * SLICE;
/// Quieter than this on average, a slice is silent whatever surrounds it.
const SILENT: f64 = 20.0;
/// A quiet opening is clear when speech is this many times louder.
const CLEARLY_LOUDER: f64 = 10.0;

/// `samples` in order and whole, in pieces of at most 20 seconds. Each cut is
/// at the quietest moment near the limit, so speech without any pause is cut
/// where it is least loud and loses nothing.
pub(super) fn pieces(samples: &[i16]) -> Vec<&[i16]> {
    let mut pieces = Vec::new();
    let mut rest = samples;
    while rest.len() > LONGEST_PIECE {
        let (piece, after) = rest.split_at(quietest_moment(rest));
        pieces.push(piece);
        rest = after;
    }
    pieces.push(rest);
    pieces
}

fn quietest_moment(samples: &[i16]) -> usize {
    let candidates: Range<usize> = LONGEST_PIECE - LOOK_BACK..LONGEST_PIECE - PAUSE;
    // Backwards, so equally quiet moments make the fewest pieces.
    candidates
        .step_by(STEP)
        .rev()
        .min_by_key(|start| loudness(&samples[*start..start + PAUSE]))
        .map_or(LONGEST_PIECE, |start| start + PAUSE / 2)
}

/// The mean distance from silence.
fn loudness(samples: &[i16]) -> u64 {
    let total: u64 = samples.iter().map(|it| u64::from(it.unsigned_abs())).sum();
    total / samples.len().max(1) as u64
}

/// `piece` with its opening apart, if that is plainly quiet all through:
/// nothing in it stands out from the quietest moment, and the speech after it
/// is far louder. Otherwise whole.
pub(super) fn after_clear_quiet(piece: &[i16]) -> Vec<&[i16]> {
    let levels = levels(piece);
    let quiet = SILENT.max(2.0 * quietest(&levels));
    let clear = loudest(&levels) >= (CLEARLY_LOUDER * quiet).max(FLOOR as f64);
    let start = levels.iter().position(|level| *level > quiet);
    start
        .filter(|_| clear)
        .and_then(|start| apart(piece, start))
        .map_or_else(|| vec![piece], |(opening, rest)| vec![opening, rest])
}

/// `piece` cut before each place speech seems to start, going back from the
/// last. This looks past a click or a steady noise, but can take a short first
/// word for a click, so it is only for a piece the model heard nothing in.
pub(super) fn at_likely_starts(piece: &[i16]) -> Vec<&[i16]> {
    let mut parts = Vec::new();
    let mut opening = piece;
    while let Some((before, rest)) = likely_start(opening).and_then(|start| apart(opening, start)) {
        parts.push(rest);
        opening = before;
    }
    parts.push(opening);
    parts.reverse();
    parts
}

/// Cut `piece` a margin before the slice `start`, if that leaves an opening.
fn apart(piece: &[i16], start: usize) -> Option<(&[i16], &[i16])> {
    let cut = (start * SLICE).checked_sub(MARGIN)?;
    (cut >= SHORTEST_OPENING).then(|| piece.split_at(cut))
}

/// The slice where speech most likely starts. The later of two guesses: plain
/// loudness finds it over a hiss, and sharpness over a fan or a rumble.
fn likely_start(piece: &[i16]) -> Option<usize> {
    let loud = first_rise(&levels(piece), 2.0, 5.0);
    let sharp = first_rise(&sharpness(piece), 1.5, 12.0);
    loud.max(sharp)
}

/// The first slice that stands out from the quietest and is a fair share of
/// the loudest, as most of the slices right behind it are. A click ends sooner.
fn first_rise(levels: &[f64], over_quietest: f64, share_of_loudest: f64) -> Option<usize> {
    let least = (over_quietest * quietest(levels)).max(loudest(levels) / share_of_loudest);
    let stands_out = |level: &&f64| **level >= least;
    levels
        .windows(4)
        .position(|next| next[0] >= least && next.iter().filter(stands_out).count() >= 3)
}

/// How loud each whole slice is.
fn levels(samples: &[i16]) -> Vec<f64> {
    let total = |slice: &[i16]| {
        slice
            .iter()
            .map(|it| f64::from(it.unsigned_abs()))
            .sum::<f64>()
    };
    let (slices, _) = samples.as_chunks::<SLICE>();
    let slices = slices.iter();
    slices.map(|slice| total(slice) / SLICE as f64).collect()
}

/// How much each whole slice changes from sample to sample, which speech does
/// far more than a low noise as loud.
fn sharpness(samples: &[i16]) -> Vec<f64> {
    let change = |pair: &[i16]| f64::from(pair[0].abs_diff(pair[1]));
    let (slices, _) = samples.as_chunks::<SLICE>();
    slices
        .iter()
        .map(|slice| slice.windows(2).map(change).sum())
        .collect()
}

fn quietest(levels: &[f64]) -> f64 {
    levels.iter().copied().reduce(f64::min).unwrap_or(0.0)
}

fn loudest(levels: &[f64]) -> f64 {
    levels.iter().copied().fold(0.0, f64::max)
}

/// Tells speech from quiet, against the loudest moment of one recording.
pub(super) struct Ear {
    threshold: u64,
}

impl Ear {
    pub(super) fn tuned_to(recording: &[i16]) -> Self {
        let loudest = recording.chunks(SLICE).map(loudness).max().unwrap_or(0);
        Self {
            threshold: FLOOR.max(loudest / SHARE_OF_LOUDEST),
        }
    }

    pub(super) fn hears_speech(&self, piece: &[i16]) -> bool {
        let loud = |slice: &&[i16]| loudness(slice) > self.threshold;
        piece
            .chunks(SLICE)
            .filter(loud)
            .nth(SPOKEN_SLICES - 1)
            .is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(seconds: f64, level: i16) -> Vec<i16> {
        let length = (seconds * SECOND as f64) as usize;
        (0..length)
            .map(|at| if at / 40 % 2 == 0 { level } else { -level })
            .collect()
    }

    #[test]
    fn a_short_recording_stays_whole() {
        let recording = tone(20.0, 5000);
        assert_eq!(pieces(&recording), [&recording[..]]);
    }

    #[test]
    fn an_even_recording_is_cut_as_seldom_as_possible() {
        assert_eq!(pieces(&tone(45.0, 5000)).len(), 3);
    }

    #[test]
    fn a_long_recording_is_cut_in_its_pauses() {
        let recording = [
            tone(15.0, 5000),
            tone(0.4, 20),
            tone(18.0, 5000),
            tone(0.4, 20),
            tone(9.0, 5000),
        ]
        .concat();
        let cut = pieces(&recording);
        assert_eq!(cut.concat(), recording);
        let ends = [cut[0].len(), cut[0].len() + cut[1].len()];
        for (end, pause) in ends.into_iter().zip([15.0, 33.4]) {
            let seconds = end as f64 / SECOND as f64;
            assert!((pause..pause + 0.4).contains(&seconds), "cut at {seconds}");
        }
    }

    /// A word spoken across the limit with nothing to split at.
    #[test]
    fn speech_without_a_pause_is_cut_and_loses_nothing() {
        let mut recording = tone(70.0, 5000);
        // One dip, as inside a word, is the best place there is.
        for sample in &mut recording[17 * SECOND..17 * SECOND + PAUSE] {
            *sample /= 2;
        }
        let cut = pieces(&recording);
        assert_eq!(cut.concat(), recording);
        assert!(cut.iter().all(|piece| piece.len() <= LONGEST_PIECE));
        assert_eq!(cut[0].len(), 17 * SECOND + PAUSE / 2);
    }

    /// `sound` with a low hum as loud as `level` under all of it.
    fn over_a_hum(mut sound: Vec<i16>, level: f64) -> Vec<i16> {
        for (at, sample) in sound.iter_mut().enumerate() {
            let turn = at as f64 / SECOND as f64 * 60.0 * std::f64::consts::TAU;
            *sample += (turn.sin() * level) as i16;
        }
        sound
    }

    fn seconds(parts: &[&[i16]]) -> Vec<f64> {
        let tenths = |part: &&[i16]| (part.len() as f64 / SLICE as f64).round() / 10.0;
        parts.iter().map(tenths).collect()
    }

    #[test]
    fn a_quiet_opening_is_set_apart_and_nothing_is_dropped() {
        for quiet in [0, 3, 200] {
            let recording = [tone(1.5, quiet), tone(3.0, 5000), tone(2.0, quiet)].concat();
            let parts = after_clear_quiet(&recording);
            assert_eq!(seconds(&parts), [1.2, 5.3], "a margin, and the end stays");
            assert_eq!(parts.concat(), recording);
        }
    }

    #[test]
    fn a_soft_first_sound_ends_the_quiet_opening() {
        let recording = [tone(1.5, 10), tone(0.4, 60), tone(3.0, 5000)].concat();
        assert_eq!(seconds(&after_clear_quiet(&recording)), [1.2, 3.7]);
    }

    #[test]
    fn a_recording_without_a_clear_quiet_opening_stays_whole() {
        let recordings = [
            ("speech at once", tone(3.0, 5000)),
            ("a short pause", [tone(0.6, 0), tone(3.0, 5000)].concat()),
            (
                "a word first",
                [tone(0.2, 5000), tone(2.0, 0), tone(3.0, 5000)].concat(),
            ),
            ("a noisy room", [tone(2.0, 800), tone(3.0, 5000)].concat()),
            ("a faint speaker", [tone(2.0, 15), tone(3.0, 140)].concat()),
            ("silence", tone(3.0, 0)),
            ("a moment", tone(0.05, 5000)),
            ("nothing", Vec::new()),
        ];
        for (what, recording) in recordings {
            assert_eq!(after_clear_quiet(&recording), [&recording[..]], "{what}");
        }
    }

    #[test]
    fn the_likely_start_is_found_past_a_click_and_under_noise() {
        let pause = |before: Vec<i16>| [before, tone(3.0, 5000)].concat();
        let recordings = [
            ("a click", pause([tone(0.15, 9000), tone(1.85, 5)].concat())),
            ("a noisy room", pause(tone(2.0, 1500))),
            ("a faint speaker", [tone(2.0, 15), tone(3.0, 140)].concat()),
            ("a loud hum", over_a_hum(pause(tone(2.0, 0)), 6000.0)),
        ];
        for (what, recording) in recordings {
            let parts = at_likely_starts(&recording);
            assert_eq!(seconds(&parts), [1.7, 3.3], "{what}");
            assert_eq!(parts.concat(), recording, "{what}");
        }
    }

    #[test]
    fn soft_words_before_loud_ones_get_a_part_of_their_own() {
        let recording = [tone(1.5, 5), tone(2.0, 500), tone(1.0, 5), tone(3.0, 5000)].concat();
        assert_eq!(seconds(&at_likely_starts(&recording)), [1.2, 3.0, 3.3]);
    }

    #[test]
    fn a_recording_without_speech_has_no_likely_start() {
        let recordings = [Vec::new(), tone(0.1, 9000), tone(5.0, 0), tone(5.0, 2000)];
        for recording in recordings
            .into_iter()
            .chain([over_a_hum(tone(5.0, 0), 3000.0)])
        {
            assert_eq!(at_likely_starts(&recording), [&recording[..]]);
        }
    }

    #[test]
    fn speech_is_told_from_room_noise_and_from_silence() {
        let recording = [tone(5.0, 8000), tone(5.0, 400)].concat();
        let ear = Ear::tuned_to(&recording);
        assert!(ear.hears_speech(&tone(0.6, 3000)), "quieter speech counts");
        assert!(!ear.hears_speech(&tone(0.3, 8000)), "a click does not");
        assert!(!ear.hears_speech(&tone(10.0, 400)), "a fan does not");
        assert!(!Ear::tuned_to(&tone(5.0, 100)).hears_speech(&tone(5.0, 100)));
    }
}
