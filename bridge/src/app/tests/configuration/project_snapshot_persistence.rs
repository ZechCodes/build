use super::*;

#[test]
fn default_projects_dir_is_inside_the_fixture_state_root() {
    let (directory, repository) = init_repo();
    let mut state = qa_state(&repository, directory.path());
    let projects_dir = state.state_root.join("projects");

    assert_eq!(state.projects_dir, projects_dir);
    state
        .settings_set(&json!({ "projects_dir": state.projects_dir }))
        .unwrap();
    assert!(projects_dir.is_dir());
}

fn configured_project(root: &Path, repository: &Path) -> AppState {
    let mut state = qa_state(repository, root)
        .with_config(root.join("config.json"))
        .unwrap();
    let config = state.config_value(&state.projects_dir, state.default_harness, state.isolation);
    state.persist_config(&config).unwrap();
    state.initialize_snapshot_projection();
    state
}

fn assert_committed_after_later_success(state: &mut AppState, before: &Value) {
    state.config_persist_failure = None;
    state
        .settings_set(&json!({"projects_dir": state.projects_dir}))
        .unwrap();
    // Repository availability reflects the actual Git initialization even
    // when its config commit fails; compare the durable project fields.
    let durable_rows = |mut rows: Value| {
        for project in rows["projects"].as_array_mut().unwrap() {
            project
                .as_object_mut()
                .unwrap()
                .remove("isolation_available");
        }
        rows
    };
    let expected = durable_rows(before.clone());
    assert_eq!(durable_rows(state.project_list()), expected);
    assert_eq!(
        durable_rows(
            state
                .read_view
                .load()
                .get("project.list", "")
                .unwrap()
                .into_owned()
        ),
        expected
    );
    let config: Value =
        serde_json::from_slice(&std::fs::read(state.config_path.as_ref().unwrap()).unwrap())
            .unwrap();
    assert_eq!(
        config["projects"][0]["sources"].as_array().unwrap().len(),
        before["projects"][0]["sources"].as_array().unwrap().len()
    );
}

#[test]
fn failed_project_configuration_edits_never_reappear_after_later_success() {
    let (directory, repository) = init_repo();
    let second = init_repo_named(directory.path(), "second");
    let mut state = configured_project(directory.path(), &repository);
    let id = state.project_at(0).id.clone();
    state
        .append_project_sources(
            &id,
            vec![crate::app::projects::ProjectSource::added(
                "source-2".into(),
                "Second".into(),
                "second".into(),
                second,
                true,
                "main".into(),
            )],
            vec![],
        )
        .unwrap();
    let before = state.project_list();
    for failure in [ConfigPersistStep::Write, ConfigPersistStep::Rename] {
        for (method, change) in [
            ("project.remove_source", json!({"source_id": "source-2"})),
            (
                "project.update_source",
                json!({"source_id": "source-2", "name": "Unsaved label"}),
            ),
            (
                "project.update_source",
                json!({"source_id": "source-2", "sync_base": false}),
            ),
            ("project.set_isolation", json!({"isolation": "worktree"})),
        ] {
            let mut params = change;
            params["project_id"] = json!(id);
            state.config_persist_failure = Some(failure);
            let response = state.handle(req(method, params));
            assert_eq!(
                response["ok"], false,
                "{method} acknowledged failed save: {response}"
            );
            assert_committed_after_later_success(&mut state, &before);
        }
    }
}

