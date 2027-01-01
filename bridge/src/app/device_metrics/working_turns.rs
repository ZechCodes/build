//! Device-wide turn activity as observed by the agent pumps.

use crate::app::TabKey;
use crate::harness::{AgentStatus, SessionStatusSnapshot};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;
use tokio::time::Instant;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct TurnActivity {
    pub(super) active: bool,
    /// Retain the last-stop edge even when a whole turn fits between wakes.
    pub(super) stops: u64,
}

#[derive(Clone)]
pub(in crate::app) struct WorkingTurns {
    state: Arc<Mutex<Sessions>>,
    activity: watch::Sender<TurnActivity>,
}

#[derive(Default)]
struct Sessions {
    registered: HashMap<TabKey, Registration>,
    working: HashSet<TabKey>,
}

#[derive(Default)]
struct Registration {
    instance: String,
    native: NativeTurn,
    delivered: Option<Instant>,
    deliveries: Option<watch::Sender<Option<Instant>>>,
}

impl Sessions {
    fn current(&mut self, key: &TabKey, instance: &str) -> Option<&mut Registration> {
        self.registered
            .get_mut(key)
            .filter(|registered| registered.instance == instance)
    }
}

impl Default for WorkingTurns {
    fn default() -> Self {
        Self {
            state: Arc::default(),
            activity: watch::channel(TurnActivity::default()).0,
        }
    }
}

impl WorkingTurns {
    pub(super) fn subscribe(&self) -> watch::Receiver<TurnActivity> {
        self.activity.subscribe()
    }

    pub(in crate::app) fn register(&self, key: &TabKey, instance: Option<&str>) {
        let mut state = self.state.lock().unwrap();
        if state.registered.get(key).map(|tab| tab.instance.as_str()) == instance {
            return;
        }
        self.set_working(&mut state, key, false, false);
        match instance {
            Some(instance) => {
                state.registered.insert(
                    key.clone(),
                    Registration {
                        instance: instance.to_owned(),
                        ..Registration::default()
                    },
                );
            }
            None => {
                state.registered.remove(key);
            }
        }
    }

    pub(in crate::app) fn observe_native(
        &self,
        key: &TabKey,
        instance: &str,
        snapshot: &SessionStatusSnapshot,
        exiting: bool,
    ) {
        let mut state = self.state.lock().unwrap();
        let Some(tab) = state.current(key, instance) else {
            return;
        };
        let finished = tab.native.finished(snapshot);
        let working = !exiting
            && snapshot.status == AgentStatus::Working
            && snapshot.turn_open.unwrap_or(true);
        self.set_working(&mut state, key, working, finished);
    }

    /// Start a PTY turn at the fenced handoff even if its first bytes have
    /// already been consumed. The pump owns the ensuing paint deadline.
    pub(in crate::app) fn delivered_to_terminal(&self, key: &TabKey, instance: &str) {
        let mut state = self.state.lock().unwrap();
        let Some(tab) = state.current(key, instance) else {
            return;
        };
        tab.delivered = Some(Instant::now());
        if let Some(deliveries) = &tab.deliveries {
            deliveries.send_replace(tab.delivered);
        }
        self.set_working(&mut state, key, true, false);
    }

    pub(in crate::app) fn terminal_deliveries(
        &self,
        key: &TabKey,
        instance: &str,
    ) -> Option<watch::Receiver<Option<Instant>>> {
        let mut state = self.state.lock().unwrap();
        let tab = state.current(key, instance)?;
        let delivered = tab.delivered;
        Some(
            tab.deliveries
                .get_or_insert_with(|| watch::channel(delivered).0)
                .subscribe(),
        )
    }

    pub(in crate::app) fn terminal_painted(&self, key: &TabKey, instance: &str) -> bool {
        let mut state = self.state.lock().unwrap();
        if !state
            .current(key, instance)
            .is_some_and(|tab| tab.delivered.is_some())
        {
            return false;
        }
        self.set_working(&mut state, key, true, false);
        true
    }

    pub(in crate::app) fn terminal_quiet(&self, key: &TabKey, instance: &str, deadline: Instant) {
        let mut state = self.state.lock().unwrap();
        let still_quiet = state.current(key, instance).is_some_and(|tab| {
            tab.delivered
                .is_none_or(|at| at + crate::pty::AGENT_WORKING_WINDOW <= deadline)
        });
        if still_quiet {
            self.set_working(&mut state, key, false, false);
        }
    }

    fn set_working(&self, state: &mut Sessions, key: &TabKey, working: bool, finished: bool) {
        let was_active = !state.working.is_empty();
        if working {
            if !state.working.contains(key) {
                state.working.insert(key.clone());
            }
        } else {
            state.working.remove(key);
        }
        let active = !state.working.is_empty();
        let stopped = !active && (was_active || finished);
        if active != was_active || stopped {
            self.activity.send_modify(|activity| {
                activity.active = active;
                if stopped {
                    activity.stops = activity.stops.wrapping_add(1);
                }
            });
        }
    }

