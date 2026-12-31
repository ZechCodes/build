//! Channel isolation uses injected config and cargo-built CLI commands only.
use build_bridge::config;
use build_bridge::store::Store;
use std::path::Path;
use std::process::{Command, Output};

fn cli(home: &Path, channel: Option<&str>, args: &[&str]) -> Output {
    cli_command(home, channel).args(args).output().unwrap()
}

fn cli_command(home: &Path, channel: Option<&str>) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_build-bridge"));
    command
        .env_clear()
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin");
    if let Some(channel) = channel {
        command.env("BRIDGE_CHANNEL", channel);
    }
    command
}

#[test]
fn dev_defaults_use_separate_identity_worktrees_socket_and_hosts() {
    let home = tempfile::tempdir().unwrap();
    let cfg = config::resolve(
        |key| (key == "BRIDGE_CHANNEL").then(|| "dev".into()),
        home.path(),
    )
    .unwrap();
    let root = home.path().join(".local/state/build-dev");
    assert_eq!(cfg.api_url, "https://dev.getbuild.ing");
    assert_eq!(cfg.web_url, "https://dev.getbuild.ing");
    assert_eq!(cfg.relay_url, "wss://relay-dev.getbuild.ing");
    assert_eq!(cfg.identity_file, root.join("identity.json"));
    assert_eq!(cfg.worktrees, root.join("worktrees"));
    assert_eq!(cfg.mcp_socket, root.join("mcp.sock"));
    assert!(!home.path().join(".build").exists());
}

#[test]
fn unknown_channel_is_refused_before_dispatch_or_state_access() {
    let home = tempfile::tempdir().unwrap();
    for args in [
        &["--version"][..],
        &["backup", "unused"][..],
        &["update-helper", "unused"][..],
    ] {
        let output = cli(home.path(), Some("preview"), args);
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("BRIDGE_CHANNEL"));
        assert!(std::fs::read_dir(home.path()).unwrap().next().is_none());
    }
}

