//! Prepare independent Git directories while advancing one opening journal.

use super::*;
use crate::reviews::model::ReviewBranchBinding;
use crate::source_sync::{observed_git_common_dir, SyncLock};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub(super) fn prepare(
    store: &Store,
    request: &OpenReviewRequest,
    hooks: &dyn OpeningHooks,
    opening: &mut ReviewOpening,
) -> Result<Vec<String>, String> {
    let parallel = hooks
        .parallel_preparation_checks()
        .filter(|_| opening.bindings.len() > 1)
        .and_then(|checks| Some((checks, IndependentDirectories::plan(&opening.bindings)?)));
    let count = opening.bindings.len();
    let preparation = Preparation {
        store,
        request,
        task_id: opening.task.id.clone(),
        request_id: opening.request_id.clone(),
        opening: Mutex::new(opening),
        bases: (0..count).map(|_| OnceLock::new()).collect(),
    };
    if let Some((checks, plan)) = parallel {
        preparation.parallel(checks, &plan)?;
    } else {
        let hooks = DirectoryHooks::Serial(hooks);
        (0..count).try_for_each(|index| preparation.directory(index, &hooks, None))?;
    }
    Ok(preparation
        .bases
        .into_iter()
        .map(|base| base.into_inner().expect("prepared directory base"))
        .collect())
}

struct IndependentDirectories {
    identities: Vec<DirectoryIdentity>,
    groups: Vec<Vec<usize>>,
}

struct DirectoryIdentity {
    source: PathBuf,
    working: PathBuf,
    receiver: PathBuf,
}

impl DirectoryIdentity {
    fn read(binding: &ReviewBranchBinding) -> Option<Self> {
        Some(Self {
            source: observed_git_common_dir(&binding.source_repository)?,
            working: observed_git_common_dir(&binding.working_repository)?,
            // The receiver validator requires this to be its canonical common
            // directory even when the receiver has yet to be created.
            receiver: binding.receiving_repository.clone(),
        })
    }

    fn check(&self, binding: &ReviewBranchBinding, source_lock: &SyncLock) -> Result<(), String> {
        if source_lock.identity() != self.source
            || observed_git_common_dir(&binding.working_repository).as_ref() != Some(&self.working)
        {
            return Err("conflict: review Git folder changed during directory preparation".into());
        }
        Ok(())
    }
}

impl IndependentDirectories {
    fn plan(bindings: &[ReviewBranchBinding]) -> Option<Self> {
        let identities = bindings
            .iter()
            .map(DirectoryIdentity::read)
            .collect::<Option<Vec<_>>>()?;
        let mut groups = Vec::<(BTreeSet<&Path>, Vec<usize>)>::new();
        for (index, identity) in identities.iter().enumerate() {
            let mut keys = BTreeSet::from([
                identity.source.as_path(),
                identity.working.as_path(),
                identity.receiver.as_path(),
            ]);
            let mut indices = vec![index];
            let (shared, disjoint): (Vec<_>, Vec<_>) = groups
                .into_iter()
                .partition(|(known, _)| !keys.is_disjoint(known));
            for (shared_keys, shared_indices) in shared {
                keys.extend(shared_keys);
                indices.extend(shared_indices);
            }
            indices.sort_unstable();
            groups = disjoint;
            groups.push((keys, indices));
        }
        let mut groups: Vec<_> = groups.into_iter().map(|(_, indices)| indices).collect();
        if groups.len() < 2 {
            return None;
        }
        groups.sort_by_key(|indices| indices[0]);
        Some(Self { identities, groups })
    }
}

enum DirectoryHooks<'a> {
    Serial(&'a dyn OpeningHooks),
    Parallel(&'a dyn OpeningPreparationChecks),
}

impl DirectoryHooks<'_> {
    fn check(&self, workspace: &Workspace) -> Result<Option<i64>, String> {
        match self {
            Self::Serial(hooks) => hooks.check_workspace(workspace).map(|()| None),
            Self::Parallel(checks) => checks.check(workspace).map(Some),
        }
    }

    fn source_current(&self, generation: Option<i64>) -> Result<bool, String> {
        match self {
            Self::Serial(hooks) => hooks.source_placement_current(),
            Self::Parallel(checks) => checks.source_current(generation.expect("worker generation")),
        }
    }

    fn checkpoint(&self, step: OpeningStep) -> Result<(), String> {
        match self {
            Self::Serial(hooks) => hooks.checkpoint(step),
            Self::Parallel(_) => Ok(()),
        }
    }
}

struct Preparation<'a> {
    store: &'a Store,
    request: &'a OpenReviewRequest,
    task_id: String,
    request_id: String,
    opening: Mutex<&'a mut ReviewOpening>,
    bases: Vec<OnceLock<String>>,
}

