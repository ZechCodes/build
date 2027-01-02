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
    for index in 0..opening.bindings.len() {
        prepare_directory(store, request, hooks, opening, index)?;
    }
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
    publication::with_initial_receivers_locked(
        &opening.bindings,
        &opening.task.id,
        &snapshot.id,
        || {
            let save = profile::stage(Stage::PublishSave);
            let review = store
                .publish_review_opening(
                    &opening.project_path,
                    &opening.request_id,
                    opening.version,
                    snapshot.clone(),
                    &events,
                )
                .map_err(errors::opening_store)?;
            drop(save);
            hooks.review_published(&opening.project_path, &review);
            Ok(review)
        },
    )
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

fn prepare_directory(
    store: &Store,
    request: &OpenReviewRequest,
    hooks: &dyn OpeningHooks,
    opening: &mut ReviewOpening,
    index: usize,
) -> Result<(), String> {
    let _directory = profile::stage(Stage::OpeningDirectory);
    let source = opening.bindings[index].source_repository.clone();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let source_lock = checked_source_lock(request, hooks, &source, deadline)?;
    let binding = &opening.bindings[index];
    let receiver = receivers::plan_receiver(&binding.source_repository, &request.receiver_root)?;
    if receiver.path != binding.receiving_repository
        || receiver.repository_id != binding.repository_id
    {
        return Err(
            "review receiver identity changed; restore its original placement before retrying"
                .into(),
        );
    }
    receivers::ensure_receiver(&receiver)?;
    hooks.checkpoint(OpeningStep::ReceiverCreated)?;
    publication::validate_bases(std::slice::from_ref(binding))?;
    git::prepare_branch(
        &opening.task.id,
        &opening.request_id,
        &mut opening.bindings[index],
    )?;
    hooks.checkpoint(OpeningStep::BranchCreated)?;
    save(store, opening)?;
    drop(source_lock);

    let source_lock = checked_source_lock(request, hooks, &source, deadline)?;
    git::validate_current(
        &opening.bindings[index],
        ReviewPreparationState::BranchCreated,
    )?;
    publication::configure_remote(&opening.bindings[index])?;
    opening.bindings[index].preparation = ReviewPreparationState::RemoteConfigured;
    hooks.checkpoint(OpeningStep::RemoteConfigured)?;
    save(store, opening)?;
    drop(source_lock);

    let _source_lock = match checked_source_lock(request, hooks, &source, deadline) {
        Ok(lock) => lock,
        Err(refusal) => {
            let task_id = &opening.task.id;
            let request_id = &opening.request_id;
            let binding = &mut opening.bindings[index];
            if let Err(error) =
                recovery::undo_unreceived_remote(task_id, request_id, binding, deadline)
            {
                eprintln!("preserve review opening {request_id} remote: {error}");
                return Err(format!(
                    "{refusal}. Local review remote cleanup remains pending"
                ));
            }
            return Err(refusal);
        }
    };
    git::validate_current(
        &opening.bindings[index],
        ReviewPreparationState::RemoteConfigured,
    )?;
    let received = {
        let _push = profile::stage(Stage::InitialPush);
        publication::publish_initial(&opening.bindings[index]).map_err(|error| error.to_string())?
    };
    opening.bindings[index].last_received_head = Some(received);
    opening.bindings[index].preparation = ReviewPreparationState::Ready;
    opening.bindings[index].publication = ReviewPublicationState::Published;
    opening.bindings[index].recovery = None;
    hooks.checkpoint(OpeningStep::RefReceived)?;
    save(store, opening)
}

#[cfg(test)]
struct SourceLockProbe {
    skip: usize,
    callback: Box<dyn FnOnce()>,
}

#[cfg(test)]
thread_local! {
    static BEFORE_SOURCE_LOCK: std::cell::RefCell<Option<SourceLockProbe>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn before_source_lock_for_test(skip: usize, callback: impl FnOnce() + 'static) {
    BEFORE_SOURCE_LOCK.with(|slot| {
        slot.replace(Some(SourceLockProbe {
            skip,
            callback: Box::new(callback),
        }))
    });
}

#[cfg(test)]
fn probe_source_lock() {
    let ready = BEFORE_SOURCE_LOCK.with_borrow_mut(|slot| {
        let probe = slot.as_mut()?;
        if probe.skip == 0 {
            return slot.take();
        }
        probe.skip -= 1;
        None
    });
    if let Some(probe) = ready {
        (probe.callback)();
    }
}

fn checked_source_lock(
    request: &OpenReviewRequest,
    hooks: &dyn OpeningHooks,
    source: &std::path::Path,
    deadline: std::time::Instant,
) -> Result<crate::source_sync::SyncLock, String> {
    loop {
        hooks.check_workspace(&request.workspace)?;
        #[cfg(test)]
        probe_source_lock();
        let (lock, _) = crate::source_sync::SyncLock::acquire(
            source,
            deadline.saturating_duration_since(std::time::Instant::now()),
        )
        .ok_or("busy: source repository is being synchronized")?;
        if hooks.source_placement_current()? {
            return Ok(lock);
        }
        drop(lock);
        if std::time::Instant::now() >= deadline {
            return Err("busy: review source placement kept changing".into());
        }
    }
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
