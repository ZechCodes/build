//! Device-wide turn activity as observed by the agent pumps.

use crate::app::TabKey;
use crate::harness::{AgentStatus, SessionStatusSnapshot};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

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
    registered: HashMap<TabKey, String>,
    working: HashSet<TabKey>,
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
        if state.registered.get(key).map(String::as_str) == instance {
            return;
        }
        let was_working = !state.working.is_empty();
        state.working.remove(key);
        match instance {
            Some(instance) => {
                state.registered.insert(key.clone(), instance.to_owned());
            }
            None => {
                state.registered.remove(key);
            }
        }
        self.publish(was_working, !state.working.is_empty(), false);
    }

    pub(in crate::app) fn observe(
        &self,
        key: &TabKey,
        instance: &str,
        working: bool,
        finished: bool,
    ) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.registered.get(key).map(String::as_str) != Some(instance) {
            return false;
        }
        let was_working = !state.working.is_empty();
        if working {
            state.working.insert(key.clone());
        } else {
            state.working.remove(key);
        }
        self.publish(was_working, !state.working.is_empty(), finished);
        true
    }

    fn publish(&self, was_working: bool, working: bool, finished: bool) {
        let stopped = !working && (was_working || finished);
        if working != was_working || stopped {
            self.activity.send_modify(|activity| {
                activity.active = working;
                if stopped {
                    activity.stops = activity.stops.wrapping_add(1);
                }
            });
        }
    }
}

/// Remember completions even when the status watch coalesces a whole turn.
#[derive(Default)]
pub(in crate::app) struct NativeTurn {
    successes: u64,
    legacy_finish: Option<String>,
}

impl NativeTurn {
    pub(in crate::app) fn observe(
        &mut self,
        turns: &WorkingTurns,
        key: &TabKey,
        instance: &str,
        snapshot: &SessionStatusSnapshot,
        changed: bool,
        ended: bool,
    ) {
        let successful = std::mem::replace(&mut self.successes, snapshot.successful_turn_count)
            < snapshot.successful_turn_count;
        let legacy_finished = snapshot.turn_open.is_none()
            && snapshot.last_worked_at.is_some()
            && self.legacy_finish != snapshot.last_worked_at;
        if legacy_finished {
            self.legacy_finish.clone_from(&snapshot.last_worked_at);
        }
        let finished = ended || successful || legacy_finished;
        if changed || finished {
            let working =
                snapshot.status == AgentStatus::Working && snapshot.turn_open.unwrap_or(true);
            turns.observe(key, instance, working, finished);
        }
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
        let mut native = NativeTurn::default();
        let mut snapshot = SessionStatusSnapshot::new(AgentStatus::Working);
        snapshot.turn_open = Some(true);
        native.observe(&turns, &key, "a1", &snapshot, true, false);
        assert!(activity.borrow().active);

        snapshot.turn_open = Some(false);
        native.observe(&turns, &key, "a1", &snapshot, true, true);
        assert_eq!(
            *activity.borrow(),
            TurnActivity {
                active: false,
                stops: 1
            }
        );
    }
}
