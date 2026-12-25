//! The one audio format a transcriber is given.

/// Samples per second of every recording.
pub const SAMPLE_RATE: u32 = 16_000;
/// The largest recording, header included: an attachment's limit, and about
/// two minutes and forty seconds.
pub const MAX_AUDIO_BYTES: usize = crate::app::ATTACHMENT_MAX_BYTES as usize;

const HEADER_BYTES: usize = 44;
const BYTES_PER_SECOND: u32 = SAMPLE_RATE * 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AudioError {
    #[error("the recording is too long to transcribe")]
    TooLong,
    #[error("the recording is empty")]
    Empty,
    #[error("the recording is not a 16 kHz mono 16-bit WAV file")]
    WrongFormat,
}

/// A 16 kHz mono 16-bit PCM WAV file with the plain 44-byte header, checked to
/// be exactly that so no transcriber parses anything a client made up.
#[derive(Clone)]
pub struct WavAudio {
    bytes: Vec<u8>,
}

/// Says how much audio there is, never what is in it.
impl std::fmt::Debug for WavAudio {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "WavAudio({} bytes)", self.bytes.len())
    }
}

impl WavAudio {
    pub fn parse(bytes: Vec<u8>) -> Result<Self, AudioError> {
        if bytes.len() > MAX_AUDIO_BYTES {
            return Err(AudioError::TooLong);
        }
        let samples = bytes.get(HEADER_BYTES..).ok_or(AudioError::WrongFormat)?;
        if !samples.len().is_multiple_of(2) || bytes[..HEADER_BYTES] != header(samples.len()) {
            return Err(AudioError::WrongFormat);
        }
        if samples.is_empty() {
            return Err(AudioError::Empty);
        }
        Ok(Self { bytes })
    }

    /// A second of silence: what the settings test sends, so testing never
    /// needs a microphone or a recording of anyone.
    pub fn silence() -> Self {
        let samples = BYTES_PER_SECOND as usize;
        let mut bytes = header(samples).to_vec();
        bytes.resize(HEADER_BYTES + samples, 0);
        Self { bytes }
    }

    /// `samples` as a recording of its own.
    pub(super) fn from_samples(samples: &[i16]) -> Self {
        let mut bytes = header(samples.len() * 2).to_vec();
        bytes.extend(samples.iter().flat_map(|sample| sample.to_le_bytes()));
        Self { bytes }
    }

    pub(super) fn samples(&self) -> Vec<i16> {
        let pairs = self.bytes[HEADER_BYTES..].chunks_exact(2);
        pairs
            .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
            .collect()
    }

    /// The whole WAV file.
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}

fn header(samples: usize) -> [u8; HEADER_BYTES] {
    let samples = u32::try_from(samples).unwrap_or(u32::MAX - 36);
    let mut header = [0; HEADER_BYTES];
    header[..4].copy_from_slice(b"RIFF");
    header[4..8].copy_from_slice(&(samples + 36).to_le_bytes());
    header[8..16].copy_from_slice(b"WAVEfmt ");
    header[16..20].copy_from_slice(&16u32.to_le_bytes());
    header[20..22].copy_from_slice(&1u16.to_le_bytes());
    header[22..24].copy_from_slice(&1u16.to_le_bytes());
    header[24..28].copy_from_slice(&SAMPLE_RATE.to_le_bytes());
    header[28..32].copy_from_slice(&BYTES_PER_SECOND.to_le_bytes());
    header[32..34].copy_from_slice(&2u16.to_le_bytes());
    header[34..36].copy_from_slice(&16u16.to_le_bytes());
    header[36..40].copy_from_slice(b"data");
    header[40..44].copy_from_slice(&samples.to_le_bytes());
    header
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_exactly_the_one_format() {
        let good = WavAudio::silence().bytes().to_vec();
        assert_eq!(WavAudio::parse(good.clone()).unwrap().bytes(), good);

        // Stereo, 44.1 kHz, 8-bit, a compressed codec, and a wrong length.
        for (offset, value) in [(22, 2), (24, 0x44), (34, 8), (20, 3), (40, 7), (0, b'X')] {
            let mut bad = good.clone();
            bad[offset] = value;
            assert_eq!(WavAudio::parse(bad).unwrap_err(), AudioError::WrongFormat);
        }
        let mut torn = good.clone();
        torn.pop();
        assert_eq!(WavAudio::parse(torn).unwrap_err(), AudioError::WrongFormat);
        assert_eq!(
            WavAudio::parse(b"RIFF".to_vec()).unwrap_err(),
            AudioError::WrongFormat
        );
    }

    #[test]
    fn refuses_silence_of_no_length_and_audio_past_the_limit() {
        assert_eq!(
            WavAudio::parse(header(0).to_vec()).unwrap_err(),
            AudioError::Empty
        );
        assert_eq!(
            WavAudio::parse(vec![0; MAX_AUDIO_BYTES + 1]).unwrap_err(),
            AudioError::TooLong
        );
    }

    #[test]
    fn samples_go_in_and_come_out_unchanged() {
        let samples = [0, 1, -1, i16::MAX, i16::MIN];
        let audio = WavAudio::from_samples(&samples);
        assert_eq!(audio.samples(), samples);
        assert!(WavAudio::parse(audio.bytes().to_vec()).is_ok());
    }

    #[test]
    fn debug_never_prints_audio() {
        assert_eq!(
            format!("{:?}", WavAudio::silence()),
            "WavAudio(32044 bytes)"
        );
    }
}
