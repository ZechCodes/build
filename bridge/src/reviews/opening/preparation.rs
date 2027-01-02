mod directories;
#[cfg(test)]
pub(crate) use directories::before_source_lock_for_test;

use super::*;
use crate::timing::workspace_review::{self as profile, Stage};

pub(super) fn validate_request(request: &OpenReviewRequest) -> Result<(), String> {
    if !request.workspace.managed {
        return Err("Open review requires a managed workspace. Create a managed workspace from this checkout first.".into());
    }
    if request.workspace.id != request.request.workspace_id
        || request.workspace.status != crate::workspace::WorkspaceStatus::Ready
    {
        return Err("review opening needs the selected ready workspace".into());
    }
    let expected: std::collections::BTreeSet<_> = request
        .workspace
        .directories
        .iter()
        .map(|directory| (&directory.id, &directory.source_id))
        .collect();
    let found: std::collections::BTreeSet<_> = request
        .request
        .directories
        .iter()
        .map(|member| (&member.directory_id, &member.source_id))
        .collect();
    if expected != found || found.len() != request.request.directories.len() {
        return Err("review membership must explicitly include, exclude or mark live every workspace directory".into());
    }
    for member in &request.request.directories {
        let directory = request
            .workspace
            .directories
            .iter()
            .find(|directory| directory.id == member.directory_id)
            .expect("membership checked");
        if (member.kind == crate::reviews::model::ReviewMembershipKind::Live && directory.is_git)
            || (member.kind == crate::reviews::model::ReviewMembershipKind::Git
                && !directory.is_git)
        {
            return Err(format!("invalid review membership for {}", directory.id));
        }
        if member.kind == crate::reviews::model::ReviewMembershipKind::Excluded
            && member
                .reason
                .as_deref()
                .is_none_or(|reason| reason.trim().is_empty())
        {
            return Err(format!(
                "excluded directory {} needs a visible reason",
                directory.id
            ));
        }
    }
    Ok(())
}

pub(super) fn prepare(
    store: &Store,
    request: &OpenReviewRequest,
    hooks: &dyn OpeningHooks,
    opening: &mut ReviewOpening,
) -> Result<Review, String> {
    hooks.checkpoint(OpeningStep::Reserved)?;
    opening.state = ReviewOpeningState::Preparing;
    opening.error = None;
    if opening.bindings.is_empty() {
        opening.bindings = preview_branches(store, request, opening.task.number, &opening.task.id)?;
    }
    validate_opening_workspace(request, opening)?;
    save(store, opening)?;
    hooks.checkpoint(OpeningStep::Planned)?;
    let bases = directories::prepare(store, request, hooks, opening)?;
    let bindings = opening.bindings.iter().zip(&bases);
    let expected = bindings
        .clone()
        .map(|(binding, base)| {
            let expected = publication::InitialHeads::open(binding, base)?;
            expected.verify()?;
            Ok(expected)
        })
        .collect::<Result<Vec<_>, String>>()?;
    let snapshot = {
        let _capture = profile::stage(Stage::CapturePin);
        capture_initial(request, opening)?
    };
    hooks.checkpoint(OpeningStep::SnapshotPinned)?;
    hooks.check_workspace(&request.workspace)?;
    let workspace =
        crate::workspace::publish_review_branches(&request.workspace, &opening.bindings)?;
    hooks.workspace_changed(&workspace)?;
    hooks.checkpoint(OpeningStep::WorkspaceRecorded)?;
    initialize_dispatch(request, opening)?;
    let event = TaskEvent::new(
        &opening.task.id,
        opening.request.creator.clone(),
        TaskEventKind::Created,
        serde_json::json!({"title": opening.task.title, "review": {"mode": "pull_request", "snapshot_id": snapshot.id, "cause": "opened"}}),
        &opening.created_at,
    );
    let events: Vec<TaskEvent> = std::iter::once(event)
        .chain(placed_under_the_work_task(opening))
        .chain(followed(opening, hooks.watch_on_create()))
        .chain(given_to_the_user(opening))
        .collect();
    let discard_pins = std::cell::Cell::new(false);
    let stale = |error| {
        discard_pins.set(true);
        error
    };
    let result = publication::with_initial_receivers_locked(
        &opening.bindings,
        &opening.task.id,
        &snapshot.id,
        || {
            for (binding, base) in bindings {
                publication::validate_initial_pin_base(
                    binding,
                    &opening.task.id,
                    &snapshot.id,
                    base,
                )
                .map_err(stale)?;
            }
            let late_checks = expected
                .iter()
                .filter_map(|heads| heads.metadata_check().transpose())
                .collect::<Result<Vec<_>, _>>()
                .map_err(stale)?;
            #[cfg(test)]
            hooks.checkpoint(OpeningStep::BeforeMetadataWrite)?;
            let save = profile::stage(Stage::PublishSave);
            let review = store
                .publish_review_opening_checked(
                    &opening.project_path,
                    &opening.request_id,
                    opening.version,
                    snapshot.clone(),
                    &events,
                    || {
                        for check in late_checks {
                            check.verify().map_err(stale)?;
                        }
                        #[cfg(test)]
                        hooks.checkpoint(OpeningStep::MetadataRefsChecked)?;
                        Ok(())
                    },
                )
                .map_err(errors::opening_store)?;
            drop(save);
            hooks.review_published(&opening.project_path, &review);
            Ok(review)
        },
    );
    if discard_pins.get() {
        // Ref validation refused this publication. Release the unpublished
        // pin plan after the receiver locks and writer have been released.
        // The journal still owns the successfully received branch refs.
        if let Err(cleanup) =
            publication::cleanup_opening_pins(&opening.task.id, &snapshot.id, &opening.bindings)
        {
            eprintln!("preserve opening snapshot pins {}: {cleanup}", snapshot.id);
            return result
                .map_err(|error| format!("{error}. Review snapshot pin cleanup remains pending"));
        }
    }
    result
}

