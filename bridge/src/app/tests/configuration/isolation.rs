use super::*;

/// Which isolation new checkouts get is an account setting with a
/// per-project override, and both outlive the process that chose them. A
/// project that inherits writes nothing: the absent key is what inheriting
/// looks like on disk.
#[test]
fn the_account_isolation_and_a_project_override_survive_a_reload() {
    let tmp = tempfile::tempdir().unwrap();
    let (_dir, repo) = init_repo();
    let inheriting = crate::git_fixture::init_repo_named(tmp.path(), "inheriting");
    let cfg = tmp.path().join("config.json");
    let load = |cfg: &std::path::Path| {
        AppState::new(
            repo.clone(),
            tmp.path().join("wt"),
            "main",
            true,
            "/tmp/test-mcp.sock",
        )
        .with_config(cfg)
        .unwrap()
    };
    {
        let mut state = load(&cfg);
        state.add_project(inheriting.clone(), "main".to_string());
        state.isolation = Isolation::Rift;
        state.project_at_mut(0).isolation = Some(Isolation::Worktree);
        state.persist();
    }

    let written: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
    assert_eq!(written["isolation"], "rift", "{written:?}");
    assert_eq!(
        written["projects"][0]["isolation"], "worktree",
        "{written:?}"
    );
    assert!(
        written["projects"][1].get("isolation").is_none(),
        "a project that inherits the account setting persists no override: {written:?}"
    );

    let reloaded = load(&cfg);
    assert_eq!(reloaded.isolation, Isolation::Rift);
    assert_eq!(reloaded.project_at(0).isolation, Some(Isolation::Worktree));
    assert_eq!(
        reloaded.project_at(1).isolation,
        None,
        "an absent key loads as inheriting, not as a choice"
    );
}

/// A config naming an isolation this bridge has never heard of is a config
/// from a newer bridge, not a reason to fail boot: the word is logged and
/// read as absent, exactly as an unknown `default_harness` is.
#[test]
fn an_unknown_persisted_isolation_loads_as_the_default() {
    let tmp = tempfile::tempdir().unwrap();
    let (_dir, repo) = init_repo();
    let cfg = tmp.path().join("config.json");
    std::fs::write(
        &cfg,
        json!({
            "isolation": "telepathy",
            "projects": [ {
                "path": repo.display().to_string(),
                "base_branch": "main",
                "isolation": "telekinesis",
            } ],
        })
        .to_string(),
    )
    .unwrap();

    let state = AppState::new(
        repo,
        tmp.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    )
    .with_config(&cfg)
    .unwrap();
    assert_eq!(state.isolation, Isolation::Worktree);
    assert_eq!(state.project_at(0).isolation, None);
}

/// The project's own answer is the one asked first: an override of the
/// linked worktree beats an account default of cloning, and no volume has
/// to be consulted to honour it.
#[test]
fn a_project_override_beats_the_account_isolation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    state.isolation = Isolation::Rift;
    state.project_at_mut(0).isolation = Some(Isolation::Worktree);

    let project_id = state.project_at(0).id.clone();
    let resolved = state.resolved_isolation(&project_id);
    assert_eq!(resolved.isolation, Isolation::Worktree);
    assert_eq!(resolved.downgrade, None);
}

/// An override the other way is kept the same way: the account asks for a
/// linked worktree, this project asks to be cloned, and a volume that can
/// clone answers with the project's choice and nothing to announce.
#[test]
fn a_project_asking_to_be_cloned_is_cloned_where_the_volume_can() {
    let (dir, repo) = init_repo();
    if !crate::isolation::probe::rift_or_skip(dir.path()) {
        return;
    }
    let mut state = qa_state(&repo, dir.path());
    state.project_at_mut(0).isolation = Some(Isolation::Rift);

    let project_id = state.project_at(0).id.clone();
    let resolved = state.resolved_isolation(&project_id);
    assert_eq!(resolved.isolation, Isolation::Rift);
    assert_eq!(resolved.downgrade, None);
}

