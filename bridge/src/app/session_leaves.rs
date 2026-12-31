//! What a session's legacy greeting, close and activity stamp touch, captured
//! when the frame handler is built so none of them waits for the app mutex.
//!
//! The session-control lane answers the same greeting from the same capture
//! ([`super::session_control::ControlServices`]); this is the copy the
//! ordinary dispatch path reads when a frame reaches it instead.

use std::sync::Arc;

use serde_json::{json, Value};

use super::session_pushes::{PushSources, SessionPushes};
use super::session_summaries::{persist_activity, Presence};
use super::watchers::WorktreeWatchers;
use super::{AppMutex, AppState};
use crate::changes::ChangeBus;
use crate::execution::CallContext as SessionSender;

pub(in crate::app) struct SessionLeaves {
    greeting: Value,
    peers: Arc<super::PeersSlot>,
    presence: Presence,
    store: Option<crate::store::Store>,
    pushes: Arc<SessionPushes>,
    sources: PushSources,
    bus: Arc<ChangeBus>,
    watchers: Arc<WorktreeWatchers>,
}

impl SessionLeaves {
    /// The greeting for `sender`, and its pushes started on the calling
    /// runtime, as [`AppState::subscribe_session_pushes`] starts them.
    pub(in crate::app) fn greet(&self, sender: &SessionSender) -> Value {
        let mut greeting = self.greeting.clone();
        greeting["bridge_epoch"] = json!(sender.bridge_epoch());
        self.peers
            .get()
            .advertise_peer_features(sender, &mut greeting);
        if sender.has_events() {
            let runtime = tokio::runtime::Handle::try_current().ok();
            self.pushes
                .subscribe(&self.sources, sender, runtime.as_ref());
        }
        greeting
    }

    /// A session ended: its peer, its screens, its pushes and its change
    /// subscriptions go, as [`AppState::drop_session`] and the locked close
    /// release them.
    ///
    /// The screens come from the published tab index. A spawn that carries a
    /// waiting screen's clients onto a new screen while this runs publishes
    /// that screen, so the index is read again after the first detach. A
    /// client still missed is closed, and the output sweep prunes it.
    pub(in crate::app) fn close(&self, state: &AppMutex, peers: &super::PeersSlot, id: &str) {
        peers.get().end_session(id);
        for _ in 0..2 {
            for screen in state.tabs().load().screen_handles() {
                screen.detach(id);
            }
        }
        self.pushes.unsubscribe(id);
        self.bus.unsubscribe(id);
        // Its subscriptions went with it; the watchers they covered follow.
        self.watchers.wake();
    }

    /// Stamp the user's activity without the app mutex. `false` when the
    /// published project list is not available (no read context yet, or a
    /// project deletion in progress); the caller stamps under the lock.
    pub(in crate::app) fn note_activity(&self, state: &AppMutex, now: i64) -> bool {
        let Some(context) = state.read_context() else {
            return false;
        };
        let Ok(projects) = context.presence_projects() else {
            return false;
        };
        let updated = self.presence.observe(now, || {
            for project in projects {
                self.bus.note_tasks(project, &[]);
            }
        });
        persist_activity(self.store.as_ref(), updated);
        true
    }
}

impl AppState {
    pub(in crate::app) fn session_leaves(&self) -> SessionLeaves {
        SessionLeaves {
            greeting: self.session_greeting(crate::bridge_epoch::current()),
            peers: self.peers_slot(),
            presence: self.user_session.clone(),
            store: self.store.clone(),
            pushes: Arc::clone(&self.session_pushes),
            sources: self.push_sources(),
            bus: self.changes(),
            watchers: self.watchers(),
        }
    }
}
