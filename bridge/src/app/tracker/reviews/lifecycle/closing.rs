//! Complete off lock, then publish the captured task and workspace together.
use super::{projection, version};
use crate::api::v1::reviews::{errors, ReviewCloseParams};
use crate::app::git::deferred::DeferredGitWork;
use crate::app::tracker::reviews::observation::{ReviewInvalidation, ReviewPublicationGuard};
use crate::app::tracker::{StoredAnswer, TaskWrite};
use crate::app::VerbReply;
use crate::app::{AppState, DeferredGit, DeferredWork};
use crate::reviews::records::Review;
use crate::store::Store;
use crate::tracker::Actor;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::sync::Arc;
use tokio::sync::Notify;

struct CloseJob {
    publication: ReviewPublicationGuard,
    store: Store,
    project: String,
    params: ReviewCloseParams,
    actor: Actor,
    completion: RefCell<Option<TaskWrite>>,
    observation: ReviewInvalidation,
    reclaim_nudge: Arc<Notify>,
}

impl CloseJob {
    fn complete(&self) -> Result<Review, String> {
        let (review, task, events) = self.store.finish_review_with_task(
            &self.params.task_id, self.params.expected_version, &self.actor, &self.params.description,
        ).stored().map_err(|message| errors::service(message, json!({
            "task_id":self.params.task_id,"recovery":"Read tasks.review.get before retrying."
        })))?;
        let mut write = TaskWrite::by(self.actor.clone(), task);
        write.events = events;
        *self.completion.borrow_mut() = Some(write);
        Ok(review)
    }
}

impl DeferredGitWork for CloseJob {
    fn run(&self, _: &Value) -> Result<Value, String> {
        self.publication.start();
        let result = self.complete().map(|review| {
            projection::result(&self.store, review.clone()).unwrap_or_else(|error| {
                // Completion is durable; optional observations cannot refuse it.
                eprintln!("closed review projection {}: {error}", review.task_id);
                json!({"review": review})
            })
        });
        self.observation.prepare();
        result
    }

    fn invalidate(&self, app: &mut AppState) {
        let published = if let Some(write) = self.completion.take() {
            let observed = self.observation.install(app);
            app.publish_task_write(&self.project, &write);
            super::invalidates(app, self.observation.workspace());
            observed
        } else {
            // A sync may have saved a revision while this close held off
            // publication, even if the close itself saved nothing.
            self.observation
                .invalidate(app, &self.project, &self.params.task_id)
        };
        if published {
            self.publication.finish();
        }
    }

    fn invalidates_on_error(&self) -> bool {
        true
    }
}

impl Drop for CloseJob {
    fn drop(&mut self) {
        if self
            .completion
            .get_mut()
            .as_ref()
            .is_some_and(TaskWrite::finishes_a_workspace_task)
        {
            // Settlement has not taken the saved completion. The reclaim
            // sweep can check it once this job releases the publication hold.
            self.publication.release();
            self.reclaim_nudge.notify_one();
        }
    }
}

impl AppState {
    pub(crate) fn review_close(
        &mut self,
        params: ReviewCloseParams,
        actor: Actor,
    ) -> Result<VerbReply, String> {
        params.validate()?;
        let (project_id, task, review) = self.pull_request(&params.task_id)?;
        version(&review, params.expected_version)?;
        if !review
            .pull_request
            .as_ref()
            .expect("PR checked")
            .status
            .is_active()
        {
            return Err(errors::encode(
                "conflict",
                "Only active unmerged PRs can close",
                json!({"task_id":params.task_id,"recovery":"Reopen a Closed PR, or open a new PR after merge."}),
            ));
        }
        let store = self.tracker_store()?.clone();
        let observation = ReviewInvalidation::new(self, &review, &task);
        let job = CloseJob {
            publication: observation.hold_publication(self, &project_id),
            store,
            project: project_id,
            params,
            actor,
            completion: RefCell::default(),
            observation,
            reclaim_nudge: self.reclaim_nudge.clone(),
        };
        let work = DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(job),
            params: Value::Null,
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: None,
        }));
        Ok(VerbReply::deferred(work))
    }
}
