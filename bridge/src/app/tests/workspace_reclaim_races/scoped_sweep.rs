//! The service sweep's prune and digest settle on the scopes they touch
//! (#131): a grant held elsewhere on the device no longer stalls them, and
//! a grant on the pruned workspace or the project agent still does.

use super::super::workspace_reclaim::{project_agent_notices, pruning};
use super::*;
use crate::app::device_lifecycle::NARROW_REGISTRY_RECONCILES;
use crate::app::runtime::deferred::WORKSPACE_LIST_NOTICES;
use crate::app::scopes::{OwnerChain, Reservation, ScopeLevel, ScopeSet};
use crate::app::tests::project_agent;
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

const SWEEP_TIMEOUT: Duration = Duration::from_secs(30);

/// What one sweep thread published.
#[derive(Debug, PartialEq)]
struct Published {
    /// Registry reconciles run under a grant narrower than exclusive Device.
    narrow_registry_reconciles: usize,
    /// Board notices carrying the workspace list.
    workspace_list_notices: usize,
}

struct Sweep {
    _tmp: tempfile::TempDir,
    state: Arc<AppMutex>,
    project: String,
    ws: String,
    output: PathBuf,
    /// The project agent the digest is told through.
    pin: String,
    /// A project agent in another project, with nothing quiet.
    elsewhere: String,
}

impl Sweep {
    fn new() -> Self {
        let (tmp, state, project, ws, _task, _checkout, output) = ready_to_prune();
        let (pin, elsewhere) = {
            let mut app = state.lock().unwrap();
            let (_, pin) = project_agent::project_agent(&mut app, &project);
            let repo = crate::git_fixture::init_repo_named(tmp.path(), "elsewhere");
            let other = project_agent::added_project(&mut app, &repo);
            let (_, elsewhere) = project_agent::project_agent(&mut app, &other);
            app.delivery_queue.clear_queued();
            (pin, elsewhere)
        };
        state.lock().unwrap().initialize_read_context();
        Self {
            _tmp: tmp,
            state,
            project,
            ws,
            output,
            pin,
            elsewhere,
        }
    }

    fn hold(&self, set: ScopeSet) -> Reservation {
        self.state.scopes().reserve("test.hold", set, None).unwrap()
    }

    fn hold_agent(&self, agent: &str) -> Reservation {
        let owner = self
            .state
            .lock()
            .unwrap()
            .resolve_scope_owner(None, Some(agent))
            .unwrap();
        self.hold(
            ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Agent)
                .build(),
        )
    }

    fn hold_workspace(&self) -> Reservation {
        let owner = OwnerChain {
            workspaces: vec![self.ws.clone()],
            ..OwnerChain::project(&self.project)
        };
        self.hold(
            ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Workspace)
                .build(),
        )
    }

    /// Runs the sweep and sends what it published.
    fn sweep_on_a_thread(&self) -> Receiver<Published> {
        let state = Arc::clone(&self.state);
        let (done, finished) = mpsc::channel();
        std::thread::spawn(move || {
            AppState::sweep_workspaces(&state, &pruning(), now_ms());
            let _ = done.send(Published {
                narrow_registry_reconciles: NARROW_REGISTRY_RECONCILES.with(|calls| calls.get()),
                workspace_list_notices: WORKSPACE_LIST_NOTICES.with(|notices| notices.get()),
            });
        });
        finished
    }

    fn digests(&self) -> usize {
        project_agent_notices(&self.state, &self.project).len()
    }
}

#[test]
fn an_unrelated_agent_grant_held_across_the_sweep_stalls_neither_prune_nor_digest() {
    let sweep = Sweep::new();
    let unrelated = sweep.hold_agent(&sweep.elsewhere);
    let finished = sweep.sweep_on_a_thread();

    let outcome = finished.recv_timeout(SWEEP_TIMEOUT);
    drop(unrelated);
    finished.recv_timeout(SWEEP_TIMEOUT).ok();
    assert!(outcome.is_ok(), "the sweep waited for an unrelated grant");
    assert!(!sweep.output.exists(), "build output was pruned");
    assert_eq!(sweep.digests(), 1, "the digest landed");
}

/// The narrow sections publish the workspace list to clients after the
/// settlement and after the digest, without reconciling the device registry,
/// which needs exclusive Device (#125).
#[test]
fn the_narrow_sweep_sections_publish_the_workspaces_without_reconciling_the_registry() {
    let sweep = Sweep::new();
    let unrelated = sweep.hold_agent(&sweep.elsewhere);
    let published = sweep.sweep_on_a_thread().recv_timeout(SWEEP_TIMEOUT);
    drop(unrelated);

    assert_eq!(sweep.digests(), 1, "the digest landed");
    assert_eq!(
        published,
        Ok(Published {
            narrow_registry_reconciles: 0,
            workspace_list_notices: 2,
        })
    );
}

#[test]
fn a_grant_on_the_pruned_workspace_still_holds_the_prune() {
    let sweep = Sweep::new();
    let held = sweep.hold_workspace();
    let finished = sweep.sweep_on_a_thread();

    sweep.state.scopes().wait_for_queue_len(1);
    assert!(sweep.output.exists(), "pruned under a foreign grant");
    drop(held);
    finished.recv_timeout(SWEEP_TIMEOUT).unwrap();
    assert!(!sweep.output.exists());
}

#[test]
fn a_grant_on_the_project_agent_holds_only_the_digest() {
    let sweep = Sweep::new();
    let held = sweep.hold_agent(&sweep.pin);
    let finished = sweep.sweep_on_a_thread();

    sweep.state.scopes().wait_for_queue_len(1);
    let pruned_first = !sweep.output.exists();
    assert!(finished.try_recv().is_err(), "digest under a foreign grant");
    drop(held);
    finished.recv_timeout(SWEEP_TIMEOUT).unwrap();
    assert!(
        pruned_first,
        "the prune waited for the project agent's grant"
    );
    assert_eq!(sweep.digests(), 1);
}

/// A settlement that would drop another workspace's record, or a digest that
/// would forget another project's day, reconciles device-wide state: each
/// still waits for every grant on the device, as #125's registry work does.
fn assert_reconcile_waits_for_the_device(sweep: &Sweep, reconciled: impl Fn(&AppState) -> bool) {
    let unrelated = sweep.hold_agent(&sweep.elsewhere);
    let finished = sweep.sweep_on_a_thread();

    sweep.state.scopes().wait_for_queue_len(1);
    assert!(
        finished.try_recv().is_err(),
        "reconciled under a narrow grant"
    );
    drop(unrelated);
    finished.recv_timeout(SWEEP_TIMEOUT).unwrap();
    assert!(reconciled(&sweep.state.lock().unwrap()));
}

#[test]
fn settlement_that_drops_a_removed_workspace_record_waits_for_the_device() {
    let sweep = Sweep::new();
    sweep
        .state
        .lock()
        .unwrap()
        .workspace_lifecycle
        .insert("removed-workspace".into(), Default::default());

    assert_reconcile_waits_for_the_device(&sweep, |app| {
        !app.workspace_lifecycle.contains_key("removed-workspace")
    });
}

#[test]
fn a_digest_that_forgets_a_removed_project_waits_for_the_device() {
    let sweep = Sweep::new();
    sweep
        .state
        .lock()
        .unwrap()
        .idle_digest_sent
        .insert("removed-project".into(), "2026-01-01".into());

    assert_reconcile_waits_for_the_device(&sweep, |app| {
        !app.idle_digest_sent.contains_key("removed-project")
    });
}
