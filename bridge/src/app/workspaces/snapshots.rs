//! Bounded workspace detail projections. History is attached by the immutable
//! read service after it selects the requested conversation and cursor.
use crate::app::read_view::{ReadView, SharedJson, SnapshotDelta};
use crate::app::{AppState, DigestCaptures, DigestScope, RenderedDigests};
use crate::thread::ThreadDetail;
use crate::workspace::Workspace;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

mod fields;
use super::snapshot_base::WorkspaceFields;
use fields::Cursor;

#[cfg(test)]
use crate::app::snapshot_projection::work_counts::detail_scans;

type Render = Box<dyn FnOnce() -> Value + Send>;
type RenderRun = Box<dyn FnOnce(&RenderedDigests) -> Value + Send>;
type Variants = Vec<(String, Render)>;

pub(in crate::app) struct WorkspaceDetails {
    affected: BTreeSet<String>,
    selected: Option<Vec<DeferredDetail>>,
}

struct DeferredDetail {
    workspace: Workspace,
    fields: WorkspaceFields,
    run: Option<RenderRun>,
    variants: Variants,
}

impl WorkspaceDetails {
    pub(in crate::app) fn assemble(
        self,
        delta: SnapshotDelta,
        previous: &ReadView,
        digests: &RenderedDigests,
    ) -> SnapshotDelta {
        let Some(selected) = self.selected else {
            return delta;
        };
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.workspace_details");
        let details = selected.into_iter().map(|detail| {
            let DeferredDetail {
                workspace,
                fields,
                run,
                variants,
            } = detail;
            #[cfg(test)]
            detail_scans::base_render();
            let base = render_detail(&workspace, fields, |_| {
                run.map_or(Value::Null, |render| render(digests))
            });
            (workspace.id, base, variants)
        });
        assemble_details(delta, previous, self.affected, details)
    }
}

impl AppState {
    pub(in crate::app) fn prepare_workspace_snapshot_details(
        &self,
        delta: SnapshotDelta,
        previous: &ReadView,
        owner: Option<&str>,
    ) -> SnapshotDelta {
        let owners = owner.map(|owner| BTreeSet::from([owner.to_owned()]));
        self.prepare_workspace_snapshot_details_scoped(delta, previous, owners.as_ref())
    }

    pub(in crate::app) fn prepare_workspace_snapshot_details_for_owners(
        &self,
        delta: SnapshotDelta,
        previous: &ReadView,
        owners: &BTreeSet<String>,
    ) -> SnapshotDelta {
        self.prepare_workspace_snapshot_details_scoped(delta, previous, Some(owners))
    }

    fn prepare_workspace_snapshot_details_scoped(
        &self,
        delta: SnapshotDelta,
        previous: &ReadView,
        owners: Option<&BTreeSet<String>>,
    ) -> SnapshotDelta {
        if owners.is_some_and(BTreeSet::is_empty) {
            return delta;
        }
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.workspace_details");
        let (affected, selected) = self.select_workspace_snapshot_details(previous, owners);
        let details = selected.into_iter().map(|workspace| {
            #[cfg(test)]
            detail_scans::base_render();
            let fields = self.capture_workspace_fields(workspace);
            let variants = self
                .workspace_variant_threads(fields.owner.as_deref())
                .into_iter()
                .map(|(agent, thread)| (agent, move || self.snapshot_thread_digest(thread)));
            let base = render_detail(workspace, fields, |owner| {
                owner
                    .and_then(|id| self.runs.get(id).map(|active| (id, active)))
                    .map_or(Value::Null, |(id, active)| {
                        self.run_view(id, active, ThreadDetail::Digest, DigestScope::Detail)
                    })
            });
            (workspace.id.as_str(), base, variants)
        });
        assemble_details(delta, previous, affected, details)
    }

