use super::*;

fn submit(f: &Fixture, method: &str, params: Value, id: &str) -> Result<MutationRecord, ApiError> {
    admit(
        &f.state,
        method,
        params,
        WriteMetadata {
            operation_id: id.into(),
            after: None,
        },
    )
}

fn environment_params(source: Value) -> Value {
    json!({"name":"New environment","sources":[source],"project":{"name":"First project"}})
}

fn successful_project_only(f: &Fixture, id: &str) -> MutationRecord {
    let record = f.record(id);
    assert_eq!(record.state, "succeeded", "{record:?}");
    assert!(record.execution.get("workspace").is_none());
    let result = &record.outcome.as_ref().unwrap()["result"];
    assert!(result.get("workspace").is_none(), "{result}");
    assert_eq!(
        result["project"]["project_id"],
        record.execution["project_id"]
    );
    let steps = record.execution["steps"].as_array().unwrap();
    let last = if result.get("conversation").is_some() {
        "agent"
    } else {
        "project"
    };
    assert_eq!(steps.last().unwrap()["step"], last);
    assert_eq!(record.execution["effect_step"], last);
    assert!(steps.iter().all(|s| s["state"] == "done"));
    assert!(f.state.lock().unwrap().workspaces.list(None).is_empty());
    assert!(f.store.writer().pending_creations().unwrap().is_empty());
    record
}

#[test]
fn project_only_replays_the_same_result_without_a_workspace_checkout_or_branch() {
    use super::settlement::git;

    let (f, repo, existing) = super::review_followup::git_fixture(false);
    let environment_id = f
        .state
        .lock()
        .unwrap()
        .projects
        .get(&existing)
        .unwrap()
        .environment_id
        .clone();
    let refs = || {
        git(
            &repo,
            &["for-each-ref", "--format=%(refname)", "refs/heads/"],
        )
    };
    let worktrees = || git(&repo, &["worktree", "list", "--porcelain"]);
    let prior_refs = refs();
    let prior_worktrees = worktrees();
    let method = "environment.create_project";
    let id = operation(1059100);
    let params = json!({"environment_id":environment_id,"name":"Project only"});
    submit(&f, method, params.clone(), &id).unwrap();
    f.run(&id);
    let first = successful_project_only(&f, &id);
    let replay = submit(&f, method, params.clone(), &id).unwrap();
    assert_eq!(replay.outcome, first.outcome);
    let mut different_intent = params;
    different_intent["workspace"] = json!({});
    assert_eq!(
        submit(&f, method, different_intent, &id)
            .unwrap_err()
            .code(),
        "conflict"
    );
    f.run(&id);
    assert_eq!(f.state.lock().unwrap().projects.len(), 3);
    assert_eq!(refs(), prior_refs);
    assert_eq!(worktrees(), prior_worktrees);
}

#[test]
fn project_only_recovers_after_environment_or_project_publication() {
    for (n, boundary) in [Boundary::EnvironmentPersisted, Boundary::ProjectPersisted]
        .into_iter()
        .enumerate()
    {
        let f = Fixture::new();
        let id = operation(1059101 + n as u128);
        let mut params = environment_params(json!({"path":f._root.path().join("home")}));
        params["project"]["project_agent"] =
            json!({"provider":"codex_app_server","model":"gpt-6-sol","effort":"high"});
        let accepted = submit(&f, "environment.create", params.clone(), &id).unwrap();
        let observer = observe_boundary(move |at| {
            if at == boundary {
                std::panic::panic_any(SimulatedCrash);
            }
        });
        let crash = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f.run(&id)));
        drop(observer);
        assert!(crash.unwrap_err().is::<SimulatedCrash>());
        let f = f.reopen();
        f.store.writer().recover_mutations().unwrap();
        if boundary == Boundary::ProjectPersisted {
            // Startup restores claims before the worker resumes. An immediate
            // open on a second client must also honor the original request.
            recovery::restore(&f.state, &f.store.writer(), f.record(&id)).unwrap();
            f.state
                .lock()
                .unwrap()
                .project_ensure_conversation(&json!({"project_id":"proj-2"}))
                .unwrap();
        }
        f.run(&id);
        let recovered = successful_project_only(&f, &id);
        assert_eq!(
            recovered.execution["project_key"],
            accepted.execution["project_key"]
        );
        let result = &recovered.outcome.as_ref().unwrap()["result"];
        assert_eq!(
            result["environment"]["environment_id"],
            accepted.execution["environment_id"]
        );
        assert_project_agent(&f, result, &params["project"]["project_agent"]);
        assert_eq!(
            submit(&f, "environment.create", params, &id)
                .unwrap()
                .outcome,
            recovered.outcome
        );
        let app = f.state.lock().unwrap();
        assert_eq!(app.projects.environments().count(), 2);
        assert_eq!(app.projects.len(), 2);
        assert_eq!(app.runs.len(), 1);
    }
}

