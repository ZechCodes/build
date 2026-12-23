// The comparison from review #1864, with fixed seeds and additional inputs
// for the owner, checkout, push-facts and ordered-task indexes.
use super::workspace_join::{joined_fixture, publish_periodic, store_summary};
use super::*;
use crate::app::board_index::DiffCacheEntry;
use crate::app::snapshot_projection::work_counts::elapsed_clock;
use crate::changes::FactsRequest;
use crate::harness::{AgentStatus, SessionStatusSnapshot};
use crate::worktree::ExternalWorktree;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;
use time::macros::datetime;

const SIZE: usize = 6;
const STEPS: usize = 19;
const ANCHORS: [&str; 3] = [
    "2025-12-31T00:00:00Z",
    "2026-01-01T00:00:00Z",
    "2026-01-02T00:00:00Z",
];

struct Rng(u64);

impl Rng {
    fn below(&mut self, bound: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut value = self.0;
        value = (value ^ (value >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        value = (value ^ (value >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((value ^ (value >> 31)) % bound as u64) as usize
    }
}

struct Scenario {
    tick: usize,
    roots: Vec<PathBuf>,
    projects: [String; 2],
    checkouts: [ExternalWorktree; 2],
    removed: Vec<crate::workspace::Workspace>,
    retired: Vec<(String, crate::orchestrator::ActiveRun)>,
    statuses: Vec<tokio::sync::watch::Sender<SessionStatusSnapshot>>,
}

impl Scenario {
    fn seed(state: &mut AppState, path: &std::path::Path) -> Self {
        add_tip_agents(state, 1);
        let first = state.projects.project_id_of("run-00").unwrap().to_owned();
        let second = path.join("second-project");
        std::fs::create_dir_all(&second).unwrap();
        let projects = [first, state.add_project(second, "main".into())];
        let roots: Vec<_> = (0..SIZE)
            .map(|index| state.runs[&format!("run-{index:02}")].worktree.path.clone())
            .collect();
        let checkouts = [checkout(roots[0].clone(), 0), checkout(roots[1].clone(), 1)];
        seed_checkouts(state, &projects, &checkouts);
        for index in (0..SIZE).rev() {
            let project = &projects[index % projects.len()];
            let id = format!("task-{index:02}");
            state.install_snapshot_watched_task(
                project,
                &id,
                Some(task_row(project, &id, ANCHORS[1], 0)),
            );
        }
        let statuses = seed_statuses(state, &roots);
        let observations = state
            .capture_project_snapshot_observations()
            .into_iter()
            .map(|row| (row.project_id.clone(), row.render()))
            .collect();
        state.install_project_snapshot_observations(observations);
        state.warm_snapshot_observations_for_test();
        state.publish_all_snapshot_projection();
        Self {
            tick: 0,
            roots,
            projects,
            checkouts,
            removed: Vec::new(),
            retired: Vec::new(),
            statuses,
        }
    }

    fn step(&mut self, state: &mut AppState, rng: &mut Rng, op: usize) -> String {
        let index = rng.below(SIZE);
        let run = format!("run-{index:02}");
        let workspace = format!("workspace-{index:02}");
        self.tick += 1;
        if op != 16 {
            state.mark_snapshot_owner_pending(&run);
        }
        match op {
            0 | 1 => self.set_summary(state, &workspace),
            2 => omit_summary(state, &workspace),
            3 => state.sync_workspace_summaries(&state.workspace_summary_memberships()),
            4 | 5 => set_session_summary(state, &run, self.tick),
            6 | 7 => self.set_status(rng, index),
            8 => self.set_topic(state, &run),
            9 => self.change_workspace(state, rng, &workspace),
            10 => self.restore_workspace(state),
            11 => self.toggle_run(state, run),
            12 => bind_conversation(state, rng, &run),
            13 => self.move_project(state, rng, &run),
            14 | 15 => self.change_checkout(state, rng, op == 15),
            16 => self.edit_task(state, rng, index),
            17 => self.move_checkout(state, rng, &run),
            _ => edit_thread(state, &run, self.tick),
        }
        format!("{op}:{index}")
    }

    fn set_summary(&self, state: &mut AppState, workspace: &str) {
        if let Some((id, repositories)) = state
            .workspace_summary_memberships()
            .into_iter()
            .find(|(id, _)| id == workspace)
        {
            store_summary(state, id, repositories, self.tick % 3, "updated");
        }
    }

    fn set_status(&self, rng: &mut Rng, index: usize) {
        let status = if rng.below(2) == 0 {
            AgentStatus::Working
        } else {
            AgentStatus::Waiting
        };
        self.statuses[index % self.statuses.len()].send_replace(SessionStatusSnapshot::new(status));
    }

    fn set_topic(&self, state: &mut AppState, run: &str) {
        if let Some(agent) = first_agent_mut(state, run) {
            agent.topic = Some(format!("topic {}", self.tick));
        }
    }

    fn change_workspace(&mut self, state: &mut AppState, rng: &mut Rng, workspace: &str) {
        let Some(mut row) = state.workspaces.get(workspace).cloned() else {
            return;
        };
        state.workspaces.forget(workspace);
        match rng.below(4) {
            0 => {
                self.removed.push(row);
                return;
            }
            1 => row.name = format!("renamed {}", self.tick),
            2 => {
                let root = &self.roots[rng.below(SIZE)];
                row.root.clone_from(root);
                row.directories[0].path.clone_from(root);
            }
            _ => row.project_id.clone_from(&self.projects[rng.below(2)]),
        }
        state.workspaces.install_prepared_root_adoption(row);
    }

    fn restore_workspace(&mut self, state: &mut AppState) {
        if let Some(row) = self.removed.pop() {
            state.workspaces.install_prepared_root_adoption(row);
        }
    }

    fn toggle_run(&mut self, state: &mut AppState, run: String) {
        if let Some(active) = state.runs.remove(&run) {
            self.retired.push((run, active));
        } else if let Some((id, active)) = self.retired.pop() {
            state.mark_snapshot_owner_pending(&id);
            state.runs.insert(id, active);
        }
    }

    fn move_project(&self, state: &mut AppState, rng: &mut Rng, run: &str) {
        if state.runs.contains_key(run) {
            state
                .projects
                .bind_entity(run.to_owned(), self.projects[rng.below(2)].clone());
        }
    }

    fn change_checkout(&self, state: &mut AppState, rng: &mut Rng, remove: bool) {
        let project = &self.projects[rng.below(2)];
        let observed = &self.checkouts[rng.below(self.checkouts.len())];
        let diff = state.board.diff_mut();
        if remove {
            diff.note_worktree_gone(project, &observed.path);
        } else {
            let mut updated = observed.clone();
            updated.head_age_seconds += self.tick as u64;
            diff.note_worktree_appeared(project, updated);
        }
    }

    fn edit_task(&self, state: &AppState, rng: &mut Rng, index: usize) {
        let id = format!("task-{index:02}");
        let destination = rng.below(self.projects.len());
        for (position, project) in self.projects.iter().enumerate() {
            let row = (position == destination && rng.below(3) != 0)
                .then(|| task_row(project, &id, ANCHORS[rng.below(ANCHORS.len())], self.tick));
            state.install_snapshot_watched_task(project, &id, row);
        }
    }

    fn move_checkout(&self, state: &mut AppState, rng: &mut Rng, run: &str) {
        let project = state.projects.get(&self.projects[rng.below(2)]).unwrap();
        let root = crate::app::projects::scratch_dir_for_project(&state.state_root, project);
        if let Some(active) = state.runs.get_mut(run) {
            active.worktree.path = root;
        }
    }

    fn entity_ids(&self) -> Vec<String> {
        (0..SIZE)
            .flat_map(|index| [format!("run-{index:02}"), format!("workspace-{index:02}")])
            .chain(self.projects.iter().cloned())
            .chain(self.checkouts.iter().map(|checkout| checkout.id.clone()))
            .collect()
    }
}

fn task_row(project: &str, id: &str, anchor: &str, tick: usize) -> Value {
    json!({
        "kind": "tracker_task",
        "project_id": project,
        "task_id": id,
        "title": format!("Task {tick}"),
        "anchor": anchor,
    })
}

fn seed_checkouts(state: &mut AppState, projects: &[String; 2], checkouts: &[ExternalWorktree; 2]) {
    for (index, id) in projects.iter().enumerate() {
        state.projects.at_mut(index).is_git = true;
        state.board.diff_mut().register_project(id.clone());
        let mut worktrees = checkouts.to_vec();
        worktrees[0].head_subject = format!("project {index}");
        state.board.diff_mut().store_entry_for_adapter(
            DiffCacheEntry::ExternalScan {
                project_id: id.clone(),
                worktrees,
            },
            Instant::now(),
        );
    }
}

fn seed_statuses(
    state: &mut AppState,
    roots: &[PathBuf],
) -> Vec<tokio::sync::watch::Sender<SessionStatusSnapshot>> {
    roots
        .iter()
        .take(3)
        .enumerate()
        .map(|(index, root)| {
            let (sender, receiver) =
                tokio::sync::watch::channel(SessionStatusSnapshot::new(AgentStatus::Waiting));
            let id = format!("random-agent-{index}");
            state.session_registry.test_insert_tab(
                crate::app::TabKey::agent(root, &id),
                dictated_agent_tab(
                    root,
                    &format!("run-{index:02}"),
                    &id,
                    DictatedSession::reporting(AgentStatus::Waiting).watching_status(receiver),
                ),
            );
            sender
        })
        .collect()
}

fn omit_summary(state: &mut AppState, workspace: &str) {
    let mut memberships = state.workspace_summary_memberships();
    memberships.retain(|(id, _)| id != workspace);
    state.sync_workspace_summaries(&memberships);
}

fn set_session_summary(state: &mut AppState, run: &str, tick: usize) {
    state.session_summaries.insert(
        run.to_owned(),
        crate::session_summary::SessionSummary::default().updated(tick as i64 * 100),
    );
}

fn first_agent_mut<'a>(state: &'a mut AppState, run: &str) -> Option<&'a mut crate::agent::Agent> {
    state.runs.get_mut(run)?.agents.iter_mut().next()
}

fn bind_conversation(state: &mut AppState, rng: &mut Rng, run: &str) {
    let other = format!("run-{:02}", rng.below(SIZE));
    let target = state
        .runs
        .get(&other)
        .and_then(|active| active.agents.iter().next())
        .map(|agent| agent.id.clone());
    if let Some((agent, target)) = first_agent_mut(state, run).zip(target) {
        agent.bind_conversation(&target);
    }
}

fn edit_thread(state: &mut AppState, run: &str, tick: usize) {
    if let Some(agent) = first_agent_mut(state, run) {
        agent
            .thread
            .post_agent(format!("new thread item {tick}"), None, ANCHORS[1]);
    }
}

fn rows(view: &ReadView, details: bool) -> BTreeMap<String, Value> {
    view.keys()
        .filter(|key| {
            matches!(
                key.method,
                "board.list"
                    | "workspace.list"
                    | "project.list"
                    | "settings.get"
                    | "environment.list"
            ) || (details && key.method == "workspace.get")
        })
        .map(|key| {
            (
                format!("{}:{}", key.method, key.owner),
                view.get_owned(key.method, &key.owner).unwrap(),
            )
        })
        .collect()
}

fn assert_reference(state: &AppState, ids: &[String], details: bool, context: &str) {
    let actual = state.read_view.load();
    let full = state.full_snapshot_reference_for_test();
    assert!(Arc::ptr_eq(&actual, &state.read_view.load()), "{context}");
    let left = rows(&actual, details);
    let right = rows(&full, details);
    assert!(
        left.keys().eq(right.keys()),
        "{context}: different row keys"
    );
    for (key, expected) in right {
        assert_eq!(left[&key], expected, "{context}: {key}");
    }
    assert_eq!(
        left["board.list:"]["items"],
        state.board_snapshot()["items"],
        "{context}: board producer order"
    );
    assert_eq!(
        actual.facts.workspace_list_for_test(),
        full.facts.workspace_list_for_test(),
        "{context}: workspace push list"
    );
    for id in ids {
        let request = FactsRequest {
            entity_id: id.clone(),
            state: true,
            thread: true,
            terminals: true,
            ..Default::default()
        };
        assert_eq!(
            actual.facts.entity_fact_for_test(&request),
            full.facts.entity_fact_for_test(&request),
            "{context}: push facts for {id}"
        );
        assert_eq!(
            actual.facts.checkout_scope_for_test(id),
            full.facts.checkout_scope_for_test(id),
            "{context}: checkout subject for {id}"
        );
    }
}

fn publish_case(
    state: &mut AppState,
    scenario: &mut Scenario,
    rng: &mut Rng,
    op: usize,
    owner: &str,
) -> Option<(bool, &'static str)> {
    if op == 16 {
        assert!(state.publish_task_snapshot_projection());
        return Some((true, "task"));
    }
    match rng.below(6) {
        0 => {
            let previous = state.read_view.load();
            drop(state.prepare_owner_snapshot_projection(owner));
            assert!(Arc::ptr_eq(&previous, &state.read_view.load()));
            None
        }
        1 => {
            let capture = {
                let _ownership = state.begin_snapshot_ownership();
                state.capture_periodic_projection().unwrap()
            };
            scenario.step(state, rng, (op + 1) % STEPS);
            state.publish_owner_snapshot_projection(owner);
            let accepted = state.read_view.load();
            state.publish_prepared_snapshot_projection(capture.assemble());
            assert!(Arc::ptr_eq(&accepted, &state.read_view.load()));
            Some((true, "late"))
        }
        2 => {
            publish_periodic(state);
            Some((false, "periodic"))
        }
        _ => {
            state.publish_owner_snapshot_projection(owner);
            Some((true, "owner"))
        }
    }
}

fn run_seed(seed: u64) -> usize {
    let (tmp, mut state) = joined_fixture(SIZE, false);
    let mut scenario = Scenario::seed(&mut state, tmp.path());
    let ids = scenario.entity_ids();
    let mut rng = Rng(seed);
    let mut comparisons = 0;
    // Visit all mutation classes per seed, with generated owners, values and
    // publication routes. Two rounds allow removals and re-adds to interact.
    for round in 0..2 {
        let offset = rng.below(STEPS);
        for position in 0..STEPS {
            let op = (position + offset) % STEPS;
            let step = scenario.step(&mut state, &mut rng, op);
            let owner = format!("run-{:02}", rng.below(SIZE));
            if let Some((details, route)) =
                publish_case(&mut state, &mut scenario, &mut rng, op, &owner)
            {
                let context = format!("seed {seed}, round {round}, step {step}, {route}, {owner}");
                assert_reference(&state, &ids, details, &context);
                comparisons += 1;
            }
        }
    }
    comparisons
}

#[test]
fn fixed_seed_publications_match_a_full_rebuild() {
    let comparisons = elapsed_clock::at(datetime!(2026-01-03 00:00 UTC), || {
        [1, 19, 42].into_iter().map(run_seed).sum::<usize>()
    });
    eprintln!("{comparisons} comparisons across three fixed publication sequences");
    assert!(comparisons >= 80);
}

#[test]
fn checkout_attention_alone_updates_the_published_row() {
    let (tmp, mut state) = joined_fixture(SIZE, false);
    let id = crate::worktree::external_worktree_id(&state.runs["run-00"].worktree.path);
    state
        .board
        .attention_mut()
        .record_created_if_absent(&id, ANCHORS[1].into());
    let scenario = Scenario::seed(&mut state, tmp.path());
    let before = published_checkout(&state, &id);
    assert!(before["attention"]["resume_at"].is_null());
    assert_eq!(before["attention"]["interacted"], false);
    assert_eq!(before["agent_working"], false);

    state.board.attention_mut().interact(&id, ANCHORS[2]);
    fast_owner(&state, "run-00");

    let after = published_checkout(&state, &id);
    assert_eq!(after["agent_working"], before["agent_working"]);
    assert_eq!(
        after["attention"]["resume_at"], ANCHORS[2],
        "an attention-only change must refresh the published checkout"
    );
    assert_eq!(after["attention"]["interacted"], true);
    assert_reference(&state, &scenario.entity_ids(), true, "checkout attention");
}

fn published_checkout(state: &AppState, id: &str) -> Value {
    state.read_view.load().get_owned("board.list", "").unwrap()["external_worktrees"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["worktree_id"] == id)
        .unwrap()
        .clone()
}

#[test]
fn replacing_a_capture_republishes_and_reorders_its_row() {
    const ID: &str = "replaced-capture";
    let (tmp, mut state) = joined_fixture(SIZE, false);
    state.captures.insert(
        ID.into(),
        crate::capture::Capture::new(ID, "Original capture", ANCHORS[2]),
    );
    let scenario = Scenario::seed(&mut state, tmp.path());
    let before = state.read_view.load().get_owned("board.list", "").unwrap();
    let last = before["items"].as_array().unwrap().last().unwrap();
    assert_eq!(last["capture_id"], ID);
    assert_eq!(last["text"], "Original capture");

    state.captures.insert(
        ID.into(),
        crate::capture::Capture::new(ID, "Replacement capture", ANCHORS[0]),
    );
    fast_owner(&state, "run-00");

    let after = state.read_view.load().get_owned("board.list", "").unwrap();
    assert_eq!(
        after["items"][0]["capture_id"], ID,
        "a replacement capture must move to its new anchor"
    );
    assert_eq!(after["items"][0]["anchor"], ANCHORS[0]);
    assert_eq!(after["items"][0]["text"], "Replacement capture");
    assert_reference(&state, &scenario.entity_ids(), true, "capture replacement");
}
