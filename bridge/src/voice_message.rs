//! What counts as a recording, and which recordings must be heard.
//!
//! Any audio file can be handed to a model that listens. A voice message is
//! more than a file: it is what the user said, so an agent that gets only its
//! name got nothing. Build never hands one over that way. A file the user
//! attached and an agent's own files keep arriving by name where they cannot
//! be heard.

use crate::thread::{MessageAttachment, MessageDeliveryStatus, MessageRole, ThreadMessage};
use crate::tracker::Actor;

/// The audio a model can be handed as sound. Any other format still reaches
/// the agent as the file its message names.
const HEARD_MIMES: [&str; 5] = [
    "audio/wav",
    "audio/mpeg",
    "audio/mp4",
    "audio/webm",
    "audio/ogg",
];

/// What the SPA's recorder calls every file it makes
/// (`spa/src/core/voiceRecorder.js`).
const RECORDER_PREFIX: &str = "voice-message";

/// Whether `attachment` is audio a model could listen to.
pub(crate) fn is_recording(attachment: &MessageAttachment) -> bool {
    HEARD_MIMES.contains(&attachment.mime.as_str())
}

/// Whether `attachment` was spoken into Build's recorder.
pub(crate) fn is_voice_message(attachment: &MessageAttachment) -> bool {
    is_recording(attachment) && attachment.name.starts_with(RECORDER_PREFIX)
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