/// A volume that cannot clone does not fail the create: the request is
/// downgraded to the isolation every volume can make, and the resolver
/// hands back the sentence that says why, for whoever announces it.
#[test]
fn a_clone_no_volume_can_make_is_downgraded_with_its_reason() {
    let (dir, repo) = init_repo();
    let linked = dir.path().join("linked");
    crate::git_fixture::git_in(
        &repo,
        &["worktree", "add", "-b", "feature", linked.to_str().unwrap()],
    );
    let mut state = qa_state(&repo, dir.path());
    state.isolation = Isolation::Rift;
    let project_id = state.add_project(linked, "feature".to_string());

    let resolved = state.resolved_isolation(&project_id);
    assert_eq!(resolved.isolation, Isolation::Worktree);
    assert!(
        resolved
            .downgrade
            .unwrap_or_default()
            .contains("linked worktree"),
        "the downgrade carries the probe's own sentence"
    );
}

/// A checkout that is itself a linked worktree can never be cloned, on any
/// filesystem: the one project shape that makes this machine's answer
/// deterministic wherever the suite runs.
fn state_on_an_unclonable_project(dir: &std::path::Path, repo: &std::path::Path) -> AppState {
    let linked = dir.join("linked");
    crate::git_fixture::git_in(
        repo,
        &["worktree", "add", "-b", "feature", linked.to_str().unwrap()],
    );
    qa_state(&linked, dir)
}

/// The account settings carry the isolation new checkouts get and what this
/// machine can actually make, so one read tells a control both what is
/// chosen and whether the other choice is even offerable.
#[test]
fn settings_get_reports_the_account_isolation_and_what_this_volume_can_make() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());

    let settings = state.handle(req("settings.get", json!({})));
    assert_eq!(settings["ok"], true, "{settings:?}");
    let result = &settings["result"];
    assert_eq!(result["isolation"], "worktree", "{result:?}");
    let available = &result["isolation_available"];
    assert!(available["rift"].is_boolean(), "{result:?}");
    assert_eq!(
        available["reason"].is_null(),
        available["rift"] == true,
        "a locked clone carries its sentence and an available one carries none: {result:?}"
    );
}

#[cfg(unix)]
const SUPPORTED_RIFT: &str = "#!/bin/sh\nprintf '%s\\n' 'init create remove list gc --here --name --into --copy-all --no-hooks'\n";

#[cfg(unix)]
fn empty_account(dir: &std::path::Path) -> AppState {
    let mut state = AppState::new_unrooted(dir.join("wt"), "main", true, "/tmp/test.sock")
        .with_config(dir.join("config.json"))
        .unwrap();
    state.initialize_snapshot_projection();
    state
}

#[cfg(unix)]
fn use_fake_rift(dir: &std::path::Path, body: &str) -> crate::isolation::probe::RiftForTest {
    let executable = dir.join("rift");
    crate::isolation::test_fixture::write_executable(&executable, body);
    crate::isolation::probe::RiftForTest::install(executable)
}

/// The device answers before anything is registered: reading, saving, the
/// pushed settings, a reload and the first project's checkouts all agree.
#[cfg(unix)]
#[test]
fn an_empty_account_chooses_rift_and_the_first_project_uses_it() {
    let (dir, repo) = init_repo();
    let _rift = use_fake_rift(dir.path(), SUPPORTED_RIFT);
    let available = json!({ "rift": true, "reason": null });
    let mut state = empty_account(dir.path());

    let read = state.handle(req("settings.get", json!({})));
    assert_eq!(read["result"]["isolation_available"], available, "{read:?}");
    let saved = state.handle(req("settings.set", json!({ "isolation": "rift" })));
    assert_eq!(saved["ok"], true, "{saved:?}");
    assert_eq!(saved["result"]["isolation"], "rift", "{saved:?}");
    assert_eq!(saved["result"]["isolation_available"], available);
    let view = state.read_view.load();
    let published = view.get("settings.get", "").unwrap();
    assert_eq!(published["isolation"], "rift", "{published:?}");
    assert_eq!(published["isolation_available"], available);
    assert!(
        !dir.path().join("wt/.rift").exists(),
        "probing registers nothing"
    );
    drop(state);

    let mut state = empty_account(dir.path());
    let reloaded = state.handle(req("settings.get", json!({})));
    assert_eq!(reloaded["result"]["isolation"], "rift", "{reloaded:?}");

    let project = state.handle(req("project.create", open_folder(json!({ "path": repo }))));
    assert_eq!(project["ok"], true, "{project:?}");
    let project_id = project["result"]["project_id"].as_str().unwrap();
    assert_eq!(
        state.resolved_isolation(project_id),
        crate::isolation::ResolvedIsolation::honoured(Isolation::Rift)
    );
    let settings = state.handle(req("settings.get", json!({})));
    assert_eq!(settings["result"]["isolation_available"], available);
}