#[test]
fn project_only_clone_failure_unwinds_without_publishing_an_environment_or_project() {
    let f = Fixture::new();
    let config = f._root.path().join("config.json");
    let before = std::fs::read(&config).unwrap();
    let id = operation(1059103);
    let params = environment_params(json!({"remote":"https://127.0.0.1:1/absent.git"}));
    let accepted = submit(&f, "environment.create", params, &id).unwrap();
    f.run(&id);
    let record = f.record(&id);
    assert_eq!(record.state, "failed", "{record:?}");
    let outcome = record.outcome.unwrap();
    assert_eq!(outcome["effect"], "unapplied");
    assert_eq!(outcome["error"]["details"]["creation"]["step"], "sources");
    assert!(!std::path::Path::new(accepted.execution["source_root"].as_str().unwrap()).exists());
    assert_eq!(std::fs::read(&config).unwrap(), before);
    assert!(f.store.writer().pending_creations().unwrap().is_empty());
    assert!(f.state.lock().unwrap().workspaces.list(None).is_empty());
}

#[test]
fn project_only_skips_workspace_preflight() {
    let f = Fixture::new();
    std::fs::write(
        f._root.path().join("home/.rift"),
        b"01MASHH8EVVDPS7916JCPBZS4G\n",
    )
    .unwrap();
    f.state.lock().unwrap().isolation = crate::isolation::Isolation::Rift;
    let id = operation(1059104);
    let params = json!({"environment_id":"env-1","name":"Project only","project_agent":{}});
    submit(&f, "environment.create_project", params, &id).unwrap();
    f.run(&id);
    let record = successful_project_only(&f, &id);
    assert!(record.outcome.unwrap()["result"]["conversation"]["pinned_agent_id"].is_string());
}

#[test]
fn discarded_project_only_attempt_keeps_sources_and_replays_its_terminal_outcome() {
    let f = Fixture::new();
    let source = f._root.path().join("home");
    let id = operation(1059105);
    let params = environment_params(json!({"path":source}));
    submit(&f, "environment.create", params.clone(), &id).unwrap();
    f.run(&id);
    let created = successful_project_only(&f, &id);
    let project_id = &created.execution["project_id"];
    let environment_id = &created.execution["environment_id"];
    {
        let mut app = f.state.lock().unwrap();
        let project = json!({"project_id":project_id,"creation_operation_id":id});
        let environment = json!({"environment_id":environment_id,"creation_operation_id":id});
        assert!(app
            .environment_discard_unused(&environment)
            .unwrap_err()
            .contains("projects"));
        app.project_discard_unused(&project).unwrap();
        app.environment_discard_unused(&environment).unwrap();
    }
    let f = f.reopen();
    let replay = submit(&f, "environment.create", params, &id).unwrap();
    assert_eq!(replay.outcome, created.outcome);
    f.run(&id);
    let app = f.state.lock().unwrap();
    assert_eq!(app.projects.len(), 1);
    assert_eq!(app.projects.environments().count(), 1);
    assert_eq!(std::fs::read(source.join("source")).unwrap(), b"kept");
}

