//! Re-read received refs; callers run this off the app mutex.
use crate::reviews::model::*;
use crate::reviews::publication::{self, ReceivedCommit};
use crate::reviews::records::Review;
use crate::store::Store;
use crate::timing::workspace_review::{self as profile, Stage};
use crate::tracker::Actor;
use std::time::Duration;

#[path = "observations.rs"]
mod observations;
#[path = "recovery.rs"]
pub(crate) mod recovery;
#[path = "since_review.rs"]
pub(crate) mod since_review;

#[derive(Clone, Debug)]
pub struct SyncResult {
    pub project_path: String,
    pub task_id: String,
    pub workspace_id: String,
    pub persisted: bool,
    pub retry: bool,
}

pub fn reconcile(store: &Store, task_id: &str) -> Result<SyncResult, String> {
    reconcile_as(store, task_id, Actor::Build)
}

/// Explicit publication records the authenticated caller as snapshot author.
pub fn reconcile_as(store: &Store, task_id: &str, actor: Actor) -> Result<SyncResult, String> {
    reconcile_with_wait(store, task_id, Duration::from_secs(2), &actor, |_| {})
}

pub(crate) fn reconcile_background(
    store: &Store,
    task_id: &str,
    before_changes: impl FnOnce(&SyncResult),
) -> Result<SyncResult, String> {
    reconcile_with_wait(
        store,
        task_id,
        Duration::ZERO,
        &Actor::Build,
        before_changes,
    )
}

fn reconcile_with_wait(
    store: &Store,
    task_id: &str,
    wait: Duration,
    actor: &Actor,
    before_changes: impl FnOnce(&SyncResult),
) -> Result<SyncResult, String> {
    let task = store
        .load_tracker_task(task_id)
        .map_err(|e| e.to_string())?
        .ok_or("task missing")?;
    let mut review = store
        .load_review_sync_state(task_id)
        .map_err(|e| e.to_string())?
        .ok_or("review missing")?;
    let mut result = SyncResult {
        project_path: task.project_path,
        task_id: task_id.into(),
        workspace_id: review.workspace_id.clone(),
        persisted: false,
        retry: false,
    };
    if review.bindings.is_empty() {
        if store
            .load_review_sync_candidate(task_id)
            .map_err(|error| error.to_string())?
            .is_some()
        {
            return Err("pending review sync capture has no registered Git receiver".into());
        }
        return Ok(result);
    }
    // A panic after a durable change can leave the next reconciliation a
    // no-op. Give the worker enough identity to reread and publish that save.
    before_changes(&result);
    let (mut journal, current, recovered) = match prepare(store, &review, wait) {
        Ok(prepared) => prepared,
        Err(error) => return preparation_failure(store, &review, result, error),
    };
    review = current;
    result.persisted |= recovered;
    finish_reconciliation(store, review, &mut journal, result, actor)
}

/// An explicit push keeps the capture lease until its caller's snapshot is
/// committed, so the background worker cannot claim publication authorship.
pub(crate) fn reconcile_held_as(
    store: &Store,
    task_id: &str,
    journal: &mut recovery::CaptureJournal,
    actor: &Actor,
) -> Result<SyncResult, String> {
    let review = store
        .load_review_sync_state(task_id)
        .map_err(|error| error.to_string())?
        .ok_or("review missing")?;
    let task = store
        .load_tracker_task(task_id)
        .map_err(|error| error.to_string())?
        .ok_or("task missing")?;
    let result = SyncResult {
        project_path: task.project_path,
        task_id: task_id.into(),
        workspace_id: review.workspace_id.clone(),
        persisted: false,
        retry: false,
    };
    finish_reconciliation(store, review, journal, result, actor)
}

fn finish_reconciliation(
    store: &Store,
    mut review: Review,
    journal: &mut recovery::CaptureJournal,
    mut result: SyncResult,
    actor: &Actor,
) -> Result<SyncResult, String> {
    let _reconcile = profile::stage(Stage::Reconcile);
    let received = {
        let _observe = profile::stage(Stage::ReceiverObserve);
        observe_all(&review)
    };
    let capture_error = if active(&review) {
        update_snapshot(store, &mut review, journal, &received, &mut result, actor)?
    } else {
        None
    };
    persist_observations(
        store,
        &review,
        &received,
        capture_error.as_deref(),
        &mut result,
    )?;
    Ok(result)
}

