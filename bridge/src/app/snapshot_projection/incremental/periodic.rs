//! Periodic projection owns only inputs from the guarded capture and the exact
//! accepted root it was based on. No renderer below can borrow the live app.
use super::layout::Layout;
use super::rows::Row;
use super::summaries::SummaryUpdate;
use super::*;
use crate::app::facts::PushFacts;
use crate::app::{DigestCaptures, DigestScope, RenderedDigests};
use crate::run::RunState;

pub(in crate::app) struct PeriodicProjection {
    pub(in crate::app) mode: &'static str,
    assemble: Box<dyn FnOnce() -> SnapshotDelta + Send>,
}

impl PeriodicProjection {
    pub(in crate::app) fn assemble(self) -> SnapshotDelta {
        (self.assemble)()
    }
}

impl AppState {
    pub(in crate::app) fn capture_periodic_projection(&self) -> Option<PeriodicProjection> {
        self.capture_periodic_projection_for_refill(None)
    }

    pub(in crate::app) fn capture_periodic_projection_for_refill(
        &self,
        refill: Option<&str>,
    ) -> Option<PeriodicProjection> {
        if !self.can_publish_snapshot_projection() {
            return None;
        }
        let base = self.read_view.load();
        let receipts = self.snapshot_observations.pending_owners.snapshot();
        let requested = receipts
            .iter()
            .map(|(key, _)| key.clone())
            .collect::<BTreeSet<_>>();
        let mut delta =
            SnapshotDelta::new(self.read_view.next_version()).with_owner_receipts(receipts);
        delta.maintenance_notice = self.maintenance_notice.get().map(|(revision, _)| revision);
        let projects = self.project_list_rows();
        let accepted_layout = base
            .global
            .as_ref()
            .and_then(|cache| cache.layout.as_deref());
        let layout = Arc::new(Layout::capture_with_projects(
            self,
            Some(&projects),
            accepted_layout,
        ));
        // A deferred board notice can cover more than the marked owners (e.g.
        // project revival). Capture all inputs in that case as well.
        let (mut cache, changes) = match base.global.as_deref() {
            Some(old) if incremental_layout(old, &layout, &delta, &requested, refill) => {
                let mut refresh = requested.clone();
                refresh.extend(refill.map(str::to_owned));
                let (cache, owners) = old.refresh_inputs(self, &refresh, layout.clone());
                (cache, Some(owners))
            }
            _ => (GlobalProjection::empty(self, Some(layout.clone())), None),
        };
        let changed = changes.as_ref().map(|changes| &changes.dirty);
        #[cfg(test)]
        if let Some(changed) = changed {
            verify::reused_owner_rows(self, &base, &cache, changed);
        }
        let mut captures = DigestCaptures::default();
        let runs = capture_runs(self, changed, &mut captures);
        let board = capture_board(self, &cache);
        let workspaces = capture_workspaces(self, &cache, changed);
        let details = self.capture_workspace_snapshot_details(&base, changed, &mut captures);
        let models = self.capture_models_list();
        let facts = self.capture_periodic_facts(&base.facts, changed);
        let delta = self.prepare_native_project_snapshots(delta, &base);
        let delta = self.prepare_observation_inputs(delta, &base);
        let delta = self.prepare_attention_notice_receipts(delta, changed);
        let mut delta = self.prepare_native_owner_snapshots(delta, &base, &requested);
        let mut agents = Vec::with_capacity(requested.len());
        let now = self.snapshot_elapsed_now();
        for owner in requested {
            delta = self.prepare_snapshot_histories(delta, Some(&owner));
            agents.push((
                self.capture_snapshot_agent_list(&owner, &mut captures),
                owner,
            ));
        }
        let mode = if changed.is_some() {
            "incremental"
        } else {
            "full"
        };
        let assemble = Box::new(move || {
            let inputs = ListInputs {
                projects: projects.iter().map(|row| row.project_id.clone()).collect(),
                settings: layout.settings.clone(),
                models: models(),
            };
            let mut facts = facts();
            let digests = captures.render();
            runs(&mut cache, &mut facts, &digests);
            board(&mut cache, &mut facts);
            workspaces(&mut cache);
            cache.projects = projects
                .into_iter()
                .map(|row| {
                    let observed = &layout.project_observations[&row.project_id];
                    Row::new(
                        "project_id",
                        row.render_observed(
                            observed["isolation_available"].clone(),
                            Some(observed),
                        ),
                    )
                })
                .collect();
            for (render, owner) in agents {
                delta = match render {
                    Some(render) => {
                        put_changed(delta, &base, "agent.list", &owner, render(&digests))
                    }
                    None => delta.remove("agent.list", owner),
                };
            }
            let delta = details.assemble(delta, &base, &digests);
            let delta = match changes {
                Some(changes) => {
                    let mut patch = WorkingTimePatch::new(now);
                    cache.patch_working_times(&changes.elapsed, &mut patch);
                    facts.patch_working_times(&changes.elapsed, &mut patch);
                    Self::patch_workspace_working_times(delta, &base, &changes.elapsed, &mut patch)
                }
                None => delta,
            };
            let delta = cache.publish(inputs, delta, &base);
            let facts = facts.with_lists(cache.lists());
            delta.set_facts(Arc::new(facts)).set_global(Arc::new(cache))
        });
        Some(PeriodicProjection { mode, assemble })
    }
}

