//! Waking the agents whose notices were still settling when the bridge went
//! down.
//!
//! A notice is stored at once and wakes its agent after the settle window,
//! which only the delivery queue remembers. At start this asks the store which
//! notices still wait for a wake, and queues one per agent the way each notice
//! first did.

use crate::app::runtime::stall_activity::is_stall_maintenance_message;
use crate::app::{AppMutex, AppState};
use crate::timing::LoggedAppLock;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// What the notices waiting for one agent ask of its wake.
struct LostWake {
    /// Maintenance is all it has waiting.
    maintenance: bool,
    /// One of them is what the agent stopped to wait for.
    at_once: bool,
}

type LostWakes = BTreeMap<String, LostWake>;

/// The entities with an agent to wake whose checkout is not there. Read from
/// the filesystem with the app mutex released, as a resume does.
pub(super) fn missing_checkouts(state: &Arc<AppMutex>) -> HashSet<String> {
    let checkouts: Vec<(String, Option<PathBuf>)> = {
        let app = LoggedAppLock::lock_device_read(state, "bridge.resume.notice_checkouts");
        let owners: HashSet<_> = app
            .lost_notice_wakes()
            .keys()
            .filter_map(|agent| app.entity_of_agent(agent))
            .collect();
        owners
            .into_iter()
            .map(|owner| {
                let checkout = app.stored_checkout(&owner);
                (owner, checkout)
            })
            .collect()
    };
    checkouts
        .into_iter()
        .filter(|(_, checkout)| !checkout.as_deref().is_some_and(Path::is_dir))
        .map(|(owner, _)| owner)
        .collect()
}

impl AppState {
    fn lost_notice_wakes(&self) -> LostWakes {
        let waiting = match self.store.as_ref().map(|store| store.waiting_notices()) {
            Some(Ok(waiting)) => waiting,
            Some(Err(error)) => {
                eprintln!("resume: waiting notices could not be read: {error}");
                Vec::new()
            }
            None => Vec::new(),
        };
        let mut wakes = LostWakes::new();
        for notice in waiting {
            let lost = wakes.entry(notice.wake.agent_id).or_insert(LostWake {
                maintenance: true,
                at_once: false,
            });
            lost.maintenance &= is_stall_maintenance_message(&notice.message);
            lost.at_once |= notice.wake.at_once;
        }
        wakes
    }

    /// Queue one wake for every agent with a notice it was never woken for,
    /// except the `resumed`: their own turn reads everything unread.
    ///
    /// A wake settles like any other notice, so what else Build has to say at
    /// start-up joins it, unless the agent is waiting for one of them.
    pub(super) fn wake_for_waiting_notices(&mut self, resumed: &[String], gone: &HashSet<String>) {
        let mut woken = 0;
        for (agent, lost) in self.lost_notice_wakes() {
            if resumed.contains(&agent) {
                continue;
            }
            match self.wake_for_waiting_notice(&agent, &lost, gone) {
                Ok(()) => woken += 1,
                Err(why) => eprintln!("resume: {agent} was not woken for its notices: {why}"),
            }
        }
        if woken > 0 {
            eprintln!("resume: waking {woken} agent(s) for notices still waiting");
        }
    }

    fn wake_for_waiting_notice(
        &mut self,
        agent: &str,
        lost: &LostWake,
        gone: &HashSet<String>,
    ) -> Result<(), String> {
        let owner = self.entity_of_agent(agent).ok_or("the agent is gone")?;
        if gone.contains(&owner) {
            return Err("its workspace is gone".into());
        }
        let addressed = self.current_service_agent(&owner, agent)?;
        if self.provider_recovery_blocks_resume(&owner, agent)? {
            return Err("its provider recovery was abandoned".into());
        }
        let phase = if lost.maintenance {
            "stalled_tasks"
        } else {
            "task_notice"
        };
        if lost.at_once {
            self.enqueue_awaited_notice(addressed, phase, None);
        } else {
            self.enqueue_build_notice(addressed, phase, None);
        }
        Ok(())
    }
}