/// An unsupported device says what it lacks, refuses Rift in the same words,
/// and still makes the first project's checkouts as worktrees.
#[cfg(unix)]
#[test]
fn an_empty_account_without_a_capable_rift_is_refused_with_the_device_reason() {
    let (dir, repo) = init_repo();
    let _rift = use_fake_rift(
        dir.path(),
        "#!/bin/sh\nprintf 'init create remove list gc\\n'\n",
    );
    let mut state = empty_account(dir.path());

    let read = state.handle(req("settings.get", json!({})));
    let available = &read["result"]["isolation_available"];
    assert_eq!(available["rift"], false, "{read:?}");
    let reason = available["reason"].as_str().unwrap();
    assert!(reason.contains("lacks required capabilities"), "{reason}");
    let refused = state.handle(req("settings.set", json!({ "isolation": "rift" })));
    assert_eq!(
        refused["error"],
        format!("Rift isolation is unavailable: {reason}; locked to worktrees"),
        "{refused:?}"
    );
    assert_eq!(state.isolation, Isolation::Worktree);

    state.isolation = Isolation::Rift;
    let project_id = state.add_project(repo, "main".to_string());
    let resolved = state.resolved_isolation(&project_id);
    assert_eq!(resolved.isolation, Isolation::Worktree);
    assert_eq!(resolved.downgrade.as_deref(), Some(reason));
}

/// Snapshot rendering reads the last observation. A CLI that changes under it
/// is seen by the next producer, and a save publishes what it just observed.
#[cfg(unix)]
#[test]
fn an_empty_account_snapshot_never_probes_and_a_save_refreshes_it() {
    let dir = tempfile::tempdir().unwrap();
    let rift = use_fake_rift(dir.path(), SUPPORTED_RIFT);
    let mut state = empty_account(dir.path());
    state.handle(req("settings.get", json!({})));
    drop(rift);
    let _missing = crate::isolation::probe::RiftForTest::install(dir.path().join("missing"));

    state.publish_all_snapshot_projection();
    let published = |state: &AppState| {
        state.read_view.load().get("settings.get", "").unwrap()["isolation_available"].clone()
    };
    assert_eq!(published(&state)["rift"], true, "rendering must not probe");

    let saved = state.handle(req(
        "settings.set",
        json!({ "watch_agent_filed_tasks": true }),
    ));
    assert_eq!(saved["ok"], true, "{saved:?}");
    assert_eq!(saved["result"]["isolation_available"]["rift"], false);
    assert_eq!(published(&state), saved["result"]["isolation_available"]);
}

/// Installing Rift on an empty device reaches clients without a restart or a
/// project, and an observation begun earlier cannot undo a newer one.
#[cfg(unix)]
#[test]
fn maintenance_publishes_a_rift_installed_before_any_project() {
    let dir = tempfile::tempdir().unwrap();
    let missing = crate::isolation::probe::RiftForTest::install(dir.path().join("missing"));
    let mut state = empty_account(dir.path());
    let published = |state: &AppState| {
        state.read_view.load().get("settings.get", "").unwrap()["isolation_available"]["rift"]
            .clone()
    };
    assert_eq!(published(&state), false);
    let stale = state.capture_device_isolation_refresh().observe();
    drop(missing);
    let _rift = use_fake_rift(dir.path(), SUPPORTED_RIFT);

    let results = state.capture_maintenance_inputs().load();
    if let Some(projection) = state.install_maintenance_results(results) {
        state.publish_prepared_snapshot_projection(projection.assemble());
    }
    assert_eq!(published(&state), true);

    state.install_device_isolation(stale);
    state.publish_all_snapshot_projection();
    assert_eq!(published(&state), true);
}

/// Choosing to clone is kept where the volume can clone, and the answer the
/// setter returns is the settings themselves — the control repaints from
/// what the bridge holds, never from what it asked for.
#[test]
fn the_account_can_choose_cloning_where_the_volume_clones() {
    let (dir, repo) = init_repo();
    if !crate::isolation::probe::rift_or_skip(dir.path()) {
        return;
    }
    let mut state = qa_state(&repo, dir.path());

    let saved = state.handle(req("settings.set", json!({ "isolation": "rift" })));
    assert_eq!(saved["ok"], true, "{saved:?}");
    assert_eq!(saved["result"]["isolation"], "rift", "{saved:?}");
    assert_eq!(
        state.handle(req("settings.get", json!({})))["result"]["isolation"],
        "rift"
    );
}