fn active(review: &Review) -> bool {
    review
        .pull_request
        .as_ref()
        .is_some_and(|pr| pr.status.is_active())
}

fn observe_all(review: &Review) -> Vec<Result<ReceivedCommit, String>> {
    review
        .bindings
        .iter()
        .map(publication::observe_received)
        .collect()
}

fn prepare(
    store: &Store,
    review: &Review,
    wait: Duration,
) -> Result<(recovery::CaptureJournal, Review, bool), String> {
    let journal =
        recovery::CaptureJournal::acquire_with_wait(&review.task_id, &review.bindings, wait)?;
    let recovered = journal.recover(store, &review.bindings)?;
    let current = store
        .load_review_sync_state(&review.task_id)
        .map_err(|error| error.to_string())?
        .ok_or("review missing")?;
    Ok((journal, current, recovered))
}

fn preparation_failure(
    store: &Store,
    review: &Review,
    mut result: SyncResult,
    error: String,
) -> Result<SyncResult, String> {
    if error.starts_with("busy:") {
        return Err(error);
    }
    result.retry = true;
    let received = observe_all(review);
    persist_observations(store, review, &received, Some(&error), &mut result)?;
    Ok(result)
}

fn update_snapshot(
    store: &Store,
    review: &mut Review,
    journal: &mut recovery::CaptureJournal,
    received: &[Result<ReceivedCommit, String>],
    result: &mut SyncResult,
    actor: &Actor,
) -> Result<Option<String>, String> {
    let tips: Result<Vec<_>, _> = received.iter().cloned().collect();
    let Ok(tips) = tips else {
        result.retry = true;
        return Ok(None);
    };
    if same_received_heads(review, &tips)?
        && store
            .review_merge_holds_snapshot(&review.task_id)
            .map_err(|error| error.to_string())?
    {
        return Ok(None);
    }
    if !vector_changed(review, &tips)? {
        return Ok(None);
    }
    match publish_locked(store, review, &tips, journal, actor) {
        Ok((saved, cleanup_error)) => {
            *review = saved;
            result.persisted = true;
            result.retry |= cleanup_error.is_some();
            Ok(cleanup_error)
        }
        Err(error) => {
            result.retry = true;
            Ok(Some(error))
        }
    }
}

fn same_received_heads(review: &Review, received: &[ReceivedCommit]) -> Result<bool, String> {
    let snapshot = latest(review)?;
    Ok(review.bindings.iter().zip(received).all(|(binding, tip)| {
        snapshot
            .directories
            .iter()
            .find(|directory| directory.id == binding.directory_id)
            .is_some_and(|directory| directory.head.as_deref() == Some(&tip.head))
    }))
}

fn persist_observations(
    store: &Store,
    review: &Review,
    received: &[Result<ReceivedCommit, String>],
    capture_error: Option<&str>,
    result: &mut SyncResult,
) -> Result<(), String> {
    if let Err(error) = observations::persist(store, review, received, capture_error, result) {
        if !result.persisted {
            return Err(error);
        }
        eprintln!(
            "review sync: observation retry for {}: {error}",
            review.task_id
        );
        result.retry = true;
    }
    Ok(())
}

fn latest(review: &Review) -> Result<&ReviewSnapshot, String> {
    let id = review
        .pull_request
        .as_ref()
        .and_then(|pr| pr.latest_published_snapshot_id.as_ref())
        .ok_or("PR has no published snapshot")?;
    review
        .snapshots
        .iter()
        .find(|snapshot| &snapshot.id == id)
        .ok_or_else(|| "PR published snapshot is missing".into())
}