#[test]
fn project_agent_save_survives_restart_before_its_checkpoint_without_launching() {
    let f = Fixture::new();
    let id = operation(1059106);
    let params = json!({"environment_id":"env-1","name":"Project and agent","project_agent":{"provider":"codex","model":"gpt-5","effort":"high"},"workspace":{}});
    submit(&f, "environment.create_project", params, &id).unwrap();
    let observer = observe_boundary(|at| {
        if at == Boundary::AgentPersisted {
            std::panic::panic_any(SimulatedCrash);
        }
    });
    let crash = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f.run(&id)));
    drop(observer);
    assert!(crash.unwrap_err().is::<SimulatedCrash>());
    let (owner, pin) = {
        let app = f.state.lock().unwrap();
        assert!(app.workspaces.list(None).is_empty());
        let owner = app.project_conversation_run("proj-2").unwrap();
        let pin = app.project_pin(&owner).unwrap().to_owned();
        (owner, pin)
    };
    let f = f.reopen();
    f.store.writer().recover_mutations().unwrap();
    f.run(&id);
    let record = f.record(&id);
    assert_eq!(record.state, "succeeded", "{record:?}");
    let result = &record.outcome.as_ref().unwrap()["result"];
    let conversation = &result["conversation"];
    assert_eq!(conversation["run_id"], owner);
    assert_eq!(conversation["entity_id"], owner);
    assert_eq!(conversation["project_id"], "proj-2");
    assert_eq!(conversation["pinned_agent_id"], pin);
    assert_eq!(conversation["agents"].as_array().unwrap().len(), 1);
    assert!(result["workspace"]["workspace_id"].is_string());
    assert_idle_project_agent(&f, &owner, &pin);
}

fn assert_idle_project_agent(f: &Fixture, owner: &str, pin: &str) {
    let app = f.state.lock().unwrap();
    assert_eq!(app.runs.len(), 1);
    let agent = app.runs[owner].agents.primary().unwrap();
    assert_eq!(agent.id, pin);
    assert!(agent.name.is_none());
    assert_eq!(
        app.agent_name(owner, pin).as_deref(),
        Some("Project and agent Builder")
    );
    assert_eq!(agent.choice.provider, crate::models::AgentProvider::Codex);
    assert_eq!(agent.choice.model.as_deref(), Some("gpt-5"));
    assert_eq!(agent.choice.effort.as_deref(), Some("high"));
    assert_eq!(agent.state, crate::agent::AgentLifecycle::Idle);
    assert_eq!(agent.level(), crate::alert::AttentionLevel::Messages);
    assert!(agent.thread.is_empty());
    assert!(agent.last_context_tokens.is_none());
    assert!(app.session_registry.projection_agent_owners().is_empty());
    assert!(app.delivery_queue.queued().next().is_none());
}

#[test]
fn project_agent_failure_keeps_the_project_for_conversation_retry() {
    let f = Fixture::new();
    let id = operation(1059107);
    let choice = json!({"provider":"codex","model":"gpt-5","effort":"high"});
    let params = json!({"environment_id":"env-1","name":"Project and agent","project_agent":choice,"workspace":{}});
    let accepted = submit(&f, "environment.create_project", params, &id).unwrap();
    // Block only this project's scratch directory. Its parent must remain traversable.
    let scratch = crate::app::projects::scratch_dir(
        &f.state.lock().unwrap().state_root,
        accepted.execution["project_key"].as_str().unwrap(),
    );
    std::fs::create_dir_all(scratch.parent().unwrap()).unwrap();
    std::fs::write(&scratch, b"not a directory").unwrap();
    f.run(&id);
    let record = f.record(&id);
    assert_eq!(record.state, "failed", "{record:?}");
    let outcome = record.outcome.unwrap();
    assert_eq!(outcome["effect"], "partial");
    assert_eq!(outcome["error"]["details"]["creation"]["step"], "agent");
    assert_eq!(
        outcome["error"]["details"]["project"]["project_id"],
        "proj-2"
    );
    assert!(record.execution.get("workspace").is_none());
    std::fs::remove_file(scratch).unwrap();
    let mut app = f.state.lock().unwrap();
    let mut params = choice;
    params["project_id"] = json!("proj-2");
    let conversation = app.project_ensure_conversation(&params).unwrap();
    assert_eq!(
        app.project_ensure_conversation(&params).unwrap(),
        conversation
    );
    assert!(app.workspaces.list(None).is_empty());
    let owner = conversation["entity_id"].as_str().unwrap();
    let pin = app.project_pin(owner).unwrap().to_owned();
    assert!(app.runs[owner]
        .agents
        .primary()
        .unwrap()
        .creation_id
        .is_none());
    drop(app);
    assert_idle_project_agent(&f, owner, &pin);
    let workspace = operation(1059111);
    let params = json!({"project_id":"proj-2","continues":id});
    submit(&f, "workspace.create", params, &workspace).unwrap();
    f.run(&workspace);
    assert_eq!(f.record(&workspace).state, "succeeded");
}