/// A clone this machine cannot make is refused with the volume's own reason
/// before anything is stored, so the setting a client is shown afterwards is
/// the one that was already there.
#[test]
fn a_clone_this_machine_cannot_make_is_refused_and_changes_nothing() {
    let (dir, repo) = init_repo();
    let mut state = state_on_an_unclonable_project(dir.path(), &repo);

    let refused = state.handle(req("settings.set", json!({ "isolation": "rift" })));
    assert_eq!(refused["ok"], false, "{refused:?}");
    let sentence = refused["error"].as_str().unwrap().to_string();
    assert!(
        sentence.starts_with("Rift isolation is unavailable: ")
            && sentence.contains("linked worktree")
            && sentence.ends_with("; locked to worktrees"),
        "{sentence}"
    );

    let settings = state.handle(req("settings.get", json!({})));
    assert_eq!(settings["result"]["isolation"], "worktree", "{settings:?}");
    assert_eq!(
        settings["result"]["isolation_available"]["rift"], false,
        "{settings:?}"
    );
    assert_eq!(
        settings["result"]["isolation_available"]["reason"]
            .as_str()
            .unwrap(),
        sentence
            .trim_start_matches("Rift isolation is unavailable: ")
            .trim_end_matches("; locked to worktrees"),
        "the refusal quotes the reason the same read reports: {settings:?}"
    );
}

/// An isolation only a newer bridge knows is refused by name, and naming
/// the isolation alone is something to set: the emptiness check counts it
/// like every other field.
#[test]
fn an_unknown_isolation_is_refused_and_a_known_one_is_not_an_empty_set() {
    let (dir, repo) = init_repo();
    let mut state = state_on_an_unclonable_project(dir.path(), &repo);

    let refused = state.handle(req("settings.set", json!({ "isolation": "telepathy" })));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_eq!(
        refused["error"].as_str().unwrap(),
        "unknown isolation \"telepathy\" (expected \"worktree\" or \"rift\")"
    );

    let saved = state.handle(req("settings.set", json!({ "isolation": "worktree" })));
    assert_eq!(saved["ok"], true, "{saved:?}");
    assert_eq!(saved["result"]["isolation"], "worktree", "{saved:?}");
}

/// A project row carries the whole isolation picture a control paints from:
/// what this project chose (nothing, while it inherits), what the account
/// chose, what its next checkout will actually be, and what its volume can
/// make — so no client composes any of it.
#[test]
fn a_project_row_carries_its_own_isolation_the_accounts_and_the_effective_one() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());

    let listed = state.handle(req("project.list", json!({})));
    let row = &listed["result"]["projects"][0];
    assert!(
        row["isolation"].is_null(),
        "a project that inherits names none of its own: {row:?}"
    );
    assert_eq!(row["isolation_default"], "worktree", "{row:?}");
    assert_eq!(row["isolation_effective"], "worktree", "{row:?}");
    let available = &row["isolation_available"];
    assert!(available["rift"].is_boolean(), "{row:?}");
    assert_eq!(
        available["reason"].is_null(),
        available["rift"] == true,
        "a locked clone carries its sentence and an available one carries none: {row:?}"
    );
}

/// A project's override is stored, answered as the row the control repaints
/// from, and written where a reload will find it; naming no isolation at all
/// clears it back to inheriting and unwrites it.
#[test]
fn a_project_override_is_stored_and_a_null_clears_it() {
    let tmp = tempfile::tempdir().unwrap();
    let (dir, repo) = init_repo();
    let cfg = tmp.path().join("config.json");
    let mut state = qa_state(&repo, dir.path()).with_config(&cfg).unwrap();
    let project_id = state.project_at(0).id.clone();
    let persisted_override = |cfg: &std::path::Path| -> Value {
        let written: Value = serde_json::from_str(&std::fs::read_to_string(cfg).unwrap()).unwrap();
        written["projects"][0]["isolation"].clone()
    };

    let saved = state.handle(req(
        "project.set_isolation",
        json!({ "project_id": project_id, "isolation": "worktree" }),
    ));
    assert_eq!(saved["ok"], true, "{saved:?}");
    assert_eq!(saved["result"]["isolation"], "worktree", "{saved:?}");
    assert_eq!(state.project_at(0).isolation, Some(Isolation::Worktree));
    assert_eq!(persisted_override(&cfg), json!("worktree"));

    let cleared = state.handle(req(
        "project.set_isolation",
        json!({ "project_id": project_id, "isolation": null }),
    ));
    assert_eq!(cleared["ok"], true, "{cleared:?}");
    assert!(
        cleared["result"]["isolation"].is_null(),
        "a cleared override inherits again: {cleared:?}"
    );
    assert_eq!(state.project_at(0).isolation, None);
    assert_eq!(persisted_override(&cfg), Value::Null);
}