#[test]
fn dev_backup_selects_dev_store_and_preserves_production() {
    let home = tempfile::tempdir().unwrap();
    let dev = home.path().join(".local/state/build-dev/tasks");
    let prod = home.path().join(".build/tasks");
    let dev_store = Store::new(&dev).unwrap();
    let prod_store = Store::new(&prod).unwrap();
    let dev_db = dev.join("build.db");
    let prod_db = prod.join("build.db");
    let marker = |path: &Path, value: &str| {
        let db = rusqlite::Connection::open(path).unwrap();
        db.execute_batch("CREATE TABLE channel_marker (value TEXT);")
            .unwrap();
        db.execute("INSERT INTO channel_marker VALUES (?1)", [value])
            .unwrap();
    };
    marker(&dev_db, "dev");
    marker(&prod_db, "prod");
    let before = std::fs::read(&prod_db).unwrap();
    let backup = home.path().join("backup.db");
    let output = cli(
        home.path(),
        Some("dev"),
        &["backup", backup.to_str().unwrap()],
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let db = rusqlite::Connection::open(&backup).unwrap();
    let selected: String = db
        .query_row("SELECT value FROM channel_marker", [], |row| row.get(0))
        .unwrap();
    assert_eq!(selected, "dev");
    assert_eq!(std::fs::read(prod_db).unwrap(), before);
    drop((dev_store, prod_store));
}

#[test]
fn dev_helper_is_refused_before_reading_job_or_creating_state() {
    let home = tempfile::tempdir().unwrap();
    let output = cli(home.path(), Some("dev"), &["update-helper", "/missing-job"]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("disabled for BRIDGE_CHANNEL=dev"));
    assert!(std::fs::read_dir(home.path()).unwrap().next().is_none());
}

#[test]
fn dev_and_prod_config_paths_and_override_precedence_are_explicit() {
    let home = tempfile::tempdir().unwrap();
    for channel in ["prod", "dev"] {
        let defaults = config::resolve(
            |key| (key == "BRIDGE_CHANNEL").then(|| channel.into()),
            home.path(),
        )
        .unwrap();
        let root = home.path().join(if channel == "dev" {
            ".local/state/build-dev"
        } else {
            ".build"
        });
        assert_eq!(defaults.state_root, root);
        assert_eq!(defaults.tasks_dir, root.join("tasks"));
        assert_eq!(defaults.config_path, root.join("config.json"));
        assert_eq!(defaults.projects_dir, root.join("projects"));
        assert_eq!(defaults.log_dir, root.join("log"));
        let cfg = config::resolve(
            |key| {
                Some(
                    match key {
                        "BRIDGE_CHANNEL" => channel,
                        "BRIDGE_API_URL" => "https://api.example.test",
                        "BRIDGE_WEB_URL" => "https://web.example.test",
                        "BRIDGE_RELAY_URL" => "wss://relay.example.test",
                        "BRIDGE_IDENTITY_FILE" => "~/other/identity.json",
                        "BRIDGE_TASKS_DIR" => "~/other/tasks",
                        "BRIDGE_CONFIG" => "~/other/config.json",
                        "BRIDGE_PROJECTS_DIR" => "~/other/projects",
                        "BRIDGE_WORKTREES" => "~/other/worktrees",
                        "BRIDGE_MCP_SOCKET" => "~/other/mcp.sock",
                        _ => return None,
                    }
                    .into(),
                )
            },
            home.path(),
        )
        .unwrap();
        assert_eq!(cfg.api_url, "https://api.example.test");
        assert_eq!(cfg.web_url, "https://web.example.test");
        assert_eq!(cfg.relay_url, "wss://relay.example.test");
        for (actual, leaf) in [
            (&cfg.identity_file, "identity.json"),
            (&cfg.tasks_dir, "tasks"),
            (&cfg.config_path, "config.json"),
            (&cfg.projects_dir, "projects"),
            (&cfg.worktrees, "worktrees"),
            (&cfg.mcp_socket, "mcp.sock"),
        ] {
            assert_eq!(*actual, home.path().join("other").join(leaf));
        }
    }
}

#[test]
fn config_rejects_unknown_channels_and_keeps_web_override_fallback() {
    let home = tempfile::tempdir().unwrap();
    for channel in ["", "DEV", "preview"] {
        let result = config::resolve(
            |key| (key == "BRIDGE_CHANNEL").then(|| channel.into()),
            home.path(),
        );
        assert!(result.unwrap_err().contains("BRIDGE_CHANNEL"));
    }
    let cfg = config::resolve(
        |key| match key {
            "BRIDGE_CHANNEL" => Some("dev".into()),
            "BRIDGE_API_URL" => Some("https://custom.example.test".into()),
            _ => None,
        },
        home.path(),
    )
    .unwrap();
    assert_eq!(cfg.web_url, "https://custom.example.test");
}

#[test]
fn dev_mints_an_identity_distinct_from_existing_production_keys() {
    let home = tempfile::tempdir().unwrap();
    let prod = config::resolve(|_| None, home.path()).unwrap();
    let dev = config::resolve(
        |key| (key == "BRIDGE_CHANNEL").then(|| "dev".into()),
        home.path(),
    )
    .unwrap();
    let production = build_bridge::identity::load_or_generate(&prod.identity_file, "prod").unwrap();
    let before = std::fs::read(&prod.identity_file).unwrap();
    let development = build_bridge::identity::load_or_generate(&dev.identity_file, "dev").unwrap();
    assert_ne!(production.device_id, development.device_id);
    assert_ne!(
        production.transport.public_key_b64,
        development.transport.public_key_b64
    );
    assert_eq!(std::fs::read(&prod.identity_file).unwrap(), before);
}

fn assert_override_is_isolated(key: &str) {
    let home = tempfile::tempdir().unwrap();
    for value in ["~/.build", "~/.build/missing/leaf", "~/safe/../.build/leaf"] {
        for channel in ["dev", "prod"] {
            let result = config::resolve(
                |name| match name {
                    "BRIDGE_CHANNEL" => Some(channel.into()),
                    name if name == key => Some(value.into()),
                    _ => None,
                },
                home.path(),
            );
            if channel == "dev" {
                let error = result.expect_err(key);
                assert!(error.contains(key), "{error}");
                assert!(error.contains("production state root"), "{error}");
            } else if value == "~/.build"
                && matches!(
                    key,
                    "BRIDGE_TASKS_DIR" | "BRIDGE_PROJECTS_DIR" | "BRIDGE_WORKTREES"
                )
            {
                assert!(result.unwrap_err().contains("vault"));
            } else {
                result.expect("disjoint production overrides keep their existing behavior");
            }
        }
    }
    assert!(std::fs::read_dir(home.path()).unwrap().next().is_none());
}

#[test]
fn dev_refuses_production_identity_override() {
    assert_override_is_isolated("BRIDGE_IDENTITY_FILE");
}

#[test]
fn dev_refuses_production_config_override() {
    assert_override_is_isolated("BRIDGE_CONFIG");
}

#[test]
fn dev_refuses_production_tasks_override() {
    assert_override_is_isolated("BRIDGE_TASKS_DIR");
}

#[test]
fn dev_refuses_production_socket_override() {
    assert_override_is_isolated("BRIDGE_MCP_SOCKET");
}

#[test]
fn dev_refuses_production_worktrees_override() {
    assert_override_is_isolated("BRIDGE_WORKTREES");
}

#[test]
fn dev_refuses_production_projects_dir_override() {
    assert_override_is_isolated("BRIDGE_PROJECTS_DIR");
}

#[test]
fn dev_refuses_production_repo_override() {
    assert_override_is_isolated("BRIDGE_REPO");
}

#[test]
fn dev_refuses_production_extra_projects_override() {
    assert_override_is_isolated("BRIDGE_PROJECTS");
    let home = tempfile::tempdir().unwrap();
    let result = config::resolve(
        |key| match key {
            "BRIDGE_CHANNEL" => Some("dev".into()),
            "BRIDGE_PROJECTS" => Some(format!(
                "{}, {}=main",
                home.path().join("safe").display(),
                home.path().join(".build/missing/repo").display()
            )),
            _ => None,
        },
        home.path(),
    );
    assert!(result.unwrap_err().contains("BRIDGE_PROJECTS"));
}

#[cfg(unix)]
#[test]
fn dev_refuses_symlink_aliases_with_missing_leaves_and_parent_traversal() {
    use std::os::unix::fs::symlink;
    let home = tempfile::tempdir().unwrap();
    let prod = home.path().join(".build");
    std::fs::create_dir_all(prod.join("nested")).unwrap();
    symlink(".build/nested", home.path().join("alias")).unwrap();
    symlink(".build/not-created", home.path().join("dangling")).unwrap();
    for relative in ["alias/new/leaf", "alias/../leaf", "dangling/leaf"] {
        let result = config::resolve(
            |key| match key {
                "BRIDGE_CHANNEL" => Some("dev".into()),
                "BRIDGE_IDENTITY_FILE" => Some(home.path().join(relative).display().to_string()),
                _ => None,
            },
            home.path(),
        );
        assert!(result.unwrap_err().contains("production state root"));
    }
}

#[cfg(unix)]
#[test]
fn dev_refuses_a_symlinked_production_root_and_default_state_or_log_alias() {
    use std::os::unix::fs::symlink;
    let home = tempfile::tempdir().unwrap();
    let prod = home.path().join("prod-target");
    std::fs::create_dir_all(&prod).unwrap();
    symlink(&prod, home.path().join(".build")).unwrap();
    let result = config::resolve(
        |key| match key {
            "BRIDGE_CHANNEL" => Some("dev".into()),
            "BRIDGE_TASKS_DIR" => Some(prod.join("missing/tasks").display().to_string()),
            _ => None,
        },
        home.path(),
    );
    assert!(result.unwrap_err().contains("BRIDGE_TASKS_DIR"));
    let state = home.path().join(".local/state");
    std::fs::create_dir_all(&state).unwrap();
    symlink(&prod, state.join("build-dev")).unwrap();
    let resolve_dev = || {
        config::resolve(
            |key| (key == "BRIDGE_CHANNEL").then(|| "dev".into()),
            home.path(),
        )
    };
    assert!(resolve_dev().unwrap_err().contains("state_root"));
    std::fs::remove_file(state.join("build-dev")).unwrap();
    std::fs::create_dir(state.join("build-dev")).unwrap();
    symlink(&prod, state.join("build-dev/log")).unwrap();
    assert!(resolve_dev().unwrap_err().contains("log_dir"));
}

#[test]
fn dev_accepts_distinct_paths_with_a_production_name_prefix() {
    let home = tempfile::tempdir().unwrap();
    let cfg = config::resolve(
        |key| match key {
            "BRIDGE_CHANNEL" => Some("dev".into()),
            "BRIDGE_TASKS_DIR" => Some("~/.build-dev/missing/tasks".into()),
            _ => None,
        },
        home.path(),
    )
    .unwrap();
    assert_eq!(cfg.tasks_dir, home.path().join(".build-dev/missing/tasks"));
}

#[test]
fn dev_cli_refuses_inherited_production_paths_before_creating_state() {
    let home = tempfile::tempdir().unwrap();
    for args in [
        vec!["--version"],
        vec!["mcp", "--task", "unused"],
        vec!["backup", "backup.db"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_build-bridge"))
            .env_clear()
            .env("HOME", home.path())
            .env("PATH", "/usr/bin:/bin")
            .env("BRIDGE_CHANNEL", "dev")
            .env("BRIDGE_CONFIG", ".build/config.json")
            .current_dir(home.path())
            .args(args)
            .output()
            .unwrap();
        assert!(!output.status.success());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains("BRIDGE_CONFIG"), "{error}");
        assert!(error.contains("production state root"), "{error}");
        assert!(std::fs::read_dir(home.path()).unwrap().next().is_none());
    }
}

#[cfg(unix)]
#[test]
fn dev_rejects_unresolvable_symlink_loops() {
    use std::os::unix::fs::symlink;
    let home = tempfile::tempdir().unwrap();
    symlink("loop", home.path().join("loop")).unwrap();
    let result = config::resolve(
        |key| match key {
            "BRIDGE_CHANNEL" => Some("dev".into()),
            "BRIDGE_TASKS_DIR" => Some(home.path().join("loop/tasks").display().to_string()),
            _ => None,
        },
        home.path(),
    );
    assert!(result.unwrap_err().contains("BRIDGE_TASKS_DIR"));
}

#[cfg(unix)]
#[test]
fn dev_refuses_a_derived_state_root_inside_production() {
    use std::os::unix::fs::symlink;
    let home = tempfile::tempdir().unwrap();
    std::fs::create_dir(home.path().join(".build")).unwrap();
    symlink(
        home.path().join("safe-tasks"),
        home.path().join(".build/tasks-link"),
    )
    .unwrap();
    let result = config::resolve(
        |key| match key {
            "BRIDGE_CHANNEL" => Some("dev".into()),
            "BRIDGE_TASKS_DIR" => Some(home.path().join(".build/tasks-link").display().to_string()),
            _ => None,
        },
        home.path(),
    );
    let error = result.unwrap_err();
    assert!(error.contains("task_state_root"), "{error}");
}

#[test]
fn dev_repo_path_uses_the_same_home_expansion_as_validation() {
    let home = tempfile::tempdir().unwrap();
    for channel in ["dev", "prod"] {
        let cfg = config::resolve(
            |key| match key {
                "BRIDGE_CHANNEL" => Some(channel.into()),
                "BRIDGE_REPO" => Some("~/repo".into()),
                _ => None,
            },
            home.path(),
        )
        .unwrap();
        let expected = if channel == "dev" {
            home.path().join("repo")
        } else {
            "~/repo".into()
        };
        assert_eq!(Path::new(cfg.repo.as_ref().unwrap()), expected);
    }
}

#[test]
fn environment_projects_use_validated_paths_and_preserve_production_parsing() {
    let home = tempfile::tempdir().unwrap();
    for channel in ["dev", "prod"] {
        let cfg = config::resolve(
            |key| match key {
                "BRIDGE_CHANNEL" => Some(channel.into()),
                "BRIDGE_BASE_BRANCH" => Some("trunk".into()),
                "BRIDGE_PROJECTS" => Some(" , ~/repo=topic, relative-repo, ".into()),
                _ => None,
            },
            home.path(),
        )
        .unwrap();
        let expanded = if channel == "dev" {
            home.path().join("repo")
        } else {
            "~/repo".into()
        };
        assert_eq!(
            cfg.environment_projects,
            vec![
                (expanded, "topic".into()),
                ("relative-repo".into(), "trunk".into())
            ]
        );
    }
}

#[cfg(unix)]
#[test]
fn dev_mcp_uses_the_validated_socket_instead_of_a_raw_tilde_path() {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::{fs::symlink, net::UnixListener};
    use std::process::Stdio;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use std::time::Duration;
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let prod = home.path().join(".build");
    std::fs::create_dir(&prod).unwrap();
    symlink(&prod, cwd.path().join("~")).unwrap();
    let listener = UnixListener::bind(prod.join("mcp.sock")).unwrap();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let mock = std::thread::spawn(move || {
        while !stopped.load(Ordering::SeqCst) {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = String::new();
                BufReader::new(stream.try_clone().unwrap())
                    .read_line(&mut request)
                    .unwrap();
                writeln!(stream, "{{\"ok\":true,\"result\":{{}}}}").unwrap();
                return true;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        false
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_build-bridge"))
        .env_clear()
        .env("HOME", home.path())
        .env("PATH", "/usr/bin:/bin")
        .env("BRIDGE_CHANNEL", "dev")
        .env("BRIDGE_MCP_SOCKET", "~/mcp.sock")
        .current_dir(cwd.path())
        .args(["mcp", "--task", "unused"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        "{}",
        serde_json::json!({
            "jsonrpc":"2.0", "id":1, "method":"tools/call",
            "params":{"name":"set_topic","arguments":{"topic":"Fixture socket check"}}
        })
    )
    .unwrap();
    let output = child.wait_with_output().unwrap();
    stop.store(true, Ordering::SeqCst);
    assert!(
        !mock.join().unwrap(),
        "dev MCP contacted the production socket alias"
    );
    assert!(output.status.success());
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["result"]["isError"], true);
}

#[test]
fn dev_backup_copies_populated_schema_26_without_migration_or_config() {
    let home = tempfile::tempdir().unwrap();
    let tasks = home.path().join(".local/state/build-dev/tasks");
    std::fs::create_dir_all(&tasks).unwrap();
    let path = tasks.join("build.db");
    let c = rusqlite::Connection::open(&path).unwrap();
    c.execute_batch(include_str!("fixtures/secrets-schema-26.sql"))
        .unwrap();
    c.execute_batch("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO meta VALUES('schema_version','26'); INSERT INTO secret_vault_state VALUES(1,'retained-key',NULL);INSERT INTO secret_records(id,device_id,creator,name,grant_scope,grant_project_id,stage_owner_id,stage_conversation_id,stage_generation,created_at,revision,upload_request_id,upload_digest,blob_present) VALUES('sec_00000000-0000-4000-8000-000000000001','device','creator','RETAINED','project','project-a','owner','conversation','generation',100,1,'00000000-0000-4000-8000-000000000002','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1);").unwrap();
    drop(c);
    let before = std::fs::read(&path).unwrap();
    let backup = home.path().join("backup.db");
    let output = cli(
        home.path(),
        Some("dev"),
        &["backup", backup.to_str().unwrap()],
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(std::fs::read(&path).unwrap(), before);
    let c = rusqlite::Connection::open(backup).unwrap();
    assert_eq!(
        c.query_row(
            "SELECT value FROM meta WHERE key='schema_version'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "26"
    );
    assert_eq!(
        c.query_row("SELECT active_key_id FROM secret_vault_state", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap(),
        "retained-key"
    );
    assert_eq!(
        c.query_row("SELECT name FROM secret_records", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "RETAINED"
    );
    assert!(c
        .prepare("SELECT environment_id FROM secret_project_membership")
        .is_err());
}

#[test]
fn serving_creates_private_channel_state_and_missing_parents() {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    for (channel, directories) in [
        ("prod", &[".build"][..]),
        (
            "dev",
            &[".local", ".local/state", ".local/state/build-dev"][..],
        ),
    ] {
        let home = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        // Stop startup before reading the identity or connecting to a service.
        let worktrees = home.path().join("not-a-directory");
        fs::write(&worktrees, b"fixture").unwrap();
        let output = cli_command(home.path(), Some(channel))
            .env("BRIDGE_WORKTREES", worktrees)
            .arg("serve")
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("cannot create worktrees root"), "{stderr}");
        for directory in directories {
            let path = home.path().join(directory);
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "{channel} {directory} has mode {mode:o}");
        }
    }
}

#[test]
fn serving_makes_only_its_own_real_state_root_owner_only() {
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    for (state_mode, use_symlink) in [(0o755, false), (0o775, false), (0o777, true)] {
        let home = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        let parent = home.path().join(".local/state");
        fs::create_dir_all(&parent).unwrap();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o775)).unwrap();
        let channel_root = parent.join("build-dev");
        let state = if use_symlink {
            home.path().join("user-supplied-state")
        } else {
            channel_root.clone()
        };
        let external_tasks = home.path().join("task-state-override");
        for (directory, mode) in [(&state, state_mode), (&external_tasks, 0o777)] {
            fs::create_dir(directory).unwrap();
            fs::set_permissions(directory, fs::Permissions::from_mode(mode)).unwrap();
        }
        if use_symlink {
            symlink(&state, &channel_root).unwrap();
        }
        let worktrees = home.path().join("not-a-directory");
        fs::write(&worktrees, b"fixture").unwrap();
        let output = cli_command(home.path(), Some("dev"))
            .env("BRIDGE_WORKTREES", worktrees)
            .env("BRIDGE_TASKS_DIR", external_tasks.join("tasks"))
            .arg("serve")
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("cannot create worktrees root"), "{stderr}");
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&parent), 0o775);
        assert_eq!(mode(&external_tasks), 0o777);
        assert_eq!(mode(&state), if use_symlink { state_mode } else { 0o700 });
        if use_symlink {
            assert!(channel_root.is_symlink());
            assert!(
                stderr.contains(&*channel_root.to_string_lossy()),
                "{stderr}"
            );
            assert_eq!(
                stderr
                    .matches("permissions were left as-is because it is a symlink")
                    .count(),
                1
            );
        }
    }
}

#[test]
fn a_state_directory_owner_blocks_serve_before_startup_touches_state() {
    use rustix::fs::{fcntl_lock, FlockOperation};
    use std::fs::{self, File};

    let home = tempfile::tempdir().unwrap();
    let root = home.path().join(".local/state/build-dev");
    fs::create_dir_all(&root).unwrap();
    // Refuse the next startup phase on the unpatched binary too, before any
    // identity is read and without dialing a relay or pairing endpoint.
    fs::write(root.join("worktrees"), b"fixture").unwrap();
    let file = File::create(root.join("bridge-instance.lock")).unwrap();
    fcntl_lock(&file, FlockOperation::NonBlockingLockExclusive).unwrap();
    let expected = format!(
        "another bridge is serving state directory {}",
        root.canonicalize().unwrap().display()
    );
    for args in [&["serve"][..], &[][..]] {
        let output = cli(home.path(), Some("dev"), args);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success());
        assert!(stderr.contains(&expected), "{stderr}");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    }
    assert!(cli(home.path(), Some("dev"), &["--version"])
        .status
        .success());

    drop(file);
    let output = cli(home.path(), Some("dev"), &["serve"]);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("cannot create worktrees root"), "{stderr}");
}

