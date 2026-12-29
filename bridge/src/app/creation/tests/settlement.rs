use super::admission_recovery::SimulatedCrash;
use super::*;
use crate::workspace::Workspace;

pub(super) fn workspace_attempt(f: &Fixture, id: &str, project: &str) -> MutationRecord {
    admit(
        &f.state,
        "workspace.create",
        json!({"project_id":project,"name":"settlement"}),
        WriteMetadata {
            operation_id: id.into(),
            after: None,
        },
    )
    .unwrap()
}

fn interrupt_settlement(f: &Fixture, id: &str) {
    let observer = observe_boundary(|boundary| {
        if boundary == Boundary::SettlementCheckpointed {
            std::panic::panic_any(SimulatedCrash);
        }
    });
    let interrupted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f.run(id)));
    if let Err(crash) = interrupted {
        assert!(crash.is::<SimulatedCrash>());
    }
    drop(observer);
    assert!(f.record(id).outcome.is_none());
    assert_eq!(f.record(id).execution["effect_state"], "settled");
}

fn assert_settled_restart(f: Fixture, id: &str, workspace: &Workspace, error: &str) {
    assert!(!workspace.root.exists());
    let f = f.reopen();
    f.store.writer().recover_mutations().unwrap();
    f.run(id);
    let record = f.record(id);
    assert_eq!(record.state, "failed", "{record:?}");
    assert_eq!(record.outcome.as_ref().unwrap()["error"]["message"], error);
    assert_eq!(record.outcome.unwrap()["effect"], "unapplied");
    assert!(!workspace.root.exists());
    assert!(f.state.lock().unwrap().workspaces.list(None).is_empty());
}

#[test]
fn crash_after_cleanup_settlement_finishes_failure_without_provisioning() {
    let (f, id, workspace) = super::failure_finalization::unknown_with_residue();
    interrupt_settlement(&f, &id);
    assert_settled_restart(f, &id, &workspace, "retained cleanup");
}

#[test]
fn crash_after_rollback_settlement_finishes_failure_without_provisioning() {
    let f = Fixture::new();
    let id = operation(171);
    let record = workspace_attempt(&f, &id, "proj-1");
    let workspace: Workspace =
        serde_json::from_value(record.execution["workspace"].clone()).unwrap();
    crate::app::workspaces::journal_creation::fail_next_preparation_for_test("preparation refused");
    interrupt_settlement(&f, &id);
    assert_settled_restart(f, &id, &workspace, "preparation refused");
}

#[test]
fn root_only_removal_does_not_prove_workspace_settlement() {
    let f = Fixture::new();
    let id = operation(174);
    let record = workspace_attempt(&f, &id, "proj-1");
    f.store.writer().claim_mutation(PRINCIPAL, &id).unwrap();
    let workspace: Workspace =
        serde_json::from_value(record.execution["workspace"].clone()).unwrap();
    f.state
        .lock()
        .unwrap()
        .workspaces
        .claim_creation_workspace(&workspace)
        .unwrap();
    let mut evidence = record.execution;
    evidence["effect_state"] = json!("started");
    f.store
        .writer()
        .checkpoint_creation(PRINCIPAL, &id, evidence)
        .unwrap();
    std::fs::remove_dir_all(&workspace.root).unwrap();
    f.store.fail_next_write();
    f.run(&id);
    let record = f.record(&id);
    assert_eq!(record.state, "unknown");
    assert!(record.outcome.is_none());
    assert!(f.state.lock().unwrap().workspace_reserved(&workspace.id));
}

