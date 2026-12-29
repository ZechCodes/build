//! What counts as a recording, and which recordings must be heard.
//!
//! Small audio files can be handed to a model that listens. A voice message is
//! more than a file: it is what the user said, so an agent that gets only its
//! name got nothing. Build never hands one over that way. A file the user
//! attached and an agent's own files keep arriving by name where they cannot
//! be heard.

use crate::thread::{MessageAttachment, MessageDeliveryStatus, MessageRole, ThreadMessage};
use crate::tracker::Actor;

/// Bound structured audio sent to a listening harness independently of uploads.
const MODEL_AUDIO_MAX_BYTES: u64 = 5 * 1_048_576;

/// The audio a model can be handed as sound. Any other format still reaches
/// the agent as the file its message names.
const HEARD_MIMES: [&str; 5] = [
    "audio/wav",
    "audio/mpeg",
    "audio/mp4",
    "audio/webm",
    "audio/ogg",
];

/// What the SPA's recorder calls every file it makes, `#` standing for a digit
/// of the time it started (`spa/src/core/voiceRecorder.js`).
const RECORDER_STEM: &str = "voice-message-####-##-##-##-##-##";

/// The ending the recorder gives each kind of audio it makes.
const RECORDER_FORMATS: [(&str, &str); 3] = [
    ("webm", "audio/webm"),
    ("m4a", "audio/mp4"),
    ("ogg", "audio/ogg"),
];

/// Audio descriptors travel with comment notices even when too large to hear.
pub(crate) fn is_audio_attachment(attachment: &MessageAttachment) -> bool {
    HEARD_MIMES.contains(&attachment.mime.as_str())
}

/// Whether `attachment` may be sent as audio input to a listening model.
pub(crate) fn is_recording(attachment: &MessageAttachment) -> bool {
    attachment.size <= MODEL_AUDIO_MAX_BYTES && is_audio_attachment(attachment)
}

/// Whether `attachment` was spoken into Build's recorder. An audio file the
/// user attached is not, however alike its name.
pub(crate) fn is_voice_message(attachment: &MessageAttachment) -> bool {
    is_recording(attachment)
        && attachment
            .name
            .rsplit_once('.')
            .is_some_and(|(stem, extension)| {
                is_recorder_stem(stem)
                    && RECORDER_FORMATS.contains(&(extension, attachment.mime.as_str()))
            })
}

fn is_recorder_stem(stem: &str) -> bool {
    stem.len() == RECORDER_STEM.len()
        && stem
            .bytes()
            .zip(RECORDER_STEM.bytes())
            .all(|(byte, expected)| match expected {
                b'#' => byte.is_ascii_digit(),
                _ => byte == expected,
            })
}

/// Whether `message` is the user speaking, in the conversation or in a task
/// comment Build carries here.
pub(crate) fn must_be_heard(message: &ThreadMessage) -> bool {
    is_the_users(message) && message.attachments.iter().any(is_voice_message)
}

/// Whether `message` is a voice message its agent has not been given.
pub(crate) fn is_unheard(message: &ThreadMessage) -> bool {
    must_be_heard(message)
        && message.seen_at.is_none()
        && matches!(
            message.delivery_status,
            None | Some(MessageDeliveryStatus::Queued | MessageDeliveryStatus::Failed)
        )
}

fn is_the_users(message: &ThreadMessage) -> bool {
    if message.role != MessageRole::User
        || message.from_agent.is_some()
        || message.from_webhook.is_some()
    {
        return false;
    }
    !message.from_build
        || message
            .task_notice
            .as_deref()
            .is_some_and(|notice| notice.actor.who == Actor::User)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shared with `spa/test/voiceRecorder.test.js`, so both sides agree.
    fn files(kind: &str) -> Vec<MessageAttachment> {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/voice/recorder-files.json")).unwrap();
        let text = |file: &serde_json::Value, field: &str| file[field].as_str().unwrap().to_owned();
        fixture[kind]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| MessageAttachment {
                name: text(file, "name"),
                path: "/store/file".into(),
                mime: text(file, "mime"),
                size: 5,
            })
            .collect()
    }

    #[test]
    fn large_audio_stays_a_file_even_with_a_recorder_filename() {
        let mut file = files("recorded").remove(0);
        file.size = 5 * 1_048_576;
        assert!(is_recording(&file));
        file.size += 1;
        assert!(is_audio_attachment(&file));
        assert!(!is_recording(&file));
        assert!(!is_voice_message(&file));
    }

    #[test]
    fn every_file_the_recorder_makes_is_a_voice_message() {
        for file in files("recorded") {
            assert!(is_voice_message(&file), "{file:?}");
        }
    }

    #[test]
    fn a_file_that_only_resembles_a_recording_is_not_a_voice_message() {
        let mistaken: Vec<_> = files("ordinary")
            .into_iter()
            .filter(is_voice_message)
            .collect();
        assert!(mistaken.is_empty(), "{mistaken:#?}");
    }
}