    pub(in crate::app) fn capture_workspace_snapshot_details(
        &self,
        previous: &ReadView,
        owners: Option<&BTreeSet<String>>,
        captures: &mut DigestCaptures,
    ) -> WorkspaceDetails {
        if owners.is_some_and(BTreeSet::is_empty) {
            return WorkspaceDetails {
                affected: BTreeSet::new(),
                selected: None,
            };
        }
        let (affected, selected) = self.select_workspace_snapshot_details(previous, owners);
        let selected = selected
            .into_iter()
            .map(|workspace| {
                let fields = self.capture_workspace_fields(workspace);
                let owner = fields.owner.as_deref();
                let run = owner
                    .and_then(|id| self.runs.get(id).map(|active| (id, active)))
                    .map(|(id, active)| {
                        Box::new(self.capture_run_view(id, active, DigestScope::Detail, captures))
                            as RenderRun
                    });
                let variants = self
                    .workspace_variant_threads(owner)
                    .into_iter()
                    .map(|(agent, thread)| {
                        (
                            agent.to_owned(),
                            Box::new(self.capture_thread_digest(thread)) as Render,
                        )
                    })
                    .collect();
                DeferredDetail {
                    workspace: workspace.clone(),
                    fields,
                    run,
                    variants,
                }
            })
            .collect();
        WorkspaceDetails {
            affected,
            selected: Some(selected),
        }
    }

    fn select_workspace_snapshot_details(
        &self,
        previous: &ReadView,
        owners: Option<&BTreeSet<String>>,
    ) -> (BTreeSet<String>, Vec<&Workspace>) {
        #[cfg(test)]
        crate::app::snapshot_projection::work_counts::workspace_details(owners.is_none());
        #[cfg(test)]
        let _scan_phase = crate::timing::phase_samples::phase("publication.workspace_details.scan");
        let changed = self.snapshot_changed_agent_ids(previous, owners);
        let mut affected = BTreeSet::new();
        for key in previous
            .keys()
            .filter(|key| key.method == "workspace.get" && !key.owner.contains('/'))
        {
            #[cfg(test)]
            detail_scans::previous_base();
            if previous
                .get_shared(key.method, &key.owner)
                .is_some_and(|row| depends_on_owners(Cursor::shared(row), owners, &changed))
            {
                affected.insert(key.owner.clone());
            }
        }
        #[cfg(test)]
        detail_scans::registry_scan();
        let mut selected = Vec::new();
        for workspace in self.workspaces.list(None) {
            #[cfg(test)]
            detail_scans::registry_row();
            if !affected.contains(&workspace.id)
                && !self.workspace_snapshot_depends(workspace, owners, &changed)
            {
                continue;
            }
            affected.insert(workspace.id.clone());
            selected.push(workspace);
        }
        (affected, selected)
    }

    fn workspace_variant_threads(
        &self,
        owner: Option<&str>,
    ) -> Vec<(&str, &crate::thread::Thread)> {
        let Some(owner) = owner else {
            return Vec::new();
        };
        let Ok(roster) = self.entity_agents(owner) else {
            return Vec::new();
        };
        roster
            .iter()
            .filter_map(|agent| {
                let thread = self.agent_conversation(owner, Some(&agent.id)).ok()?;
                Some((agent.id.as_str(), thread))
            })
            .collect()
    }

    fn snapshot_changed_agent_ids(
        &self,
        previous: &ReadView,
        owners: Option<&BTreeSet<String>>,
    ) -> BTreeSet<String> {
        let Some(owners) = owners else {
            return BTreeSet::new();
        };
        let mut changed = BTreeSet::new();
        for owner in owners {
            if let Ok(roster) = self.entity_agents(owner) {
                changed.extend(roster.iter().map(|agent| agent.id.clone()));
            }
            changed.extend(
                previous
                    .get_shared("agent.list", owner)
                    .and_then(|row| Cursor::shared(row).field("agents"))
                    .into_iter()
                    .flat_map(Cursor::array)
                    .filter_map(|agent| agent.field("id").and_then(Cursor::as_str))
                    .map(str::to_owned),
            );
        }
        changed
    }