pub(super) fn git(repo: &std::path::Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn interrupted_materialized_worktree_preparation_failure_rolls_back_every_effect() {
    let f = Fixture::new();
    let repo = f._root.path().join("git-source");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-b", "main"]);
    std::fs::write(repo.join("tracked"), b"git source").unwrap();
    git(&repo, &["add", "tracked"]);
    git(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-m",
            "seed",
        ],
    );
    let env = {
        let mut app = f.state.lock().unwrap();
        let project = app.add_project(repo.clone(), "main".into());
        app.persist();
        app.projects.get(&project).unwrap().environment_id.clone()
    };
    let id = operation(172);
    admit(
        &f.state,
        "environment.create_project",
        json!({"environment_id":env,"name":"git child","workspace":{"name":"cut"}}),
        WriteMetadata {
            operation_id: id.clone(),
            after: None,
        },
    )
    .unwrap();
    let observer = observe_boundary(|boundary| {
        if boundary == Boundary::WorkspaceMaterialized {
            std::panic::panic_any(SimulatedCrash);
        }
    });
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f.run(&id)));
    drop(observer);
    let record = f.record(&id);
    assert!(matches!(record.state.as_str(), "unknown" | "executing"));
    let workspace: Workspace =
        serde_json::from_value(record.execution["workspace"].clone()).unwrap();
    assert!(workspace.directories[0].path.join("tracked").exists());
    let branch = workspace.directories[0].branch.clone().unwrap();
    let f = f.reopen();
    f.store.writer().recover_mutations().unwrap();
    crate::app::workspaces::journal_creation::fail_next_preparation_for_test("base sync refused");
    f.run(&id);
    let record = f.record(&id);
    assert_eq!(record.state, "failed", "{record:?}");
    assert_eq!(record.outcome.unwrap()["effect"], "partial");
    assert!(!workspace.root.exists());
    assert!(!git(&repo, &["worktree", "list", "--porcelain"])
        .contains(workspace.directories[0].path.to_str().unwrap()));
    assert!(
        git(&repo, &["branch", "--list", &branch]).trim().is_empty(),
        "full rollback must remove the worktree branch"
    );
}

#[cfg(unix)]
#[test]
fn rollback_and_residue_journal_failures_keep_landed_project_workspace_fenced() {
    let f = Fixture::new();
    let second = f._root.path().join("second");
    std::fs::create_dir(&second).unwrap();
    let config_path = f._root.path().join("config.json");
    let mut config: Value = serde_json::from_slice(&std::fs::read(&config_path).unwrap()).unwrap();
    config["environments"][0]["sources"].as_array_mut().unwrap().push(json!({"id":"source-2","path":second,"name":"second","mount":"second","base_branch":"main"}));
    config["environments"][0]["next_source"] = json!(3);
    std::fs::write(config_path, json!(config).to_string()).unwrap();
    let f = f.reopen();
    let id = operation(173);
    f.admit(&id);
    let state = f.state.clone();
    let store = f.store.clone();
    let foreign = f._root.path().join("foreign");
    std::fs::create_dir(&foreign).unwrap();
    std::fs::write(foreign.join("keep"), b"foreign owned").unwrap();
    let foreign_for_hook = foreign.clone();
    let mut materialized = false;
    let residue_attempted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let residue_for_hook = residue_attempted.clone();
    let hook_id = id.clone();
    let observer = observe_boundary(move |boundary| match boundary {
        Boundary::WorkspaceMaterialized if !materialized => {
            materialized = true;
            let execution = store
                .writer()
                .creation_record(PRINCIPAL, &hook_id)
                .unwrap()
                .unwrap()
                .execution;
            let workspace: Workspace =
                serde_json::from_value(execution["workspace"].clone()).unwrap();
            assert_eq!(workspace.directories.len(), 2);
            std::fs::remove_dir_all(&workspace.directories[0].path).unwrap();
            // A file where rollback expects a directory makes removal fail
            // independently of permissions or symlink-removal behavior.
            std::fs::write(&workspace.directories[0].path, b"retained residue").unwrap();
            assert!(foreign_for_hook.join("keep").exists());
            std::fs::remove_dir_all(&second).unwrap();
        }
        Boundary::BeforeResidueCheckpoint => {
            residue_for_hook.store(true, std::sync::atomic::Ordering::SeqCst);
            store.fail_next_write();
        }
        _ => {}
    });
    f.run(&id);
    drop(observer);
    assert!(
        residue_attempted.load(std::sync::atomic::Ordering::SeqCst),
        "the failed rollback must attempt its residue checkpoint"
    );
    let record = f.record(&id);
    assert!(
        matches!(record.state.as_str(), "unknown" | "reconciling"),
        "{record:?}"
    );
    assert!(record.outcome.is_none());
    assert_eq!(record.execution["effect_state"], "started");
    let workspace: Workspace =
        serde_json::from_value(record.execution["workspace"].clone()).unwrap();
    assert!(state.lock().unwrap().workspace_reserved(&workspace.id));
    assert!(workspace.root.exists());
    assert_eq!(
        std::fs::read(foreign.join("keep")).unwrap(),
        b"foreign owned"
    );
}

