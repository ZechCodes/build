//! A voice message is handed over as sound or not at all.
//!
//! The model can change between accepting a message and sending it, so the
//! question is asked twice: before anything touches the agent's session, where
//! waiting on its CLI is allowed, and again under the handoff's reservation.

use super::types::{DeliveryOutcome, PendingAgentTurn};
use crate::app::conversations::FrozenLegacyDelivery;
use crate::app::{AppMutex, AppState};
use crate::harness::installed::{listens, listens_when_asked_again, recording_refusal};
use crate::models::ModelChoice;
use crate::thread::ThreadItem;
use crate::timing::FrameTimer;
use crate::voice_message::must_be_heard;
use std::sync::Arc;

/// What the unread thread holds for a turn that reads it.
#[derive(Default)]
struct Unread {
    voice_messages: bool,
    anything_else: bool,
}

impl Unread {
    fn of(app: &AppState, turn: &PendingAgentTurn) -> Self {
        let mut unread = Self::default();
        if !turn.reads_unread_thread() {
            return unread;
        }
        let Ok(thread) = app.agent_conversation(&turn.owner, Some(&turn.agent_id)) else {
            return unread;
        };
        for item in &thread.items {
            match item {
                ThreadItem::Message(message) if message.awaits_legacy_delivery() => {
                    let spoken = must_be_heard(message);
                    unread.voice_messages |= spoken;
                    unread.anything_else |= !spoken;
                }
                _ => {}
            }
        }
        unread
    }
}

/// The choice this turn was queued with and the one the agent has now. Both
/// must take a recording: a session can be running on either.
fn choices(app: &AppState, turn: &PendingAgentTurn) -> Vec<ModelChoice> {
    let current = app
        .entity_agents(&turn.owner)
        .ok()
        .and_then(|agents| agents.by_id(&turn.agent_id))
        .map(|agent| agent.choice.clone());
    let mut choices = vec![turn.model_choice.clone()];
    choices.extend(current.filter(|current| *current != turn.model_choice));
    choices
}

fn unheard_by(choice: &ModelChoice) -> DeliveryOutcome {
    DeliveryOutcome::Unheard(recording_refusal(choice))
}

/// Why this turn must not start at all, asked before its session is opened,
/// interrupted or compacted. Unread messages that are not recordings still go;
/// the handoff leaves the recordings out.
pub(super) fn refuse_unheard(
    state: &Arc<AppMutex>,
    turn: &PendingAgentTurn,
    timer: &FrameTimer,
) -> Option<DeliveryOutcome> {
    if !turn.must_be_heard() && !turn.reads_unread_thread() {
        return None;
    }
    let (unread, choices, readings) = {
        let app = state.lock_agent(timer, &turn.owner, &turn.agent_id);
        let unread = Unread::of(&app, turn);
        if !turn.must_be_heard() && !unread.voice_messages {
            return None;
        }
        (unread, choices(&app, turn), Arc::clone(&app.cli_readings))
    };
    let deaf = choices
        .iter()
        .find(|choice| !listens_when_asked_again(&readings, choice))?;
    let has_more_to_say = unread.anything_else || !turn.only_points_at_unread();
    (turn.must_be_heard() || !has_more_to_say).then(|| unheard_by(deaf))
}

/// What a handoff does with the recordings it found.
pub(super) struct Recordings {
    pub(super) legacy_payload: Option<FrozenLegacyDelivery>,
    /// Whether the turn carries its recordings as sound.
    pub(super) heard: bool,
    /// Whether voice messages were left out and stay queued.
    pub(super) withheld: bool,
}

impl Recordings {
    /// Decided under the handoff's reservation, and once: the same answer
    /// says what is left out and what travels as sound.
    pub(super) fn settle(
        app: &AppState,
        turn: &PendingAgentTurn,
        legacy_payload: Option<FrozenLegacyDelivery>,
    ) -> Result<Self, DeliveryOutcome> {
        let has_recordings = turn
            .say
            .as_ref()
            .is_some_and(|say| !say.attachments.recordings.is_empty())
            || legacy_payload
                .as_ref()
                .is_some_and(FrozenLegacyDelivery::has_attachments);
        let deaf = if has_recordings {
            choices(app, turn)
                .into_iter()
                .find(|choice| !listens(&app.cli_readings, choice))
        } else {
            None
        };
        let Some(deaf) = deaf else {
            return Ok(Self {
                legacy_payload,
                heard: has_recordings,
                withheld: false,
            });
        };
        if turn.must_be_heard() {
            return Err(unheard_by(&deaf));
        }
        let (legacy_payload, withheld) = match legacy_payload {
            Some(frozen) => frozen.withholding_voice_messages(),
            None => (None, Vec::new()),
        };
        let withheld = !withheld.is_empty();
        if withheld && legacy_payload.is_none() && turn.only_points_at_unread() {
            return Err(unheard_by(&deaf));
        }
        Ok(Self {
            legacy_payload,
            heard: false,
            withheld,
        })
    }
}