    fn workspace_snapshot_depends(
        &self,
        workspace: &Workspace,
        owners: Option<&BTreeSet<String>>,
        changed: &BTreeSet<String>,
    ) -> bool {
        let Some(owners) = owners else {
            return true;
        };
        let Some(workspace_owner) = self.workspace_snapshot_conversation_owner(workspace) else {
            return false;
        };
        owners.contains(&workspace_owner)
            || self
                .entity_agents(&workspace_owner)
                .ok()
                .is_some_and(|roster| {
                    roster
                        .iter()
                        .any(|agent| changed.contains(agent.conversation_id()))
                })
    }
}

fn assemble_details<Id, Agent, Thread, Variants>(
    mut delta: SnapshotDelta,
    previous: &ReadView,
    affected: BTreeSet<String>,
    details: impl IntoIterator<Item = (Id, SharedJson, Variants)>,
) -> SnapshotDelta
where
    Id: AsRef<str>,
    Agent: AsRef<str>,
    Thread: FnOnce() -> Value,
    Variants: IntoIterator<Item = (Agent, Thread)>,
{
    let mut retained = BTreeSet::new();
    #[cfg(test)]
    let render_phase = crate::timing::phase_samples::phase("publication.workspace_details.render");
    for (workspace, base, variants) in details {
        let workspace = workspace.as_ref();
        retained.insert(workspace.to_owned());
        delta = put_detail(delta, previous, workspace.to_owned(), base.clone());
        for (agent, render_thread) in variants {
            #[cfg(test)]
            detail_scans::variant_render();
            let key = format!("{workspace}/{}", agent.as_ref());
            let thread = {
                #[cfg(test)]
                let _phase = crate::timing::phase_samples::phase(
                    "publication.workspace_details.variant_thread",
                );
                SharedJson::value(render_thread())
            };
            let mut fields = base.fields().expect("workspace detail object").clone();
            let mut run = fields["run"].fields().cloned().unwrap_or_default();
            run.insert("thread".into(), thread.clone());
            fields.insert("run".into(), SharedJson::object(run));
            fields.insert("thread".into(), thread);
            retained.insert(key.clone());
            delta = put_detail(delta, previous, key, SharedJson::object(fields));
        }
    }
    #[cfg(test)]
    drop(render_phase);
    #[cfg(test)]
    let _tombstone_phase =
        crate::timing::phase_samples::phase("publication.workspace_details.tombstones");
    for key in previous.keys().filter(|key| key.method == "workspace.get") {
        #[cfg(test)]
        detail_scans::tombstone_key();
        let workspace = key.owner.split('/').next().unwrap_or_default();
        if affected.contains(workspace) && !retained.contains(&key.owner) {
            delta = delta.remove("workspace.get", key.owner.clone());
        }
    }
    delta
}

fn put_detail(
    delta: SnapshotDelta,
    previous: &ReadView,
    key: String,
    value: SharedJson,
) -> SnapshotDelta {
    if previous.get_shared("workspace.get", &key) == Some(&value) {
        return delta;
    }
    delta.put_shared("workspace.get", key, value)
}

fn render_detail(
    workspace: &Workspace,
    fields: WorkspaceFields,
    render_run: impl FnOnce(Option<&str>) -> Value,
) -> SharedJson {
    let (value, owner) = fields.render(workspace);
    let run = render_run(owner.as_deref());
    #[cfg(test)]
    if let Some(gate) = DETAIL_GATE.take() {
        gate.arrive();
    }
    let (run, agents, thread) = match run {
        Value::Object(mut run) => {
            let agents = SharedJson::value(run.remove("agents").unwrap_or_else(|| json!([])));
            let thread = SharedJson::value(run.remove("thread").unwrap_or(Value::Null));
            let mut fields = run
                .into_iter()
                .map(|(key, value)| (key, SharedJson::value(value)))
                .collect::<BTreeMap<_, _>>();
            fields.insert("agents".into(), agents.clone());
            fields.insert("thread".into(), thread.clone());
            (SharedJson::object(fields), agents, thread)
        }
        value => (
            SharedJson::value(value),
            SharedJson::value(json!([])),
            SharedJson::default(),
        ),
    };
    let Value::Object(value) = value else {
        unreachable!("workspace detail object")
    };
    let mut fields = value
        .into_iter()
        .map(|(key, value)| (key, SharedJson::value(value)))
        .collect::<BTreeMap<_, _>>();
    let owner = SharedJson::value(json!(owner));
    fields.insert("entity_id".into(), owner.clone());
    fields.insert("run_id".into(), owner);
    fields.insert("agents".into(), agents);
    fields.insert("thread".into(), thread);
    fields.insert("run".into(), run);
    SharedJson::object(fields)
}