#[test]
fn durable_retention_bounds_failure_evidence_across_restart() {
    let f = Fixture::new();
    let id = operation(902);
    let record = workspace_attempt(&f, &id, "proj-1");
    let workspace: Workspace =
        serde_json::from_value(record.execution["workspace"].clone()).unwrap();
    let error = format!(
        "Clone failed at https://account:synthetic-password@example.com/repo.git?access_token=synthetic-query\nAuthorization: Bearer synthetic-header\n{}",
        "界".repeat(60_000)
    );
    crate::app::workspaces::journal_creation::fail_next_preparation_for_test(&error);
    interrupt_settlement(&f, &id);

    let saved = f.record(&id);
    let retained = saved.execution["failure_intent"]["error"].as_str().unwrap();
    assert!(retained.starts_with("Clone failed"));
    assert!(retained.len() <= 1024);
    assert!(!retained.contains("synthetic-"));
    let retained = retained.to_owned();
    assert_settled_restart(f, &id, &workspace, &retained);
}

#[test]
fn durable_retention_preserves_ambiguity_beyond_diagnostic_byte_limit() {
    let f = Fixture::new();
    let id = operation(903);
    let record = workspace_attempt(&f, &id, "proj-1");
    let workspace: Workspace =
        serde_json::from_value(record.execution["workspace"].clone()).unwrap();
    let error = format!("{}; outcome unknown", "界".repeat(600));
    crate::app::workspaces::journal_creation::fail_next_preparation_for_test(&error);
    interrupt_settlement(&f, &id);

    let f = f.reopen();
    f.store.writer().recover_mutations().unwrap();
    f.run(&id);
    let saved = f.record(&id);
    assert!(matches!(saved.state.as_str(), "unknown" | "reconciling"));
    assert!(saved.outcome.is_none());
    assert!(f.state.lock().unwrap().workspace_reserved(&workspace.id));
    let retained = saved.execution["failure_intent"]["error"].as_str().unwrap();
    assert!(retained.len() <= 1024);
}

#[test]
fn durable_retention_redacts_partial_creation_failure() {
    let f = Fixture::new();
    let id = operation(904);
    f.admit(&id);
    let error = "Checkout refused at https://account:synthetic-password@example.com/a.git?access_token=synthetic-query";
    crate::app::workspaces::journal_creation::fail_next_preparation_for_test(error);
    f.run(&id);
    let record = f.record(&id);
    let outcome = record.outcome.unwrap();
    assert_eq!(outcome["effect"], "partial");
    assert!(outcome["error"]["details"]["project"]["project_id"].is_string());
    assert!(outcome["error"]["message"]
        .as_str()
        .unwrap()
        .contains("Checkout refused"));
    assert!(!outcome.to_string().contains("synthetic-"));
    assert!(!record.execution.to_string().contains("synthetic-"));
}

