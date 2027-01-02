//! Wall time for synchronous stages of workspace and review actions. Stages
//! nest, and the workspace base workers can overlap. The histograms describe
//! cumulative stage work, not an additive breakdown of request latency.
use super::Histogram;
use std::cell::Cell;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

macro_rules! labels {
    ($name:ident { $($variant:ident => $label:literal),+ $(,)? }) => {
        #[derive(Clone, Copy)]
        pub(crate) enum $name { $($variant),+ }

        impl $name {
            const ALL: &[Self] = &[$(Self::$variant),+];

            fn label(self) -> &'static str {
                match self { $(Self::$variant => $label),+ }
            }
        }
    };
}

labels!(Action {
    WorkspaceCreate => "workspace.create",
    WorkspaceDelete => "workspace.delete",
    WorkspaceReclaim => "workspace.reclaim",
    ReviewOpen => "tasks.review.open",
    ReviewPush => "tasks.review.push",
    ReviewRefresh => "tasks.review.refresh",
    ReviewMerge => "tasks.review.merge",
});

labels!(Stage {
    Dispatch => "dispatch",
    Worker => "worker",
    PoolWait => "pool_wait",
    PermitWait => "permit_wait",
    Settlement => "settlement",
    SettlementLock => "settlement_lock",
    GitChild => "git_child",
    GitStart => "git_start",
    SourceLock => "source_lock",
    SourceRegistration => "source_registration",
    SourceTopology => "source_topology",
    BaseSync => "base_sync",
    BasePreparation => "base_preparation",
    Fetch => "fetch",
    BasePin => "base_pin",
    Checkout => "checkout",
    CheckoutCreationLock => "checkout_creation_lock",
    DirectoryCopy => "directory_copy",
    ManifestSave => "manifest_save",
    WorkspaceRecord => "workspace_record",
    NestedAppHold => "nested_app_hold",
    CreationJournal => "creation_journal",
    RemovalPreflight => "removal_preflight",
    ProcessRetirement => "process_retirement",
    ReclaimProbe => "reclaim_probe",
    RemoveFiles => "remove_files",
    OpeningLock => "opening_lock",
    OpeningReserve => "opening_reserve",
    OpeningDirectory => "opening_directory",
    OpeningSave => "opening_save",
    InitialPush => "initial_push",
    ReceiverSeed => "receiver_seed",
    CapturePin => "capture_pin",
    PublishSave => "publish_save",
    WriterWait => "writer_wait",
    WriterHold => "writer_hold",
    SqliteCommit => "sqlite_commit",
    ReviewerSettlement => "reviewer_settlement",
    GitFileLock => "git_file_lock",
    CaptureLock => "capture_lock",
    ReceiverObserve => "receiver_observe",
    WorkingRefCheck => "working_ref_check",
    ReceiverRefUpdate => "receiver_ref_update",
    Reconcile => "reconcile",
    MergeLock => "merge_lock",
    MergeIntent => "merge_intent",
    LocalIntegration => "local_integration",
    RemotePublication => "remote_publication",
});

static HISTOGRAMS: LazyLock<[[Histogram; Stage::ALL.len()]; Action::ALL.len()]> =
    LazyLock::new(|| std::array::from_fn(|_| std::array::from_fn(|_| Histogram::new())));

thread_local! {
    static ACTION: Cell<Option<Action>> = const { Cell::new(None) };
}

impl Action {
    pub(crate) fn of(method: &str) -> Option<Self> {
        Some(match method {
            "workspace.create" | "create_workspace" => Self::WorkspaceCreate,
            "workspace.delete" | "delete_workspace" => Self::WorkspaceDelete,
            "workspace.reclaim" | "reclaim_workspace" => Self::WorkspaceReclaim,
            "tasks.review.open" | "tracker_open_review" => Self::ReviewOpen,
            "tasks.review.push" | "tracker_push_review" => Self::ReviewPush,
            "tasks.review.refresh" | "tracker_refresh_review" => Self::ReviewRefresh,
            "tasks.review.merge" | "tracker_merge_review" => Self::ReviewMerge,
            _ => return None,
        })
    }

    pub(crate) fn record(self, stage: Stage, spent: Duration) {
        HISTOGRAMS[self as usize][stage as usize].record(spent);
    }
}

pub(crate) fn current() -> Option<Action> {
    ACTION.get()
}

/// Carry the context only through synchronous code. Move the action itself
/// across a worker handoff and enter it again on the destination thread.
pub(crate) fn in_action<T>(action: Option<Action>, run: impl FnOnce() -> T) -> T {
    struct Restore(Option<Action>);

    impl Drop for Restore {
        fn drop(&mut self) {
            ACTION.set(self.0);
        }
    }

    let _restore = Restore(ACTION.replace(action));
    run()
}

#[must_use]
pub(crate) struct Timer(Option<(Action, Stage, Instant)>);

pub(crate) fn stage(stage: Stage) -> Timer {
    Timer(current().map(|action| (action, stage, Instant::now())))
}

impl Drop for Timer {
    fn drop(&mut self) {
        if let Some((action, stage, start)) = self.0 {
            action.record(stage, start.elapsed());
        }
    }
}

pub(super) fn stats() -> serde_json::Value {
    let mut actions = serde_json::Map::new();
    for &action in Action::ALL {
        let mut stages = serde_json::Map::new();
        for &stage in Stage::ALL {
            let histogram = &HISTOGRAMS[action as usize][stage as usize];
            if histogram.served.load(std::sync::atomic::Ordering::Relaxed) > 0 {
                stages.insert(stage.label().into(), histogram.stats());
            }
        }
        if !stages.is_empty() {
            actions.insert(action.label().into(), stages.into());
        }
    }
    actions.into()
}