/// A project on a volume that cannot clone is refused the choice in the
/// volume's own words, keeps the setting it had, and reports a next checkout
/// of the isolation every volume can make even while the account asks for
/// the other one.
#[test]
fn a_project_cannot_choose_a_clone_its_volume_cannot_make() {
    let (dir, repo) = init_repo();
    let mut state = state_on_an_unclonable_project(dir.path(), &repo);
    state.isolation = Isolation::Rift;
    // Seed a retained account preference before exercising the refused write.
    state.publish_all_snapshot_projection();
    let project_id = state.project_at(0).id.clone();

    let refused = state.handle(req(
        "project.set_isolation",
        json!({ "project_id": project_id, "isolation": "rift" }),
    ));
    assert_eq!(refused["ok"], false, "{refused:?}");
    let sentence = refused["error"].as_str().unwrap().to_string();
    assert!(
        sentence.starts_with("Rift isolation is unavailable: ")
            && sentence.contains("linked worktree")
            && sentence.ends_with("; locked to worktrees"),
        "{sentence}"
    );
    assert_eq!(
        state.project_at(0).isolation,
        None,
        "a refused choice stores nothing"
    );

    let listed = state.handle(req("project.list", json!({})));
    let row = &listed["result"]["projects"][0];
    assert!(row["isolation"].is_null(), "{row:?}");
    assert_eq!(row["isolation_default"], "rift", "{row:?}");
    assert_eq!(
        row["isolation_effective"], "worktree",
        "a locked volume makes the checkout every volume can: {row:?}"
    );
    assert_eq!(row["isolation_available"]["rift"], false, "{row:?}");
    assert!(
        row["isolation_available"]["reason"]
            .as_str()
            .unwrap()
            .contains("linked worktree"),
        "{row:?}"
    );
}

/// Where the volume clones, a project may ask for it while the account has
/// not: the row answers the override, the account's untouched default, and
/// the clone as the effective choice.
#[test]
fn a_project_may_choose_cloning_where_its_volume_clones() {
    let (dir, repo) = init_repo();
    if !crate::isolation::probe::rift_or_skip(dir.path()) {
        return;
    }
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.project_at(0).id.clone();

    let saved = state.handle(req(
        "project.set_isolation",
        json!({ "project_id": project_id, "isolation": "rift" }),
    ));
    assert_eq!(saved["ok"], true, "{saved:?}");
    let row = &saved["result"];
    assert_eq!(row["isolation"], "rift", "{row:?}");
    assert_eq!(row["isolation_default"], "worktree", "{row:?}");
    assert_eq!(row["isolation_effective"], "rift", "{row:?}");
    assert_eq!(state.project_at(0).isolation, Some(Isolation::Rift));
}

/// The setter fails fast on both ways of naming nothing: a project this
/// bridge does not hold, and a call that names no isolation at all — silence
/// is not the same as the explicit null that clears an override.
#[test]
fn project_set_isolation_refuses_an_unknown_project_and_an_unnamed_choice() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());

    let unknown = state.handle(req(
        "project.set_isolation",
        json!({ "project_id": "proj-nowhere", "isolation": null }),
    ));
    assert_eq!(unknown["ok"], false, "{unknown:?}");
    assert_eq!(
        unknown["error"].as_str().unwrap(),
        "unknown project: proj-nowhere"
    );

    let project_id = state.project_at(0).id.clone();
    let unnamed = state.handle(req(
        "project.set_isolation",
        json!({ "project_id": project_id }),
    ));
    assert_eq!(unnamed["ok"], false, "{unnamed:?}");
    assert_eq!(
        unnamed["error"].as_str().unwrap(),
        "missing required param: isolation"
    );
}