#[test]
fn an_overridden_task_state_directory_also_excludes_a_second_daemon() {
    use rustix::fs::{fcntl_lock, FlockOperation};
    use std::fs::{self, File};

    let home = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let root = home.path().join(".local/state/build-dev");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("worktrees"), b"fixture").unwrap();
    let alias = home.path().join("task-state");
    std::os::unix::fs::symlink(state.path(), &alias).unwrap();
    let file = File::create(state.path().join("bridge-instance.lock")).unwrap();
    fcntl_lock(&file, FlockOperation::NonBlockingLockExclusive).unwrap();

    let output = cli_command(home.path(), Some("dev"))
        .env("BRIDGE_TASKS_DIR", alias.join("tasks"))
        .arg("serve")
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    let root = state.path().canonicalize().unwrap();
    assert!(!output.status.success());
    assert!(
        stderr.contains(&format!(
            "another bridge is serving state directory {}",
            root.display()
        )),
        "{stderr}"
    );
    assert!(!root.join("tasks").exists());
}

#[test]
fn a_symlinked_tasks_directory_cannot_bypass_its_target_parents_lock() {
    use rustix::fs::{fcntl_lock, FlockOperation};
    use std::fs::{self, File};
    use std::os::unix::fs::symlink;

    for target_exists in [true, false] {
        let home = tempfile::tempdir().unwrap();
        let state = tempfile::tempdir().unwrap();
        let root = home.path().join(".local/state/build-dev");
        let target = state.path().join("tasks");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("worktrees"), b"fixture").unwrap();
        if target_exists {
            fs::create_dir(&target).unwrap();
        }
        symlink(&target, root.join("tasks")).unwrap();
        let file = File::create(state.path().join("bridge-instance.lock")).unwrap();
        fcntl_lock(&file, FlockOperation::NonBlockingLockExclusive).unwrap();

        let output = cli(home.path(), Some("dev"), &["serve"]);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success());
        assert!(
            stderr.contains(&format!(
                "another bridge is serving state directory {}",
                state.path().canonicalize().unwrap().display()
            )),
            "target exists: {target_exists}. {stderr}"
        );
        assert!(
            stderr.contains("stop the other bridge or its service"),
            "{stderr}"
        );
        assert!(stderr.contains("its own state directory"), "{stderr}");
        assert!(stderr.contains("creates a new lock inode"), "{stderr}");
        assert_eq!(target.exists(), target_exists);
    }
}

#[test]
fn a_fresh_symlinked_tasks_directory_creates_the_lock_in_its_target_parent() {
    use std::fs;
    use std::os::unix::fs::symlink;

    let home = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let root = home.path().join(".local/state/build-dev");
    let target_parent = state.path().join("missing/state");
    let target = target_parent.join("tasks");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("worktrees"), b"fixture").unwrap();
    symlink(&target, root.join("tasks")).unwrap();

    let output = cli(home.path(), Some("dev"), &["serve"]);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(stderr.contains("cannot create worktrees root"), "{stderr}");
    assert!(target_parent.join("bridge-instance.lock").is_file());
    assert!(!target.exists(), "the task store has not been opened");
}