#[test]
fn task_stall_thresholds_are_validated_per_project_and_survive_restart() {
    let (directory, repository) = init_repo();
    let second = init_repo_named(directory.path(), "another");
    let mut state = configured_project(directory.path(), &repository);
    let id = state.project_at(0).id.clone();
    let other_id = state.add_project(second, "main".to_string());
    let defaults = json!({"in_progress_secs": 7200, "in_review_secs": 86_400});
    let expected = json!({"in_progress_secs": 3600, "in_review_secs": 86_400});
    let thresholds = |app: &AppState, id: &str| {
        app.project_list()["projects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|project| project["project_id"] == id)
            .unwrap()["task_stall_thresholds"]
            .clone()
    };
    assert_eq!(thresholds(&state, &id), defaults);
    for invalid in [
        json!(0),
        json!(-1),
        json!(1.5),
        json!(9_007_199_254_740_992_u64),
    ] {
        let response = state.handle(req(
            "project.set_task_stall_thresholds",
            json!({"project_id": id, "in_review_secs": invalid}),
        ));
        assert_eq!(response["error_code"], "invalid_params", "{response}");
    }
    let response = state.handle(req(
        "project.set_task_stall_thresholds",
        json!({"project_id": id, "in_progress_secs": 3600}),
    ));
    assert_eq!(
        response["result"]["task_stall_thresholds"], expected,
        "{response}"
    );
    let snapshot = state
        .read_view
        .load()
        .get("project.list", "")
        .unwrap()
        .into_owned();
    assert_eq!(snapshot["projects"][0]["task_stall_thresholds"], expected);
    assert_eq!(thresholds(&state, &other_id), defaults);

    let config = directory.path().join("config.json");
    drop(state);
    let reloaded = configured_project(directory.path(), &repository);
    assert_eq!(reloaded.config_path.as_deref(), Some(config.as_path()));
    assert_eq!(thresholds(&reloaded, &id), expected);
    assert_eq!(thresholds(&reloaded, &other_id), defaults);
}

#[test]
fn failed_append_restores_source_ids_and_removes_only_owned_checkouts() {
    for failure in [ConfigPersistStep::Write, ConfigPersistStep::Rename] {
        let (directory, repository) = init_repo();
        let mut state = configured_project(directory.path(), &repository);
        let id = state.project_at(0).id.clone();
        let before = state.project_list();
        let next = state.project_at(0).next_source;
        let owned = directory.path().join("owned");
        let user = directory.path().join("user");
        std::fs::create_dir_all(&owned).unwrap();
        std::fs::create_dir_all(&user).unwrap();
        let added = [owned.clone(), user.clone()]
            .into_iter()
            .enumerate()
            .map(|(index, path)| {
                crate::app::projects::ProjectSource::added(
                    format!("source-{}", index + 2),
                    format!("Extra {index}"),
                    format!("extra-{index}"),
                    path,
                    false,
                    "main".into(),
                )
            })
            .collect();
        state.config_persist_failure = Some(failure);
        assert!(state
            .append_project_sources(&id, added, vec![owned.clone()])
            .is_err());
        assert!(!owned.exists());
        assert!(user.exists());
        assert_eq!(state.project_at(0).next_source, next);
        assert_committed_after_later_success(&mut state, &before);
    }
}

#[test]
fn failed_git_initialization_keeps_actual_git_but_not_unsaved_project_fields() {
    crate::git_fixture::environment::isolated_git_test!();
    for failure in [ConfigPersistStep::Write, ConfigPersistStep::Rename] {
        let directory = tempfile::tempdir().unwrap();
        let repository = directory.path().join("plain");
        std::fs::create_dir(&repository).unwrap();
        let mut state = configured_project(directory.path(), &repository);
        let id = state.project_at(0).id.clone();
        let before = state.project_list();
        state.config_persist_failure = Some(failure);
        let response = state.handle(req("project.init_git", json!({"project_id": id})));
        assert_eq!(response["ok"], false, "{response}");
        assert!(repository.join(".git").exists());
        assert!(!state.project_at(0).is_git);
        assert!(!state.project_at(0).sources[0].is_git);
        assert_committed_after_later_success(&mut state, &before);
    }
}

#[test]
fn deleting_project_removes_its_cached_watched_tasks_from_snapshot() {
    let (directory, repository) = init_repo();
    let mut state = configured_project(directory.path(), &repository);
    let id = state.project_at(0).id.clone();
    state.install_snapshot_watched_task(
        &id,
        "task-observed",
        Some(json!({"task_id": "task-observed", "project_id": id})),
    );
    assert_eq!(state.snapshot_watched_task_rows().len(), 1);
    let response = state.handle(req(
        "project.delete",
        json!({"project_id": id, "confirm": true}),
    ));
    assert_eq!(response["ok"], true, "{response}");
    assert!(state.snapshot_watched_task_rows().is_empty());
}

#[test]
fn cold_project_registration_keeps_owned_observation_before_publication() {
    let (directory, repository) = init_repo();
    let remote = "https://example.invalid/prospective-observation.git";
    git2::Repository::open(&repository)
        .unwrap()
        .remote("origin", remote)
        .unwrap();
    let mut state = crate::app::tests::project_agent::rooted(directory.path());
    assert!(!state.snapshot_projection_initialized());
    let opened = state.handle(req(
        "project.create",
        open_folder(json!({"path":repository})),
    ));
    assert_eq!(opened["ok"], true, "{opened}");
    let id = opened["result"]["project_id"].as_str().unwrap();
    assert!(
        state.has_current_project_snapshot_observation(state.project_for(id).unwrap()),
        "registration must keep the facts collected before candidate publication"
    );
    state.warm_snapshot_observations_for_test();
    state.publish_all_snapshot_projection();
    let view = state.read_view.load();
    let rows = view.get("project.list", "").unwrap();
    assert_eq!(rows["projects"][0]["project_id"], id);
    assert_eq!(rows["projects"][0]["remote"], remote);
}

#[test]
fn spaces_assignment_is_durable_and_conditional() {
    let (directory, repository) = init_repo();
    let mut state = configured_project(directory.path(), &repository);
    let id = state.project_at(0).id.clone();
    let private = "591a5536-bcab-4444-81d2-6ebeb96b462e";
    let assign = json!({"project_id":id,"space_id":private});
    let saved = state.handle(req("project.set_space", assign));
    assert_eq!(saved["result"]["space_id"], private, "{saved}");
    let stale = json!({"project_id":id,"space_id":"default","if_space_id":"default"});
    state.handle(req("project.set_space", stale));
    assert_eq!(state.project_list()["projects"][0]["space_id"], private);
    state.config_persist_failure = Some(ConfigPersistStep::Rename);
    let failed = state.handle(req(
        "project.set_space",
        json!({"project_id":id,"space_id":"default"}),
    ));
    assert_eq!(failed["ok"], false);
    assert_eq!(state.project_list()["projects"][0]["space_id"], private);
    drop(state);
    let state = configured_project(directory.path(), &repository);
    assert_eq!(state.project_list()["projects"][0]["space_id"], private);
}

#[test]
fn spaces_direct_creation_publishes_the_assignment_with_the_first_project_row() {
    let (directory, repository) = init_repo();
    let mut state = crate::app::tests::project_agent::rooted(directory.path());
    let private = uuid::Uuid::new_v4().to_string();
    let mut params = open_folder(json!({"path":repository}));
    params["space_id"] = json!(private);
    let opened = state.handle(req("project.create", params));
    assert_eq!(opened["result"]["space_id"], private, "{opened}");
    assert_eq!(state.project_list()["projects"][0]["space_id"], private);
}