fn vector_changed(review: &Review, received: &[ReceivedCommit]) -> Result<bool, String> {
    let previous = latest(review)?;
    for (binding, tip) in review.bindings.iter().zip(received) {
        let directory = previous
            .directories
            .iter()
            .find(|dir| dir.id == binding.directory_id)
            .ok_or("PR membership is missing")?;
        if directory.head.as_deref() != Some(&tip.head)
            || directory.base.as_ref().map(|base| base.oid.as_str()) != Some(&tip.comparison_base)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
fn publish(store: &Store, review: &Review, received: &[ReceivedCommit]) -> Result<Review, String> {
    let mut journal = recovery::CaptureJournal::acquire(&review.task_id, &review.bindings)?;
    journal.recover(store, &review.bindings)?;
    publish_locked(store, review, received, &mut journal, &Actor::Build).map(|(saved, _)| saved)
}

fn publish_locked(
    store: &Store,
    review: &Review,
    received: &[ReceivedCommit],
    journal: &mut recovery::CaptureJournal,
    actor: &Actor,
) -> Result<(Review, Option<String>), String> {
    let snapshot_id = uuid::Uuid::new_v4().to_string();
    journal.begin(store, &snapshot_id)?;
    let captured = capture(review, &snapshot_id, received).map(|mut snapshot| {
        snapshot.author = actor.clone();
        snapshot
    });
    if captured.is_ok() {
        recovery::checkpoint(&review.task_id, "before-db");
    }
    let result = captured.and_then(|snapshot| {
        let mut bindings = review.bindings.clone();
        for (binding, tip) in bindings.iter_mut().zip(received) {
            binding.last_received_head = Some(tip.head.clone());
            binding.publication = ReviewPublicationState::Published;
            binding.recovery = None;
        }
        publication::with_received_snapshot_locked(&bindings, &review.task_id, &snapshot_id, || {
            let _save = profile::stage(Stage::PublishSave);
            store
                .save_review_received_snapshot(&review.task_id, review.version, snapshot, &bindings)
                .map_err(|error| error.to_string())
        })
    });
    if result.is_ok() {
        recovery::checkpoint(&review.task_id, "after-db");
    }
    let cleanup_error = journal.finish(store, &review.bindings).err();
    if let Some(error) = &cleanup_error {
        eprintln!("review sync: retain refused candidate {snapshot_id}: {error}");
    }
    result.map(|saved| (saved, cleanup_error))
}

pub(crate) fn capture(
    review: &Review,
    snapshot_id: &str,
    received: &[ReceivedCommit],
) -> Result<ReviewSnapshot, String> {
    let _capture = profile::stage(Stage::CapturePin);
    let previous = latest(review)?;
    let mut snapshot = ReviewSnapshot {
        id: snapshot_id.into(),
        number: 0,
        created_at: time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .map_err(|e| e.to_string())?,
        author: Actor::Build,
        directories: previous.directories.clone(),
        publication: None,
    };
    let mut head_changed = false;
    let mut publications = Vec::with_capacity(received.len());
    for (binding, tip) in review.bindings.iter().zip(received) {
        let directory = snapshot
            .directories
            .iter_mut()
            .find(|dir| dir.id == binding.directory_id)
            .ok_or("PR membership is missing")?;
        head_changed |= directory.head.as_deref() != Some(&tip.head);
        publications.push(ReviewPublishedDirectory {
            directory_id: binding.directory_id.clone(),
            target_head: tip.target_head.clone(),
            rewritten: rewritten(binding, directory.head.as_deref(), &tip.head)?,
        });
        publication::capture_received_directory(
            &review.task_id,
            snapshot_id,
            binding,
            tip,
            directory,
        )?;
    }
    snapshot.publication = Some(ReviewSnapshotPublication {
        reason: if head_changed {
            ReviewPublicationReason::Received
        } else {
            ReviewPublicationReason::BaseChanged
        },
        directories: publications,
    });
    Ok(snapshot)
}

fn rewritten(
    binding: &ReviewBranchBinding,
    previous: Option<&str>,
    head: &str,
) -> Result<bool, String> {
    let Some(previous) = previous.filter(|previous| *previous != head) else {
        return Ok(false);
    };
    let repository =
        git2::Repository::open_bare(&binding.receiving_repository).map_err(|e| e.to_string())?;
    let head = git2::Oid::from_str(head).map_err(|e| e.to_string())?;
    let previous = git2::Oid::from_str(previous).map_err(|e| e.to_string())?;
    repository
        .graph_descendant_of(head, previous)
        .map(|descendant| !descendant)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "tests.rs"]
pub(crate) mod tests;

#[cfg(test)]
#[path = "recovery_tests.rs"]
mod recovery_tests;

#[cfg(test)]
#[path = "since_review_tests.rs"]
mod since_review_tests;