#[cfg(test)]
thread_local! {
    static DETAIL_GATE: std::cell::Cell<Option<crate::app::OffLockGate>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
#[test]
fn slow_maintenance_detail_preparation_leaves_the_app_lock_available() {
    let root = tempfile::tempdir().unwrap();
    let mut app = AppState::new_unrooted(
        root.path().join("worktrees"),
        "main",
        true,
        "/tmp/maintenance-detail.sock",
    );
    let project = app.add_project(root.path().to_owned(), "main".into());
    app.initialize_snapshot_projection();
    // Force a structural refresh, even if the accepted list cache is reusable.
    app.workspaces.adopt_root(
        &project,
        "new".into(),
        "new".into(),
        root.path().join("new"),
        "source-1".into(),
        false,
    );
    let results = app.capture_maintenance_inputs().load();
    let state = std::sync::Arc::new(crate::app::AppMutex::new(app));
    let (gate, handle) = crate::app::OffLockGate::new();
    let worker_state = state.clone();
    let worker = std::thread::spawn(move || {
        DETAIL_GATE.set(Some(gate));
        let capture = worker_state
            .lock()
            .unwrap()
            .install_maintenance_results(results)
            .unwrap();
        capture.assemble()
    });
    handle.wait_for_arrival();
    let available = state.try_lock().is_ok();
    handle.release();
    let delta = worker.join().unwrap();
    assert!(available, "workspace detail preparation held the app lock");
    let app = state.lock().unwrap();
    app.publish_prepared_snapshot_projection(delta);
    assert!(app
        .read_view
        .load()
        .get_shared("workspace.get", "new")
        .is_some());
}

#[cfg(test)]
#[test]
fn overlapping_diff_refreshes_assemble_without_holding_app_state() {
    use crate::app::board::cache::DiffRefreshJob;
    use crate::app::{DiffCacheKey, OffLockJob};

    let (_root, mut app) = diff_refresh_fixture();
    let a = app.claim_diff_refresh_for_test(DiffCacheKey::RunStat("run-a".into()));
    let b = app.claim_diff_refresh_for_test(DiffCacheKey::RunStat("run-b".into()));
    let state = std::sync::Arc::new(crate::app::AppMutex::new(app));
    let (gate, handle) = crate::app::OffLockGate::new();
    let worker_state = state.clone();
    let worker = std::thread::spawn(move || {
        DETAIL_GATE.set(Some(gate));
        DiffRefreshJob::apply_on_worker(&worker_state, a, Some(diff_stat("run-a", 2)));
    });
    handle.wait_for_arrival();
    let available = state.try_lock().is_ok();
    let accepted = available.then(|| {
        DiffRefreshJob::apply_on_worker(&state, b, Some(diff_stat("run-b", 3)));
        let current = state.lock().unwrap().read_view.load();
        assert_diff_stats(&current, [2, 3]);
        current
    });
    handle.release();
    worker.join().unwrap();
    let accepted = accepted.expect("assembling the first refresh held the app mutex");
    let current = state.lock().unwrap().read_view.load();
    assert!(
        std::sync::Arc::ptr_eq(&accepted, &current),
        "a stale candidate replaced an accepted newer board"
    );
    assert_diff_stats(&current, [2, 3]);
}

#[cfg(test)]
#[test]
fn invalidating_a_stat_during_assembly_rejects_its_projection() {
    use crate::app::board::cache::{DiffRefreshJob, RUN_STAT_ASSEMBLY_GATE};
    use crate::app::{DiffCacheKey, OffLockJob};

    let (_root, mut app) = diff_refresh_fixture();
    let before = app.read_view.load();
    let claim = app.claim_diff_refresh_for_test(DiffCacheKey::RunStat("run-a".into()));
    let state = std::sync::Arc::new(crate::app::AppMutex::new(app));
    let (gate, handle) = crate::app::OffLockGate::new();
    let worker_state = state.clone();
    let worker = std::thread::spawn(move || {
        RUN_STAT_ASSEMBLY_GATE.with(|active| active.replace(Some(gate)));
        DiffRefreshJob::apply_on_worker(&worker_state, claim, Some(diff_stat("run-a", 2)));
    });
    handle.wait_for_arrival();
    state.try_lock().unwrap().invalidate_run_stat("run-a");
    handle.release();
    worker.join().unwrap();
    let app = state.lock().unwrap();
    assert!(!app.has_cached_run_stat("run-a"));
    assert!(std::sync::Arc::ptr_eq(&before, &app.read_view.load()));
}

#[cfg(test)]
#[test]
fn exhausted_diff_projection_retries_publish_before_one_git_notice() {
    use crate::app::board::cache::{
        DiffRefreshJob, RUN_STAT_ASSEMBLY_GATE, RUN_STAT_SYNC_FALLBACKS,
    };
    use crate::app::{DiffCacheKey, OffLockJob};
    use crate::changes::{ChangeBus, Kind, Scope, SubscriptionSpec};

    let (_root, mut app) = diff_refresh_fixture();
    let a = app.claim_diff_refresh_for_test(DiffCacheKey::RunStat("run-a".into()));
    let b = app.claim_diff_refresh_for_test(DiffCacheKey::RunStat("run-b".into()));
    let bus = ChangeBus::new(std::time::Duration::ZERO);
    app.changes = bus.clone();
    // A bare mutex starts no maintenance. Only the settlement can publish.
    let state = std::sync::Arc::new(crate::app::AppMutex::new(app));
    let (subscriber, mut pushes, key) = crate::carrier::SessionSender::observable("git-only");
    bus.subscribe(
        &subscriber,
        SubscriptionSpec {
            id: "diff-stat-updates".into(),
            scope: Scope::All,
            kinds: [Kind::Git].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    let mut notice_for = |owner: &str| {
        assert_eq!(bus.flush(), 1, "one Git-only push is due");
        let envelope = pushes.try_recv().unwrap();
        let frame = crate::carrier::SessionSender::decrypt_push(&key, &envelope);
        let items = frame["items"]
            .as_array()
            .unwrap_or_else(|| panic!("missing push items: {frame}"));
        assert_eq!(items.len(), 1, "{frame}");
        assert_eq!(items[0]["entity_id"], owner);
        assert!(items[0].get("git").is_some(), "{frame}");
        assert!(!bus.has_pending());
    };

    DiffRefreshJob::apply_on_worker(&state, b, Some(diff_stat("run-b", 3)));
    assert_eq!(RUN_STAT_SYNC_FALLBACKS.get(), 0);
    notice_for("run-b");
    assert_diff_stats(&state.lock().unwrap().read_view.load(), [1, 3]);

    let (gate, handle) = crate::app::OffLockGate::new();
    let worker_state = state.clone();
    let worker = std::thread::spawn(move || {
        RUN_STAT_ASSEMBLY_GATE.with(|active| active.replace(Some(gate)));
        DiffRefreshJob::apply_on_worker(&worker_state, a, Some(diff_stat("run-a", 2)));
        RUN_STAT_SYNC_FALLBACKS.get()
    });
    for _ in 0..2 {
        handle.wait_for_arrival();
        let app = state
            .try_lock()
            .expect("diff assembly released the app mutex");
        assert!(!bus.has_pending(), "the cache update is still unpublished");
        let current = app.read_view.load();
        assert_diff_stats(&current, [1, 3]);
        let newer =
            SnapshotDelta::new(app.read_view.next_version()).set_facts(current.facts.clone());
        assert!(
            app.read_view.publish_delta(newer),
            "the patched facts supersede the captured projection base"
        );
        drop(app);
        handle.release();
    }
    drop(handle);
    assert_eq!(
        worker.join().unwrap(),
        1,
        "one synchronous fallback is allowed"
    );
    notice_for("run-a");
    assert_diff_stats(&state.lock().unwrap().read_view.load(), [2, 3]);
}

#[cfg(test)]
fn diff_refresh_fixture() -> (tempfile::TempDir, AppState) {
    let root = tempfile::tempdir().unwrap();
    let mut app = AppState::new_unrooted(
        root.path().join("worktrees"),
        "main",
        true,
        "/tmp/diff-refresh-assembly.sock",
    );
    let project = app.add_project(root.path().to_owned(), "main".into());
    for owner in ["run-a", "run-b"] {
        let path = root.path().join(owner);
        std::fs::create_dir(&path).unwrap();
        let workspace = format!("workspace-{owner}");
        app.workspaces.adopt_root(
            &project,
            workspace.clone(),
            workspace,
            path.clone(),
            "source-1".into(),
            false,
        );
        app.runs.insert(
            owner.to_owned(),
            crate::orchestrator::ActiveRun::workspace_conversation(
                crate::run::RunId::new(owner),
                owner.to_owned(),
                path,
                crate::models::ModelChoice::default(),
            ),
        );
        app.projects.bind_entity(owner.to_owned(), project.clone());
        app.store_run_stat(
            owner.to_owned(),
            json!({"files_changed": 1}),
            std::time::Instant::now(),
        );
    }
    app.initialize_snapshot_projection();
    (root, app)
}

#[cfg(test)]
fn diff_stat(run_id: &str, files_changed: usize) -> crate::app::DiffCacheEntry {
    crate::app::DiffCacheEntry::RunStat {
        run_id: run_id.to_owned(),
        stat: json!({"files_changed": files_changed}),
    }
}

#[cfg(test)]
fn assert_diff_stats(view: &ReadView, expected: [usize; 2]) {
    let board = view.get_owned("board.list", "").unwrap();
    let rows = board["runs"].as_array().unwrap();
    for (owner, files_changed) in ["run-a", "run-b"].into_iter().zip(expected) {
        let row = rows.iter().find(|row| row["run_id"] == owner).unwrap();
        assert_eq!(row["stat"]["files_changed"], files_changed);
    }
}

fn depends_on_owners(
    row: Cursor<'_>,
    owners: Option<&BTreeSet<String>>,
    changed: &BTreeSet<String>,
) -> bool {
    let Some(owners) = owners else {
        return true;
    };
    row.field("entity_id")
        .and_then(Cursor::as_str)
        .is_some_and(|owner| owners.contains(owner))
        || row
            .field("thread")
            .and_then(|thread| thread.field("agent"))
            .and_then(|agent| agent.field("id"))
            .and_then(Cursor::as_str)
            .is_some_and(|id| changed.contains(id))
        || row
            .field("agents")
            .into_iter()
            .flat_map(Cursor::array)
            .filter_map(|agent| agent.field("conversation_id").and_then(Cursor::as_str))
            .any(|id| changed.contains(id))
}

#[cfg(test)]
fn depends_on_owner(row: &Value, owner: Option<&str>, changed: &BTreeSet<String>) -> bool {
    let owners = owner.map(|owner| BTreeSet::from([owner.to_owned()]));
    depends_on_owners(Cursor::value(row), owners.as_ref(), changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_detail_refresh_includes_canonical_aliases_and_keeps_unrelated_rows() {
        let changed = BTreeSet::from(["canonical".to_string()]);
        let direct = json!({"entity_id":"owner", "agents":[]});
        let alias =
            json!({"entity_id":"other", "thread":{"agent":{"id":"canonical"}}, "agents":[]});
        let secondary_alias =
            json!({"entity_id":"other", "agents":[{"conversation_id":"canonical"}]});
        let unrelated =
            json!({"entity_id":"unrelated", "agents":[{"conversation_id":"different"}]});
        assert!(depends_on_owner(&direct, Some("owner"), &changed));
        assert!(depends_on_owner(&alias, Some("owner"), &changed));
        assert!(depends_on_owner(&secondary_alias, Some("owner"), &changed));
        assert!(!depends_on_owner(&unrelated, Some("owner"), &changed));
        assert!(depends_on_owner(&unrelated, None, &changed));
    }
}