/// Every summary the conversation of `run_id` carries, whoever wrote it:
/// a Task's implementation talks on the Task's thread and a branch's
/// agent talks on its own, and a fallback note is legible on either.
fn conversation_summaries(state: &AppState, run_id: &str) -> Vec<String> {
    let thread = match state.runs[run_id]
        .run
        .plan_id
        .as_ref()
        .and_then(|task_id| state.plans.get(&task_id.0))
    {
        Some(task) => task.agents.sole_thread(),
        None => {
            &state.runs[run_id]
                .agents
                .primary()
                .expect("the run has an agent to talk to")
                .thread
        }
    };
    thread
        .items
        .iter()
        .filter_map(|item| match item {
            crate::thread::ThreadItem::Event(event) => event.summary.clone(),
            crate::thread::ThreadItem::Message(_) => None,
        })
        .collect()
}

/// The environment can change under a setting that was accepted when it was
/// true. A create never fails for it: the checkout is made the way every
/// volume can, and the conversation says so in the volume's own words, so
/// nobody is left wondering why the clone they chose is a worktree.
#[test]
fn a_create_that_cannot_clone_falls_back_and_says_so_on_the_conversation() {
    let (dir, repo) = init_repo();
    let mut state = state_on_an_unclonable_project(dir.path(), &repo);
    state.isolation = Isolation::Rift;
    let project_id = state.project_at(0).id.clone();

    let dispatched = state.handle(req(
        "branch.dispatch",
        json!({
            "project_id": project_id,
            "instruction": "Add a health endpoint",
        }),
    ));
    assert_eq!(dispatched["ok"], true, "{dispatched:?}");
    let run_id = dispatched["result"]["run_id"].as_str().unwrap().to_string();

    let checkout = state.runs[&run_id].worktree.path.clone();
    assert_eq!(
        Isolation::of(&checkout),
        Some(Isolation::Worktree),
        "the create fell back to the isolation this volume can make"
    );
    let note = conversation_summaries(&state, &run_id)
        .into_iter()
        .find(|summary| summary.starts_with("Created a git worktree: "))
        .unwrap_or_else(|| {
            panic!(
                "the fallback is on the conversation: {:?}",
                conversation_summaries(&state, &run_id)
            )
        });
    assert!(
        note.starts_with("Created a git worktree: Rift isolation is unavailable here — ")
            && note.contains("linked worktree"),
        "the note carries the volume's own sentence: {note}"
    );
}

/// Both isolation backends publish the branch and work through the board.
fn assert_run_stat_on_board(state: &mut AppState, run_id: &str) {
    // `board.list` reads published snapshots (1db9b5ea8). This fixture seeds
    // its run directly, so explicitly run the observation producer first.
    state.board_list();
    state.publish_snapshot_projection();
    let board = state.handle(req("board.list", json!({})));
    let row = board["result"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["run_id"] == json!(run_id))
        .unwrap_or_else(|| panic!("the run is on the feed: {board:?}"));
    assert_eq!(
        row["stat"]["branch"], row["branch"],
        "the feed reads the checkout's own branch: {row:?}"
    );
    assert!(
        row["stat"]["files_changed"].as_u64().unwrap() >= 2,
        "the feed counts the checkout's work: {row:?}"
    );
}