impl Preparation<'_> {
    fn parallel(
        &self,
        checks: &dyn OpeningPreparationChecks,
        plan: &IndependentDirectories,
    ) -> Result<(), String> {
        let action = profile::current();
        let prepare = |group: &[usize]| {
            profile::in_action(action, || {
                let hooks = DirectoryHooks::Parallel(checks);
                group.iter().try_for_each(|&index| {
                    self.directory(index, &hooks, Some(&plan.identities[index]))
                })
            })
        };
        // Run at most two groups at once. The groups include transitive
        // overlaps, and each keeps the original binding order.
        for batch in plan.groups.chunks(2) {
            if let [first, second] = batch {
                std::thread::scope(|scope| {
                    let other = scope.spawn(|| prepare(second));
                    let result = prepare(first);
                    // Even on failure, let the sibling record completed work
                    // before the caller marks the opening failed.
                    result.and(other.join().unwrap())
                })?;
            } else {
                prepare(&batch[0])?;
            }
        }
        Ok(())
    }

    fn advance(
        &self,
        index: usize,
        binding: &ReviewBranchBinding,
        hooks: &DirectoryHooks<'_>,
        step: OpeningStep,
    ) -> Result<(), String> {
        let mut opening = self.opening.lock().unwrap();
        opening.bindings[index] = binding.clone();
        hooks.checkpoint(step)?;
        save(self.store, &mut opening)
    }

    fn directory(
        &self,
        index: usize,
        hooks: &DirectoryHooks<'_>,
        identity: Option<&DirectoryIdentity>,
    ) -> Result<(), String> {
        let _directory = profile::stage(Stage::OpeningDirectory);
        let mut binding = self.opening.lock().unwrap().bindings[index].clone();
        let deadline = Instant::now() + Duration::from_secs(30);
        let lock = self.source_lock(hooks, &binding, identity, deadline)?;
        let receiver =
            receivers::plan_receiver(&binding.source_repository, &self.request.receiver_root)?;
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
        let base = publication::prepare_initial_base(&binding)?;
        git::prepare_branch(&self.task_id, &self.request_id, &mut binding)?;
        self.advance(index, &binding, hooks, OpeningStep::BranchCreated)?;
        drop(lock);

        let lock = self.source_lock(hooks, &binding, identity, deadline)?;
        git::validate_current(&binding, ReviewPreparationState::BranchCreated)?;
        publication::configure_remote(&binding)?;
        binding.preparation = ReviewPreparationState::RemoteConfigured;
        self.advance(index, &binding, hooks, OpeningStep::RemoteConfigured)?;
        drop(lock);

        let _lock =
            match checked_source_lock(self.request, hooks, &binding.source_repository, deadline) {
                Ok(lock) => {
                    if let Some(identity) = identity {
                        identity.check(&binding, &lock)?;
                    }
                    lock
                }
                Err(refusal) => {
                    return self.cleanup_remote(index, &mut binding, identity, deadline, refusal);
                }
            };
        git::validate_current(&binding, ReviewPreparationState::RemoteConfigured)?;
        let received = {
            let _push = profile::stage(Stage::InitialPush);
            let expected = publication::InitialHeads::open(&binding, &base)?;
            publication::publish_initial_checked(&binding, || expected.verify())
                .map_err(|error| error.to_string())?
        };
        binding.last_received_head = Some(received);
        binding.preparation = ReviewPreparationState::Ready;
        binding.publication = ReviewPublicationState::Published;
        binding.recovery = None;
        self.advance(index, &binding, hooks, OpeningStep::RefReceived)?;
        self.bases[index]
            .set(base)
            .expect("one preparation per directory");
        Ok(())
    }

    fn source_lock(
        &self,
        hooks: &DirectoryHooks<'_>,
        binding: &ReviewBranchBinding,
        identity: Option<&DirectoryIdentity>,
        deadline: Instant,
    ) -> Result<SyncLock, String> {
        let lock = checked_source_lock(self.request, hooks, &binding.source_repository, deadline)?;
        if let Some(identity) = identity {
            identity.check(binding, &lock)?;
        }
        Ok(lock)
    }

    fn cleanup_remote(
        &self,
        index: usize,
        binding: &mut ReviewBranchBinding,
        identity: Option<&DirectoryIdentity>,
        deadline: Instant,
        refusal: String,
    ) -> Result<(), String> {
        if let Some(identity) = identity {
            let unchanged = observed_git_common_dir(&binding.source_repository).as_ref()
                == Some(&identity.source)
                && observed_git_common_dir(&binding.working_repository).as_ref()
                    == Some(&identity.working);
            if !unchanged {
                return Err(format!(
                    "{refusal}. Local review remote cleanup remains pending"
                ));
            }
        }
        if let Err(error) =
            recovery::undo_unreceived_remote(&self.task_id, &self.request_id, binding, deadline)
        {
            eprintln!(
                "preserve review opening {} remote: {error}",
                self.request_id
            );
            return Err(format!(
                "{refusal}. Local review remote cleanup remains pending"
            ));
        }
        // The caller records the original refusal with the unwound binding.
        self.opening.lock().unwrap().bindings[index] = binding.clone();
        Err(refusal)
    }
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
    hooks: &DirectoryHooks<'_>,
    source: &Path,
    deadline: std::time::Instant,
) -> Result<crate::source_sync::SyncLock, String> {
    loop {
        let generation = hooks.check(&request.workspace)?;
        #[cfg(test)]
        probe_source_lock();
        let (lock, _) = crate::source_sync::SyncLock::acquire(
            source,
            deadline.saturating_duration_since(std::time::Instant::now()),
        )
        .ok_or("busy: source repository is being synchronized")?;
        if hooks.source_current(generation)? {
            return Ok(lock);
        }
        drop(lock);
        if std::time::Instant::now() >= deadline {
            return Err("busy: review source placement kept changing".into());
        }
    }
}