fn incremental_layout(
    old: &GlobalProjection,
    layout: &Arc<Layout>,
    delta: &SnapshotDelta,
    requested: &BTreeSet<String>,
    refill: Option<&str>,
) -> bool {
    delta.maintenance_notice.is_none()
        && old.layout.as_ref() == Some(layout)
        && refill.is_none_or(|run_id| {
            requested.is_empty() && old.runs.iter().any(|row| row.id == run_id)
        })
}

fn capture_runs(
    app: &AppState,
    changed: Option<&BTreeSet<String>>,
    captures: &mut DigestCaptures,
) -> impl FnOnce(&mut GlobalProjection, &mut PushFacts, &RenderedDigests) + Send + 'static {
    let full = changed.is_none();
    let runs = app
        .runs
        .iter()
        .filter(|(id, active)| {
            active.run.state != RunState::Archived
                && changed.is_none_or(|owners| owners.contains(*id))
        })
        .map(|(id, active)| {
            let stat = app
                .board
                .diff()
                .run_stat(id)
                .map(|s| s.value.clone())
                .unwrap_or(Value::Null);
            let view = app.capture_run_view(id, active, DigestScope::List, captures);
            let branch = app.capture_branch_candidate(id, &stat, captures);
            let watched = active.agents.belongs_in_inbox();
            (stat, view, branch, watched)
        })
        .collect::<Vec<_>>();
    move |cache, facts, digests| {
        let mut candidates = Vec::new();
        let mut named = HashMap::new();
        let mut rows = Vec::with_capacity(runs.len());
        for (stat, view, branch, watched) in runs {
            let mut view = view(digests);
            view["stat"] = stat;
            let row = Row::new("run_id", view);
            let mut candidate = branch(digests);
            let value = SharedJson::value(crate::branch::named_project_row(candidate.row));
            facts.set_board_state(row.id.clone(), value.clone());
            if watched {
                if full {
                    // The fold uses candidate metadata alone. Return just the
                    // winning ids and share the named leaves with push facts.
                    candidate.row = json!({"run_id": row.id});
                    candidates.push(candidate);
                }
                named.insert(row.id.clone(), Row::from_shared("run_id", value));
            }
            rows.push(row);
        }
        if full {
            cache.runs = rows;
            // Runs outrank bare external checkouts, which never enter the feed.
            cache.install_winners(
                crate::branch::fold_work_items(candidates)
                    .into_iter()
                    .filter_map(|row| named.remove(row["run_id"].as_str()?))
                    .collect(),
            );
        } else {
            replace_rows(
                &mut cache.runs,
                rows.into_iter().map(|row| (row.id.clone(), row)).collect(),
            );
            for position in 0..cache.winners.len() {
                if let Some(row) = named.remove(&cache.winners[position].id) {
                    cache.replace_winner(position, row);
                }
            }
        }
    }
}