/// The whole feature, end to end, on a volume that clones: the account
/// chooses cloning, the run that follows lives in a clone of the project
/// rather than a linked worktree, every surface that reads its work still
/// reads it, and Done refuses to remove the clone.
///
/// This only runs where the installed Rift backend can materialize a clone.
/// The linked-worktree test below covers board stats when Rift is unavailable.
#[test]
fn a_run_dispatched_under_cloning_lives_in_a_clone_and_finish_refuses_it() {
    let (dir, repo) = init_repo();
    if !crate::isolation::probe::rift_or_skip(dir.path()) {
        return;
    }
    let mut state = qa_state(&repo, dir.path());
    let chosen = state.handle(req("settings.set", json!({ "isolation": "rift" })));
    assert_eq!(chosen["ok"], true, "{chosen:?}");

    let (_, run_id) = planned_run_in_review(&mut state, "clone the project to work in it");
    let checkout = state.runs[&run_id].worktree.path.clone();
    assert_eq!(
        Isolation::of(&checkout),
        Some(Isolation::Rift),
        "the chosen isolation is what the run got: {checkout:?}"
    );
    assert!(
        conversation_summaries(&state, &run_id)
            .iter()
            .all(|summary| !summary.starts_with("Created a git worktree: ")),
        "a clone that was made announces no fallback"
    );

    let diff = state.handle(req("run.diff", json!({ "run_id": run_id })));
    let files: Vec<String> = diff["result"]["files"]
        .as_array()
        .unwrap_or_else(|| panic!("the clone's work is reviewable: {diff:?}"))
        .iter()
        .map(|file| file["path"].as_str().unwrap().to_string())
        .collect();
    assert!(
        files.contains(&"result-first-half.txt".to_string())
            && files.contains(&"result-second-half.txt".to_string()),
        "{files:?}"
    );

    assert_run_stat_on_board(&mut state, &run_id);

    // A run's checkout is a legacy record: Done adopts it rather than owning
    // it, and ownership is read before anything else, so Done refuses it as
    // not Build's to remove whatever its isolation, before asking where the
    // work went.
    let finished = state.handle(req(
        "branch.finish",
        json!({
            "project_id": state.project_of(&run_id).unwrap(),
            "branch": state.runs[&run_id].worktree.branch(),
            "action": "merge",
        }),
    ));
    assert_eq!(finished["ok"], false, "{finished:?}");
    assert_eq!(finished["error_code"], "conflict", "{finished:?}");
    assert_eq!(
        finished["error"],
        "Build cannot remove an adopted checkout. Only workspaces Build created can be deleted.",
        "{finished:?}"
    );
    assert!(
        checkout.join("result-first-half.txt").exists()
            && checkout.join("result-second-half.txt").exists(),
        "a refused Done retains the clone and its work"
    );
}

/// The same board stat and finish refusal for a linked worktree, which every
/// volume can make: the clone test skips wherever Rift is unavailable, and
/// this one keeps both contracts measured there.
#[test]
fn a_run_in_a_worktree_is_refused_by_done_as_an_adopted_checkout() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "work in a linked worktree");
    let checkout = state.runs[&run_id].worktree.path.clone();
    assert_eq!(
        Isolation::of(&checkout),
        Some(Isolation::Worktree),
        "{checkout:?}"
    );

    assert_run_stat_on_board(&mut state, &run_id);

    let finished = state.handle(req(
        "branch.finish",
        json!({
            "project_id": state.project_of(&run_id).unwrap(),
            "branch": state.runs[&run_id].worktree.branch(),
            "action": "merge",
        }),
    ));
    assert_eq!(finished["ok"], false, "{finished:?}");
    assert_eq!(finished["error_code"], "conflict", "{finished:?}");
    assert_eq!(
        finished["error"],
        "Build cannot remove an adopted checkout. Only workspaces Build created can be deleted.",
        "{finished:?}"
    );
    assert!(
        checkout.join("result-first-half.txt").exists()
            && checkout.join("result-second-half.txt").exists(),
        "a refused Done retains the worktree and its work"
    );
}

#[test]
fn project_list_and_detail_inherit_environment_isolation_before_first_workspace() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    state.isolation = Isolation::Rift;
    let environment_id = state.project_at(0).environment_id.clone();
    state.projects.restore_environments(
        &json!({"environments":[{"id":environment_id,"isolation":"worktree"}]}),
    );
    state.project_at_mut(0).isolation = None;
    let project = state.project_at(0);
    assert_eq!(state.project_json(project)["isolation_default"], "worktree");
    let rows = state.project_list_rows();
    assert_eq!(rows[0].isolation_default, Isolation::Worktree);
    assert_eq!(rows[0].render()["isolation_effective"], "worktree");
}

#[test]
fn project_override_does_not_change_environment_default() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let environment_id = state.project_at(0).environment_id.clone();
    state
        .projects
        .restore_environments(&json!({"environments":[{"id":environment_id,"isolation":"rift"}]}));
    let project_id = state.project_at(0).id.clone();
    let saved = state.handle(req(
        "project.set_isolation",
        json!({"project_id":project_id,"isolation":"worktree"}),
    ));
    assert_eq!(saved["ok"], true, "{saved}");
    assert_eq!(
        state
            .projects
            .environment(&environment_id)
            .unwrap()
            .isolation,
        Some(Isolation::Rift)
    );
    assert_eq!(saved["result"]["isolation_default"], "rift");
    assert_eq!(saved["result"]["isolation_effective"], "worktree");
}
