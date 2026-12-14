//! Hook retirement off the app lock (#1519). Removing an agent or entity only
//! queues its target; one worker thread changes the registry and revokes
//! orphaned hosted hooks, in the order removals happened. The first job is
//! the boot reconcile against the agents that exist.
use std::collections::HashSet;
use std::sync::mpsc::{channel, Sender};
use std::sync::Arc;

use crate::store::webhook_inbox::WebhookTarget;
use crate::webhook_controls::WebhookSettings;

enum Job {
    Target(WebhookTarget),
    Entity(String),
    Reconcile(HashSet<WebhookTarget>),
    #[cfg(test)]
    Settle(Sender<()>),
}

/// The queue in front of the retirement worker.
#[derive(Clone)]
pub(in crate::app) struct HookRetirement {
    jobs: Sender<Job>,
}

impl HookRetirement {
    /// Start the worker on the bridge's runtime, when there is one, and
    /// queue the boot reconcile first.
    pub(in crate::app) fn start(
        settings: Arc<dyn WebhookSettings>,
        live: HashSet<WebhookTarget>,
    ) -> Option<Self> {
        let (jobs, queued) = channel::<Job>();
        let runtime = tokio::runtime::Handle::try_current().ok();
        let worker = move || {
            let _entered = runtime.as_ref().map(tokio::runtime::Handle::enter);
            queued
                .into_iter()
                .for_each(|job| run(settings.as_ref(), job));
        };
        let spawned = std::thread::Builder::new()
            .name("webhook-retirement".into())
            .spawn(worker);
        if let Err(error) = spawned {
            eprintln!("webhook retirement worker failed to start: {error}");
            return None;
        }
        let retirement = Self { jobs };
        retirement.queue(Job::Reconcile(live));
        Some(retirement)
    }

    pub(in crate::app) fn target_removed(&self, target: WebhookTarget) {
        self.queue(Job::Target(target));
    }

    pub(in crate::app) fn entity_removed(&self, entity_id: String) {
        self.queue(Job::Entity(entity_id));
    }

    /// Wait until every job queued before this call has run.
    #[cfg(test)]
    pub(in crate::app) fn settle(&self) {
        let (done, finished) = channel();
        self.queue(Job::Settle(done));
        let _ = finished.recv();
    }

    fn queue(&self, job: Job) {
        if self.jobs.send(job).is_err() {
            eprintln!("webhook retirement worker stopped; hooks were not retired");
        }
    }
}

fn run(settings: &dyn WebhookSettings, job: Job) {
    let outcome = match job {
        Job::Target(target) => settings.target_removed(&target).map(drop),
        Job::Entity(entity_id) => settings.entity_removed(&entity_id).map(drop),
        Job::Reconcile(live) => {
            settings.reconcile(&live);
            Ok(())
        }
        #[cfg(test)]
        Job::Settle(done) => {
            let _ = done.send(());
            Ok(())
        }
    };
    if let Err(error) = outcome {
        eprintln!("webhook target cleanup failed: {error}");
    }
}