fn replace_rows(rows: &mut [Row], mut changed: HashMap<String, Row>) {
    for row in rows {
        if let Some(new) = changed.remove(&row.id) {
            *row = new;
        }
    }
}

fn capture_workspaces(
    app: &AppState,
    cache: &GlobalProjection,
    changed: Option<&BTreeSet<String>>,
) -> impl FnOnce(&mut GlobalProjection) + Send + 'static {
    let full = changed.is_none();
    let workspaces = match changed {
        None => app
            .workspaces
            .list(None)
            .into_iter()
            .filter(|ws| app.refuse_deleting_address(&ws.project_id).is_ok())
            .filter(|ws| !app.is_projects_own_checkout(ws))
            .enumerate()
            .collect::<Vec<_>>(),
        Some(_) => cache
            .workspaces
            .iter()
            .enumerate()
            .filter(|(_, row)| super::workspaces::session_summary_changed(app, row))
            .filter_map(|(position, row)| {
                app.workspaces
                    .get(&row.id)
                    .map(|workspace| (position, workspace))
            })
            .collect(),
    };
    let renders = workspaces
        .into_iter()
        .map(|(position, workspace)| (position, app.capture_workspace_list_row(workspace)))
        .collect::<Vec<_>>();
    move |cache| {
        let updates = renders
            .into_iter()
            .map(|(position, render)| (position, Row::object("workspace_id", render())));
        if full {
            cache.workspaces = Arc::new(updates.map(|(_, row)| row).collect());
        } else {
            for (position, row) in updates {
                cache.replace_workspace_row(position, row);
            }
        }
    }
}

fn capture_board(
    app: &AppState,
    cache: &GlobalProjection,
) -> impl FnOnce(&mut GlobalProjection, &mut PushFacts) + Send + 'static {
    let checkouts = app.capture_external_worktree_rows(cache.external_rows.as_ref(), true);
    let summaries = SummaryUpdate::capture(app, Some(cache));
    let projects = app
        .projects
        .iter()
        .map(|p| {
            (
                p.id.clone(),
                p.name.clone(),
                p.repo_path.clone(),
                p.base_branch.clone(),
                p.is_git,
            )
        })
        .collect::<Vec<_>>();
    let captures = app.capture_candidates();
    let tasks = app.snapshot_watched_task_sources();
    let pending = app.pending_rows_json();
    let usage = app.usage_limits_json();
    let environments = app.capture_environment_rows();
    move |cache, facts| {
        let (checkouts, hidden) = checkouts.render();
        for (id, row) in checkouts.states() {
            if !hidden.contains(id) {
                facts.set_board_state(id.clone(), row.clone());
            }
        }
        cache.install_task_sources(tasks);
        cache.install_captures(
            crate::branch::fold_work_items(captures)
                .into_iter()
                .map(|value| Row::new("capture_id", value))
                .collect(),
        );
        summaries.install(cache);
        let projects = projects
            .into_iter()
            .map(|(id, name, path, base, git)| {
                json!({
                    "project_id":id, "name":name, "path":path.display().to_string(),
                    "base_branch":base, "is_git":git,
                })
            })
            .collect();
        cache.board_fields = [
            ("projects", Value::Array(projects)),
            ("scanning", Value::Bool(checkouts.scanning())),
            ("pending", Value::Array(pending)),
            ("usage_limits", usage),
            ("environments", environments()),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), SharedJson::value(v)))
        .collect();
        cache
            .board_fields
            .insert("external_worktrees".into(), checkouts.rows().clone());
        cache.external_rows = Some(checkouts);
    }
}
