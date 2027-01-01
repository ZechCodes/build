//! Waking the agents whose notices were still settling when the bridge went
//! down.
//!
//! A notice is stored at once and wakes its agent after the settle window,
//! which only the delivery queue remembers. At start this asks the store which
//! notices still wait for a wake, and queues one per agent the way each notice
//! first did.

use crate::app::runtime::stall_activity::is_stall_maintenance_message;
use crate::app::{AppMutex, AppState};
use crate::store::Store;
use crate::timing::LoggedAppLock;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

/// What the notices waiting for one agent ask of its wake.
pub(super) struct LostWake {
    /// Maintenance is all it has waiting.
    maintenance: bool,
    /// One of them is what the agent stopped to wait for.
    at_once: bool,
    resume_workspace: bool,
}

pub(super) type LostWakes = BTreeMap<String, LostWake>;

/// The entities with an agent to wake whose checkout is not there. Read from
/// the filesystem with the app mutex released, as a resume does.
pub(super) fn missing_checkouts(state: &AppMutex) -> HashSet<String> {
    let wakes = state
        .store()
        .as_ref()
        .map(lost_notice_wakes)
        .unwrap_or_default();
    let checkouts: Vec<(String, Option<PathBuf>)> = {
        let app = LoggedAppLock::lock_device_read(state, "bridge.resume.notice_checkouts");
        let owners: HashSet<_> = wakes
            .keys()
            .filter_map(|agent| app.entity_of_agent(agent))
            .collect();
        owners
            .into_iter()
            .filter_map(|owner| {
                let checkout = app.stored_checkout(&owner);
                if checkout
                    .as_ref()
                    .is_some_and(|path| app.suspended_workspace_at(path).is_some())
                    || app
                        .runs
                        .get(&owner)
                        .is_some_and(|run| app.suspended_workspace_at(&run.worktree.path).is_some())
                {
                    return None;
                }
                Some((owner, checkout))
            })
            .collect()
    };
    checkouts
        .into_iter()
        .filter(|(_, checkout)| !checkout.as_deref().is_some_and(Path::is_dir))
        .map(|(owner, _)| owner)
        .collect()
}

pub(super) fn lost_notice_wakes(store: &Store) -> LostWakes {
    let waiting = match store.waiting_notices() {
        Ok(waiting) => waiting,
        Err(error) => {
            eprintln!("resume: waiting notices could not be read: {error}");
            Vec::new()
        }
    };
    let mut wakes = LostWakes::new();
    for notice in waiting {
        let lost = wakes.entry(notice.wake.agent_id).or_insert(LostWake {
            maintenance: true,
            at_once: false,
            resume_workspace: false,
        });
        lost.maintenance &= is_stall_maintenance_message(&notice.message);
        lost.at_once |= notice.wake.at_once;
        lost.resume_workspace |= notice.wake.resume_workspace;
    }
    wakes
}

impl AppState {
    /// Queue one wake for every agent with a notice it was never woken for,
    /// except the `resumed`: their own turn reads everything unread.
    ///
    /// A wake settles like any other notice, so what else Build has to say at
    /// start-up joins it, unless the agent is waiting for one of them.
    pub(super) fn wake_for_waiting_notices(
        &mut self,
        resumed: &[String],
        gone: &HashSet<String>,
        wakes: LostWakes,
    ) {
        let mut woken = 0;
        for (agent, lost) in wakes {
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
        if lost.resume_workspace {
            self.enqueue_comment_notice(addressed, lost.at_once);
        } else if lost.at_once {
            self.enqueue_awaited_notice(addressed, phase, None);
        } else {
            self.enqueue_build_notice(addressed, phase, None);
        }
        Ok(())
    }
}
