//! What a verb gives back: its answer, or the work its answer waits on.
//!
//! A verb that defers hands its [`DeferredWork`] UP, by return value, to the
//! dispatch that called it, and that dispatch hands it to a drain. Nothing
//! parks it on [`AppState`](crate::app::AppState) for a later collector, so a
//! caller cannot forget a job (the type is `#[must_use]`), and a second verb in
//! the same request cannot overwrite one.
use super::DeferredWork;
use serde_json::Value;
use std::path::PathBuf;

/// A verb's reply. Opaque outside `crate::app`: the `api/v1` facade only wraps
/// answers into it and passes it on.
#[must_use = "a deferred job dropped here never runs, and its verb never answers"]
pub struct VerbReply(Reply);

enum Reply {
    Answered(Value),
    Deferred(DeferredWork),
}

impl std::fmt::Debug for VerbReply {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.0 {
            Reply::Answered(value) => f.debug_tuple("Answered").field(value).finish(),
            Reply::Deferred(_) => f.write_str("Deferred(..)"),
        }
    }
}

impl VerbReply {
    pub(in crate::app) fn deferred(work: DeferredWork) -> Self {
        Self(Reply::Deferred(work))
    }

    pub(crate) fn is_deferred(&self) -> bool {
        matches!(self.0, Reply::Deferred(_))
    }

    /// The answer, or `Value::Null` — the placeholder no client sees — and
    /// the work the real answer waits on.
    pub(in crate::app) fn into_parts(self) -> (Value, Option<DeferredWork>) {
        match self.0 {
            Reply::Answered(value) => (value, None),
            Reply::Deferred(work) => (Value::Null, Some(work)),
        }
    }

    /// Whether the work this reply hands on changes the device registry.
    /// Until that work settles the registry is still changing, so nothing
    /// may reconcile it in between.
    pub(in crate::app) fn hands_on_registry_work(&self) -> bool {
        matches!(&self.0, Reply::Deferred(work) if work.changes_device_registry())
    }

    /// The answer this reply already holds; `None` for a deferral.
    pub(crate) fn answered(&self) -> Option<&Value> {
        match &self.0 {
            Reply::Answered(value) => Some(value),
            Reply::Deferred(_) => None,
        }
    }

    /// Rewrite an answer; a deferral passes through, since its answer does
    /// not exist yet.
    pub(crate) fn map_answer(self, map: impl FnOnce(Value) -> Value) -> Self {
        match self.0 {
            Reply::Answered(value) => Self(Reply::Answered(map(value))),
            deferred @ Reply::Deferred(_) => Self(deferred),
        }
    }

    /// The answer of a verb that never defers. A deferral here is this
    /// bridge's own bug: its work would be lost, so it stops loudly.
    pub(in crate::app) fn expect_answered(self, method: &str) -> Value {
        match self.0 {
            Reply::Answered(value) => value,
            Reply::Deferred(_) => panic!("{method} deferred work it has no drain for"),
        }
    }

    /// Name the paths a deferred lifecycle job will touch on disk. An answer,
    /// or any other work, passes through unchanged.
    pub(in crate::app) fn with_filesystem_paths(mut self, paths: Vec<PathBuf>) -> Self {
        if let Reply::Deferred(DeferredWork::Lifecycle(job)) = &mut self.0 {
            job.set_filesystem_paths(paths);
        }
        self
    }

    pub(in crate::app) fn into_work(self) -> Result<DeferredWork, Value> {
        match self.0 {
            Reply::Answered(value) => Err(value),
            Reply::Deferred(work) => Ok(work),
        }
    }
}

impl From<Value> for VerbReply {
    fn from(value: Value) -> Self {
        Self(Reply::Answered(value))
    }
}