/// The review starts followed when its creator's filings are, or when it is the
/// user's to do (#533).
fn followed(opening: &ReviewOpening, watch_on_create: bool) -> Option<TaskEvent> {
    let now = crate::store::now_rfc3339();
    if !watch_on_create {
        return opening.task.clone().follow_work_for_the_user(&now);
    }
    Some(TaskEvent::new(
        &opening.task.id,
        opening.request.creator.clone(),
        TaskEventKind::Watched,
        serde_json::json!({}),
        &now,
    ))
}

/// An agent opening a review for the user assigns it to them, which is what
/// shows it as unread. Any other reviewer hears through the dispatch.
fn given_to_the_user(opening: &ReviewOpening) -> Option<TaskEvent> {
    let request = &opening.request;
    let reviewer = request.reviewer.as_ref()?;
    (*reviewer == Assignee::User && request.creator != Actor::User).then(|| {
        let now = crate::store::now_rfc3339();
        TaskEvent::assigned(&opening.task.id, &request.creator, reviewer, &now)
    })
}

/// A review opened `for_task_id` sits under that task from its first entry:
/// the same `placed` event a sub-task filed there starts with (#1217).
fn placed_under_the_work_task(opening: &ReviewOpening) -> Option<TaskEvent> {
    let parent = opening.request.for_task_id.as_deref()?;
    let mut payload = serde_json::Map::new();
    crate::tracker::record_parent_move(&mut payload, Some(parent), None);
    Some(TaskEvent::new(
        &opening.task.id,
        opening.request.creator.clone(),
        TaskEventKind::Placed,
        serde_json::Value::Object(payload),
        &opening.created_at,
    ))
}

/// Read-only preview uses the same repository, receiver and durable reservation
/// collision checks as creation. A task number hint reserves no task identity.
pub fn preview_branches(
    store: &Store,
    request: &OpenReviewRequest,
    task_number: u64,
    task_id: &str,
) -> Result<Vec<crate::reviews::model::ReviewBranchBinding>, String> {
    validate_request(request)?;
    let mut bindings = git::plan_bindings(
        &request.workspace,
        &request.request.directories,
        &request.request.base_branches,
        task_number,
        task_id,
        &request.request.title,
    )?;
    let mut reserved_remotes =
        std::collections::BTreeMap::<PathBuf, std::collections::BTreeSet<String>>::new();
    for binding in &mut bindings {
        let receiver =
            receivers::plan_receiver(&binding.source_repository, &request.receiver_root)?;
        binding.repository_id = receiver.repository_id;
        binding.receiving_repository = receiver.path;
        let repository_id = binding.repository_id.clone();
        git::resolve_receiver_collision_with(binding, task_id, |candidate| {
            store
                .review_branch_owner(&repository_id, candidate)
                .map(|owner| owner.is_some_and(|owner| owner != task_id))
                .map_err(|error| error.to_string())
        })?;
        let common_dir = git2::Repository::open(&binding.working_repository)
            .map_err(|error| error.to_string())?
            .commondir()
            .canonicalize()
            .map_err(|error| error.to_string())?;
        let reserved = reserved_remotes.entry(common_dir).or_default();
        binding.remote_name = publication::choose_remote_name_avoiding(binding, reserved)?;
        reserved.insert(binding.remote_name.clone());
    }
    Ok(bindings)
}

fn capture_initial(
    request: &OpenReviewRequest,
    opening: &ReviewOpening,
) -> Result<ReviewSnapshot, String> {
    publication::capture_snapshot(
        &opening.task.id,
        &format!("opening-{}", opening.task.id),
        &request.workspace,
        &opening.bindings,
        &opening.request.directories,
        &opening.request.creator,
    )
}