    #[cfg(test)]
    fn observe(&self, key: &TabKey, instance: &str, working: bool, finished: bool) {
        let mut state = self.state.lock().unwrap();
        if state.current(key, instance).is_some() {
            self.set_working(&mut state, key, working, finished);
        }
    }
}

/// Keep evidence of a complete turn even if its working snapshot was
/// coalesced. EOF and the status pump share the same observation boundary.
#[derive(Default)]
struct NativeTurn {
    ended: u64,
    successes: u64,
    legacy_finish: Option<String>,
}

impl NativeTurn {
    fn finished(&mut self, snapshot: &SessionStatusSnapshot) -> bool {
        let ended = snapshot.ended_turn_count > self.ended;
        let successful = snapshot.successful_turn_count > self.successes;
        self.ended = self.ended.max(snapshot.ended_turn_count);
        self.successes = self.successes.max(snapshot.successful_turn_count);
        let legacy_finished =
            snapshot.turn_open.is_none() && snapshot.last_worked_at > self.legacy_finish;
        if legacy_finished {
            self.legacy_finish.clone_from(&snapshot.last_worked_at);
        }
        ended || successful || legacy_finished
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(name: &str) -> TabKey {
        TabKey::agent(std::path::Path::new(name), name)
    }

    #[test]
    fn only_the_last_working_agent_requests_a_final_sample() {
        let turns = WorkingTurns::default();
        let a = key("a");
        let b = key("b");
        let activity = turns.subscribe();
        turns.register(&a, Some("a1"));
        turns.register(&b, Some("b1"));
        assert_eq!(*activity.borrow(), TurnActivity::default());

        turns.observe(&a, "a1", true, false);
        turns.observe(&b, "b1", true, false);
        turns.observe(&a, "a1", false, true);
        assert_eq!(
            *activity.borrow(),
            TurnActivity {
                active: true,
                stops: 0
            }
        );

        turns.register(&b, None);
        assert_eq!(
            *activity.borrow(),
            TurnActivity {
                active: false,
                stops: 1
            }
        );
    }

    #[test]
    fn a_short_turn_is_retained_and_an_old_session_cannot_restart_it() {
        let turns = WorkingTurns::default();
        let key = key("a");
        let activity = turns.subscribe();
        turns.register(&key, Some("a1"));
        turns.observe(&key, "a1", true, false);
        turns.register(&key, Some("a2"));
        turns.observe(&key, "a1", true, false);
        assert_eq!(
            *activity.borrow(),
            TurnActivity {
                active: false,
                stops: 1
            }
        );
    }

    #[test]
    fn a_completed_turn_is_observed_even_if_its_working_snapshot_was_coalesced() {
        let turns = WorkingTurns::default();
        let key = key("a");
        let activity = turns.subscribe();
        turns.register(&key, Some("a1"));
        turns.observe(&key, "a1", false, true);
        assert_eq!(
            *activity.borrow(),
            TurnActivity {
                active: false,
                stops: 1
            }
        );
    }

    #[test]
    fn native_background_work_does_not_keep_the_device_active() {
        let turns = WorkingTurns::default();
        let key = key("a");
        let activity = turns.subscribe();
        turns.register(&key, Some("a1"));
        let mut snapshot = SessionStatusSnapshot::new(AgentStatus::Working);
        snapshot.turn_open = Some(true);
        turns.observe_native(&key, "a1", &snapshot, false);
        assert!(activity.borrow().active);

        snapshot.turn_open = Some(false);
        turns.observe_native(&key, "a1", &snapshot, false);
        assert_eq!(
            *activity.borrow(),
            TurnActivity {
                active: false,
                stops: 1
            }
        );
    }

    #[test]
    fn a_legacy_delivery_starts_work_even_before_the_byte_pump_watches() {
        let turns = WorkingTurns::default();
        let key = key("a");
        let activity = turns.subscribe();
        turns.register(&key, Some("a1"));

        assert!(!turns.terminal_painted(&key, "a1"), "startup paint");
        turns.delivered_to_terminal(&key, "a1");
        let delivery = turns.terminal_deliveries(&key, "a1").unwrap();
        assert!(delivery.borrow().is_some());
        assert!(activity.borrow().active);
        turns.register(&key, Some("a2"));
        assert!(!turns.terminal_painted(&key, "a1"), "retired terminal");
        assert_eq!(activity.borrow().stops, 1);
    }

    #[test]
    fn native_completion_observed_twice_requests_just_one_final_sample() {
        let turns = WorkingTurns::default();
        let key = key("a");
        let activity = turns.subscribe();
        turns.register(&key, Some("a1"));
        let mut snapshot = SessionStatusSnapshot::new(AgentStatus::Waiting);
        snapshot.ended_turn_count = 1;
        turns.observe_native(&key, "a1", &snapshot, false);
        turns.observe_native(&key, "a1", &snapshot, true);
        turns.register(&key, None);
        assert_eq!(
            *activity.borrow(),
            TurnActivity {
                active: false,
                stops: 1
            }
        );
    }
}