#[test]
fn invalid_project_agent_choice_refuses_before_publishing_anything() {
    let f = Fixture::new();
    let id = operation(1059110);
    let mut params = environment_params(json!({"path":f._root.path().join("home")}));
    params["project"]["project_agent"] = json!({"provider":"unknown-provider"});
    let error = submit(&f, "environment.create", params, &id).unwrap_err();
    assert_eq!(error.code(), "invalid_params");
    assert!(error.message().contains("unknown agent provider"));
    assert!(f.store.writer().pending_creations().unwrap().is_empty());
    let app = f.state.lock().unwrap();
    assert_eq!(app.projects.len(), 1);
    assert_eq!(app.projects.environments().count(), 1);
    assert!(app.runs.is_empty());
}

#[test]
fn project_discard_retires_only_the_automatic_untouched_conversation() {
    for (n, use_agent) in [false, true].into_iter().enumerate() {
        let f = Fixture::new();
        let id = operation(1059108 + n as u128);
        let params = json!({"environment_id":"env-1","name":"Project and agent","project_agent":{},"workspace":{}});
        submit(&f, "environment.create_project", params, &id).unwrap();
        std::fs::remove_dir_all(f._root.path().join("home")).unwrap();
        f.run(&id);
        let record = f.record(&id);
        assert_eq!(record.state, "failed", "{record:?}");
        assert_eq!(
            record.outcome.as_ref().unwrap()["error"]["details"]["creation"]["step"],
            "workspace"
        );
        let owner = record.execution["conversation"]["run_id"].as_str().unwrap();
        std::fs::create_dir(f._root.path().join("home")).unwrap();
        let f = f.reopen();
        let params = json!({"project_id":"proj-2","creation_operation_id":id});
        let mut app = f.state.lock().unwrap();
        assert_eq!(
            app.project_conversation_run("proj-2").as_deref(),
            Some(owner)
        );
        if use_agent {
            app.runs
                .get_mut(owner)
                .unwrap()
                .agents
                .primary_mut()
                .unwrap()
                .name = Some("Used agent".into());
            assert!(app
                .project_discard_unused(&params)
                .unwrap_err()
                .contains("agent"));
            assert!(app.projects.get("proj-2").is_some());
            assert!(app.runs.contains_key(owner));
        } else {
            let scratch = app.runs[owner].worktree.path.clone();
            app.project_discard_unused(&params).unwrap();
            assert!(app.projects.get("proj-2").is_none());
            assert!(!app.runs.contains_key(owner));
            assert!(!scratch.exists());
            assert!(f.store.load_all_run_rosters().unwrap().is_empty());
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn retired_project_model_is_refused_before_creation_or_conversation_retry() {
    let f = Fixture::new();
    let readings =
        crate::harness::installed::Readings::with_creation_fixtures(f._root.path(), true, false);
    readings.publish_dynamic_offer(
        serde_json::from_value(json!({
            "id":"opencode", "label":"OpenCode", "discovery":{"state":"ready"},
            "complete":true, "providers":[]
        }))
        .unwrap(),
    );
    f.state.lock().unwrap().cli_readings = readings;
    let choice = json!({"provider":"opencode","model":"fixture/retired"});
    let params = json!({"environment_id":"env-1","name":"Release","project_agent":choice});
    let error = submit(
        &f,
        "environment.create_project",
        params,
        &operation(1059112),
    )
    .unwrap_err();
    assert!(
        error.message().contains("selected model is missing"),
        "{error:?}"
    );
    assert!(f.store.writer().pending_creations().unwrap().is_empty());
    let mut app = f.state.lock().unwrap();
    let mut retry = choice;
    retry["project_id"] = json!("proj-1");
    let error = app.project_ensure_conversation(&retry).unwrap_err();
    assert!(error.contains("selected model is missing"), "{error}");
    assert_eq!(app.projects.len(), 1);
    assert!(app.runs.is_empty());
}

fn assert_project_agent(f: &Fixture, result: &Value, choice: &Value) {
    let app = f.state.lock().unwrap();
    let conversation = &result["conversation"];
    let owner = app
        .project_conversation_run(result["project"]["project_id"].as_str().unwrap())
        .unwrap();
    let agent = app.runs[&owner].agents.primary().unwrap();
    assert_eq!(conversation["entity_id"], owner);
    assert_eq!(conversation["pinned_agent_id"], agent.id);
    assert_eq!(json!(agent.choice), *choice);
    let agents = conversation["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["id"], agent.id);
    for key in ["provider", "model", "effort"] {
        assert_eq!(agents[0][key], choice[key].as_str().unwrap_or_default());
    }
}

// The Chromium fixture reads the temporary source, sends the wizard request
// unmodified, then opens the project from the returned durable result.
#[test]
fn project_agent_browser_probe() {
    if std::env::var_os("BUILD_TEST_PROJECT_WIZARD").is_none() {
        return;
    }
    let f = Fixture::new();
    let home = f._root.path().join("home");
    let listing = f.state.lock().unwrap().environment_list();
    println!(
        "{}",
        json!({"home":home,"environments":listing["environments"]})
    );
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    let request: Value = serde_json::from_str(&line).unwrap();
    let id = request["operation_id"].as_str().unwrap();
    let params = &request["params"];
    let method = request["method"].as_str().unwrap();
    let project = match method {
        "environment.create_project" => params,
        "environment.create" => {
            assert_eq!(params["sources"], json!([{"path":home,"name":"home"}]));
            &params["project"]
        }
        _ => panic!("unexpected wizard method {method}"),
    };
    assert!(project.get("added_sources").is_none());
    assert!(project.get("workspace").is_none());
    submit(&f, method, params.clone(), id).unwrap();
    f.run(id);
    let outcome = successful_project_only(&f, id).outcome.unwrap();
    assert_project_agent(&f, &outcome["result"], &project["project_agent"]);
    println!("{outcome}");
}

#[test]
fn project_creation_refuses_a_model_the_installed_cli_cannot_run() {
    use crate::harness::installed::{CliProbe, CliReading, Readings};

    struct OldClaude;
    impl CliProbe for OldClaude {
        fn read(&self, _: &str) -> CliReading {
            CliReading {
                version: Some(semver::Version::new(2, 1, 280)),
                listed: None,
            }
        }
    }
    let f = Fixture::new();
    f.state.lock().unwrap().cli_readings = Readings::answering_inline(&OldClaude);
    let mut params = environment_params(json!({"path":f._root.path().join("home")}));
    params["project"]["project_agent"] =
        json!({"provider":"claude_adk","model":"claude-sonnet-5-5"});
    let error = submit(&f, "environment.create", params, &operation(1059113)).unwrap_err();
    assert!(error.message().contains("2.1.284"), "{error:?}");
    assert!(f.store.writer().pending_creations().unwrap().is_empty());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn restart_with_discovery_loading_preserves_the_admitted_project_choice() {
    use crate::harness::installed::Readings;

    let f = Fixture::new();
    let readings = Readings::with_creation_fixtures(f._root.path(), true, false);
    let choice = json!({"provider":"opencode","model":"fixture/fast","effort":"deep"});
    readings.publish_dynamic_offer(serde_json::from_value(json!({
        "id":"opencode", "label":"OpenCode", "discovery":{"state":"ready"}, "complete":true,
        "providers":[{"id":"fixture","label":"Fixture","auth":"not_required","availability":"available",
            "models":[{"id":"fixture/fast","label":"Fast","efforts":["deep"]}]}]
    })).unwrap());
    f.state.lock().unwrap().cli_readings = readings;
    let id = operation(1059114);
    let params = json!({"environment_id":"env-1","name":"Release","project_agent":choice});
    submit(&f, "environment.create_project", params, &id).unwrap();

    let f = f.reopen();
    f.state.lock().unwrap().cli_readings =
        Readings::with_creation_fixtures(f._root.path(), true, false);
    f.store.writer().recover_mutations().unwrap();
    f.run(&id);
    let outcome = successful_project_only(&f, &id).outcome.unwrap();
    assert_project_agent(&f, &outcome["result"], &choice);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn dynamic_harness_default_is_supported_while_discovery_is_incomplete() {
    let f = Fixture::new();
    let readings =
        crate::harness::installed::Readings::with_creation_fixtures(f._root.path(), true, false);
    readings.publish_dynamic_offer(
        serde_json::from_value(json!({
            "id":"opencode", "label":"OpenCode", "discovery":{"state":"ready"},
            "complete":false, "providers":[]
        }))
        .unwrap(),
    );
    f.state.lock().unwrap().cli_readings = readings;
    let id = operation(1059115);
    let choice = json!({"provider":"opencode"});
    let params = json!({"environment_id":"env-1","name":"Release","project_agent":choice});
    submit(&f, "environment.create_project", params, &id).unwrap();
    f.run(&id);
    let outcome = successful_project_only(&f, &id).outcome.unwrap();
    assert_project_agent(&f, &outcome["result"], &choice);
}

#[test]
fn opening_a_just_published_project_does_not_replace_its_requested_agent() {
    let f = Fixture::new();
    let id = operation(1059116);
    let choice = json!({"provider":"codex_app_server","model":"gpt-6-sol","effort":"high"});
    let params = json!({"environment_id":"env-1","name":"Release","project_agent":choice});
    submit(&f, "environment.create_project", params, &id).unwrap();
    let state = f.state.clone();
    let expected = choice.clone();
    let observer = observe_boundary(move |at| {
        if at == Boundary::ProjectPersisted {
            let mut app = state.lock().unwrap();
            let row = app.projects.get("proj-2").unwrap();
            let prepare_delivery = app.project_conversation_job(row).unwrap();
            let scratch = crate::app::projects::scratch_dir_for_project(&app.state_root, row);
            app.project_ensure_conversation(&json!({"project_id":"proj-2"}))
                .unwrap();
            drop(app);
            // Task delivery and custody prepare their first pin outside the lock.
            let detached = prepare_delivery(scratch);
            assert_eq!(json!(detached.agents.primary().unwrap().choice), expected);
        }
    });
    f.run(&id);
    drop(observer);
    let outcome = successful_project_only(&f, &id).outcome.unwrap();
    assert_project_agent(&f, &outcome["result"], &choice);
    let app = f.state.lock().unwrap();
    let owner = outcome["result"]["conversation"]["entity_id"]
        .as_str()
        .unwrap();
    let pin = app.runs[owner].agents.primary().unwrap();
    assert_eq!(pin.creation_id.as_deref(), Some(id.as_str()));
    assert_eq!(pin.creation_choice.as_ref(), Some(&pin.choice));
}

#[test]
fn spaces_are_part_of_both_durable_creation_intents() {
    let private = operation(1049);
    for method in ["environment.create", "environment.create_project"] {
        let f = Fixture::new();
        let mut params = if method == "environment.create" {
            environment_params(json!({"path": f._root.path().join("home")}))
        } else {
            json!({"environment_id":"env-1","name":"Private project"})
        };
        let row = if method == "environment.create" {
            &mut params["project"]
        } else {
            &mut params
        };
        row["space_id"] = json!(private);
        let id = operation(1059109);
        submit(&f, method, params.clone(), &id).unwrap();
        f.run(&id);
        let saved = successful_project_only(&f, &id);
        assert_eq!(
            saved.outcome.as_ref().unwrap()["result"]["project"]["space_id"],
            private
        );
        assert_eq!(
            submit(&f, method, params, &id).unwrap().outcome,
            saved.outcome
        );
    }
}
