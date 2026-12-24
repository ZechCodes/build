//! Takes what the store has queued for agents to their threads. Each message
//! and the rows it settles are stored together, so an agent hears once whatever
//! restarts in between.

use super::holder_notice::HolderNews;
use super::notice::Ending;
use super::post_notice::OwnerNews;
use crate::app::scopes::{ScopeSet, ScopeSetBuilder};
use crate::app::tracker::delivery_admission::{covers, discovery_set};
use crate::app::tracker::scoped::mutation::add_agent_claims;
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState};
use crate::store::{AlertNotice, AlertNoticeKind, Store, StoreError};
use crate::timing::FrameTimer;
use std::sync::atomic::{AtomicBool, Ordering};

/// What became of one message on this pass.
pub(super) enum Outcome {
    /// It is stored, or nobody is left to read it.
    Settled,
    /// Its agent is busy with another write for a moment.
    Busy,
    /// Its project is archived, or its agent is being recovered.
    Held,
}

/// One message due to one agent.
pub(super) trait Due {
    fn agent_id(&self) -> &str;
    fn project_id(&self) -> &str;
    /// The agent is gone.
    fn undeliverable(&self, store: &Store) -> Result<Outcome, StoreError>;
    /// Store the message, with what it settles, and start the agent's turn.
    fn post(&self, write: &mut AgentWrite<'_>, entity: &str) -> Result<(), String>;
}

pub(super) struct Courier<'a> {
    pub state: &'a AppMutex,
    pub timer: &'a FrameTimer,
    pub store: &'a Store,
    pub stopped: &'a AtomicBool,
}

impl Courier<'_> {
    /// Deliver everything due. Whether something waits for a busy agent.
    ///
    /// What an agent was given goes first: the answer to its own ask names what
    /// it still holds.
    pub(super) fn run(&self) -> bool {
        let sources: [fn(&Self) -> Result<Vec<Box<dyn Due>>, StoreError>; 4] =
            [Self::handed, Self::posts, Self::taken, Self::endings];
        let mut waiting = false;
        for due in sources {
            match due(self) {
                Ok(due) => waiting |= self.deliver_all(&due),
                Err(error) => eprintln!("read what agents are owed: {error}"),
            }
        }
        waiting
    }

    fn handed(&self) -> Result<Vec<Box<dyn Due>>, StoreError> {
        Ok(HolderNews::grouped(self.notices(AlertNoticeKind::Handed)?))
    }

    fn posts(&self) -> Result<Vec<Box<dyn Due>>, StoreError> {
        let posts = self.store.handed_posts()?.into_iter();
        Ok(posts
            .map(|post| Box::new(OwnerNews(post)) as Box<dyn Due>)
            .collect())
    }

    fn taken(&self) -> Result<Vec<Box<dyn Due>>, StoreError> {
        Ok(HolderNews::grouped(self.notices(AlertNoticeKind::Taken)?))
    }

    fn endings(&self) -> Result<Vec<Box<dyn Due>>, StoreError> {
        let endings = self.notices(AlertNoticeKind::Resolved)?.into_iter();
        Ok(endings
            .map(|notice| Box::new(Ending(notice)) as Box<dyn Due>)
            .collect())
    }

    fn notices(&self, kind: AlertNoticeKind) -> Result<Vec<AlertNotice>, StoreError> {
        let mut all: Vec<AlertNotice> = Vec::new();
        loop {
            let after = all.last().map_or(0, |notice| notice.seq);
            let page = self.store.alert_notices(kind, after)?;
            if page.is_empty() {
                return Ok(all);
            }
            all.extend(page);
        }
    }

    fn deliver_all(&self, due: &[Box<dyn Due>]) -> bool {
        let mut waiting = false;
        for due in due {
            if self.stopped.load(Ordering::Acquire) {
                return false;
            }
            match self.deliver(due.as_ref()) {
                Ok(Outcome::Busy) => waiting = true,
                Ok(Outcome::Settled | Outcome::Held) => {}
                Err(error) => eprintln!("tell agent {}: {error}", due.agent_id()),
            }
        }
        waiting
    }

    fn deliver(&self, due: &dyn Due) -> Result<Outcome, String> {
        let Ok(app) = self.state.try_scoped(self.timer.family(), discovery_set()) else {
            return Ok(Outcome::Busy);
        };
        let claims = claims(&app, due);
        drop(app);
        let Some(grant) = self.state.scopes().try_reserve(self.timer.family(), claims) else {
            return Ok(Outcome::Busy);
        };
        let app = self.timer.lock_reserved(self.state, grant);
        if !covers(app.reservation(), &self::claims(&app, due)) {
            return Ok(Outcome::Busy);
        }
        let Some(entity) = app.reader_of(due) else {
            return due
                .undeliverable(self.store)
                .map_err(|error| error.to_string());
        };
        if app.refuse_archived_entity(&entity).is_err() || app.refuse_run_recovery(&entity).is_err()
        {
            return Ok(Outcome::Held);
        }
        due.post(
            &mut AgentWrite::reserved(self.state, self.timer, app),
            &entity,
        )?;
        Ok(Outcome::Settled)
    }
}

fn claims(app: &AppState, due: &dyn Due) -> ScopeSet {
    if app.device_lifecycle_dirty.get() {
        return ScopeSet::legacy_exclusive();
    }
    let Some(entity) = app.reader_of(due) else {
        return discovery_set();
    };
    add_agent_claims(app, ScopeSet::builder(), &entity, due.agent_id())
        .map_or_else(ScopeSet::legacy_exclusive, ScopeSetBuilder::build)
}

impl AppState {
    /// The owner of the agent a message is for, or `None` once it is gone.
    fn reader_of(&self, due: &dyn Due) -> Option<String> {
        self.live_task_delivery_agent(due.project_id(), due.agent_id())
            .ok()
    }
}
