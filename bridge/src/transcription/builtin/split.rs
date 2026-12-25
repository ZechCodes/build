//! Cuts a recording into pieces the model can hold.
//!
//! Past about a minute the model drops and repeats sentences, and its memory
//! grows with the square of the length. Cut to 20 seconds it does neither.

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