#[test]
fn durable_retention_preserves_actionable_git_stderr() {
    use crate::store::mutations::creation_error::error_text;

    for (stderr, expected) in [
        (
            "Cloning into '/tmp/none-x'...\nfatal: could not read Username for 'https://github.com': No such device or address",
            "No such device or address",
        ),
        (
            "Cloning into '/tmp/example'...\nremote: Repository not found.\nfatal: repository 'https://user:synthetic-secret@example.invalid/team/repo.git' not found",
            "not found",
        ),
        (
            "Cloning into '/tmp/example'...\nfatal: Authentication failed for 'https://user:synthetic-secret@example.invalid/team/repo.git'",
            "Authentication failed",
        ),
        (
            "Cloning into '/tmp/example'...\nfatal: unable to access 'https://example.invalid/team/repo.git?access_token=synthetic-secret': Could not resolve host: example.invalid",
            "Could not resolve host: example.invalid",
        ),
        (
            "Cloning into '/tmp/example'...\nssh: Could not resolve hostname example.invalid: Name or service not known\nfatal: Could not read from remote repository.",
            "Could not resolve hostname example.invalid",
        ),
        (
            "Cloning into '/tmp/example'...\ngit@example.invalid: Permission denied (publickey).\nfatal: Could not read from remote repository.",
            "Permission denied (publickey)",
        ),
        (
            "Cloning into '/tmp/example'...\nHost key verification failed.\nfatal: Could not read from remote repository.",
            "Host key verification failed",
        ),
        (
            "Cloning into '/tmp/example'...\nfatal: could not read Password for 'https://example.invalid/repo.git': terminal prompts disabled",
            "terminal prompts disabled",
        ),
        (
            "Cloning into '/tmp/example'...\nerror: cannot lock ref 'refs/heads/main'",
            "cannot lock ref",
        ),
        (
            "Cloning into '/tmp/example'...\nremote: You are not allowed to access this repository.\nfatal: Could not read from remote repository.",
            "You are not allowed to access this repository",
        ),
        (
            "! [remote rejected] main -> main (protected branch hook declined)",
            "[remote rejected] main -> main (protected branch hook declined)",
        ),
    ] {
        let message = error_text(&format!("git clone failed: {stderr}"));
        assert!(message.contains(expected), "{message}");
        assert!(!message.contains("Cloning into"), "{message}");
        assert!(!message.contains("synthetic-secret"), "{message}");
        assert!(!message.contains("https://"), "{message}");
        assert_eq!(error_text(&message), message);
    }

    let payload = error_text("fatal: clone refused [{\"private\":\"synthetic-secret\"}]");
    assert_eq!(payload, "fatal: clone refused [REDACTED]");
    for raw in [
        "fatal: clone refused Authorization: Bearer synthetic-secret other secret material",
        "fatal: clone refused gho_syntheticSecret other secret material",
    ] {
        let message = error_text(raw);
        assert!(message.ends_with("[REDACTED]"), "{message}");
        assert!(!message.contains("synthetic"), "{message}");
        assert!(!message.contains("other secret material"), "{message}");
    }
}

#[test]
fn durable_retention_uses_git_reason_in_progress_and_terminal_failure() {
    let f = Fixture::new();
    let id = operation(923);
    let record = workspace_attempt(&f, &id, "proj-1");
    let stderr = "git clone failed: Cloning into '/tmp/example'...\nfatal: repository 'https://user:synthetic-secret@example.invalid/repo.git' not found";
    crate::app::creation::execution::progress(
        &f.state,
        &id,
        &record.execution,
        "workspace",
        "failed",
        Some(stderr),
    );
    let saved = f
        .state
        .lock()
        .unwrap()
        .mutation_service()
        .current_progress(&id)
        .unwrap();
    let progress = saved[0].detail.as_ref().unwrap().as_str().unwrap();

    crate::app::workspaces::journal_creation::fail_next_preparation_for_test(stderr);
    f.run(&id);
    let record = f.record(&id);
    let outcome = record.outcome.unwrap();
    let message = outcome["error"]["message"].as_str().unwrap();
    assert!(
        message.contains("repository") && message.contains("not found"),
        "{message}"
    );
    assert!(!message.contains("Cloning into"), "{message}");
    assert!(!message.contains("synthetic-secret"), "{message}");
    assert_eq!(progress, message);
}
