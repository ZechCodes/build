use super::*;

#[test]
fn legacy_job_cannot_backup_a_task_tree_containing_the_vault() {
    let dir = tempfile::tempdir().unwrap();
    let mut job = fixture(dir.path());
    job.tasks_dir = job.home.join(".build");
    let vault = job.tasks_dir.join("secrets");
    fs::create_dir(&vault).unwrap();
    let key = b"synthetic vault fixture only";
    fs::write(vault.join("vault.key"), key).unwrap();
    let before = fs::read(&job.installed_binary).unwrap();
    let mut called_service = false;
    let outcome = install_with(
        &job,
        dir.path(),
        &job.installed_binary,
        &mut |_| {
            called_service = true;
            Ok(())
        },
        &mut |_, _| Ok(()),
    );
    assert!(outcome.unwrap_err().message().contains("vault"));
    assert!(!called_service);
    assert_eq!(fs::read(&job.installed_binary).unwrap(), before);
    assert_eq!(fs::read(vault.join("vault.key")).unwrap(), key);
    assert!(!job
        .tasks_dir
        .with_extension("bridge-update-attempt")
        .exists());
    assert!(!dir.path().join("previous-build-bridge").exists());
}

#[test]
fn new_jobs_and_old_job_recovery_refuse_vault_overlap_before_side_effects() {
    let dir = tempfile::tempdir().unwrap();
    let mut job = fixture(dir.path());
    job.tasks_dir = job.home.join(".build/secrets");
    fs::create_dir(&job.tasks_dir).unwrap();
    let result = create_job(
        &job.home,
        &job.tasks_dir,
        &job.installed_binary,
        "9.9.9",
        "00000000-0000-4000-8000-000000000001",
        false,
    );
    assert!(result.unwrap_err().contains("vault"));
    assert!(!updates_dir(&job.home).exists());
    let outcome = recover(&job, dir.path()).unwrap_err();
    assert!(outcome.pending());
    assert!(outcome.message().contains("vault"));
    assert!(job.tasks_dir.is_dir());
}

#[test]
fn vault_floor_refuses_forward_install_of_an_older_binary() {
    let dir = tempfile::tempdir().unwrap();
    let mut job = paired_job(dir.path());
    fs::write(
        &job.staged_binary,
        b"#!/bin/sh\nprintf 'build-bridge 9.9.9\\n'\n",
    )
    .unwrap();
    job.staged_digest = crate::update::provenance::binary_digest(&job.staged_binary).unwrap();
    let result = install_with(
        &job,
        dir.path(),
        &job.installed_binary,
        &mut |_| panic!("preflight must precede service changes"),
        &mut healthy,
    );
    assert!(result
        .unwrap_err()
        .message()
        .contains("binary does not support"));
    assert!(!dir.path().join("previous-build-bridge").exists());
}

const EDIT_GENERATION: &str = "00000000-0000-4000-8000-000000000132";
const EARLIER_GENERATION: &str = "00000000-0000-4000-8000-000000000131";

fn paired_job(root: &Path) -> Job {
    use crate::update::provenance;
    let mut job = fixture(root);
    let vault = job.home.join(".build/secrets");
    fs::create_dir(&vault).unwrap();
    fs::set_permissions(&vault, fs::Permissions::from_mode(0o700)).unwrap();
    let floor = vault.join("format-floor");
    fs::write(&floor, format!("1\n{EDIT_GENERATION}\n")).unwrap();
    fs::set_permissions(floor, fs::Permissions::from_mode(0o600)).unwrap();
    fs::remove_file(job.tasks_dir.join("build.db")).unwrap();
    seed_edited_database(&job.tasks_dir, EDIT_GENERATION);

    for (binary, version) in [
        (&job.installed_binary, "0.2.0"),
        (&job.staged_binary, "9.9.9"),
    ] {
        fs::write(binary, format!(
            "#!/bin/sh\nif [ \"$1\" = --vault-format ]; then printf 'build-bridge vault-format 1\\n'; else printf 'build-bridge {version}\\n'; fi\n"
        )).unwrap();
    }
    provenance::write_marker(&job.home, &job.installed_binary).unwrap();
    if cfg!(target_os = "macos") {
        job.startup_digest = Some(provenance::binary_digest(&job.installed_binary).unwrap());
    }
    job.staged_digest = provenance::binary_digest(&job.staged_binary).unwrap();
    job
}

fn seed_edited_database(tasks: &Path, generation: &str) {
    fs::create_dir_all(tasks).unwrap();
    let database = rusqlite::Connection::open(tasks.join("build.db")).unwrap();
    database
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT);
         INSERT OR REPLACE INTO meta VALUES('schema_version','32');",
        )
        .unwrap();
    database
        .execute(
            "INSERT OR REPLACE INTO meta VALUES('secret_vault_format_floor',?1)",
            [format!("1\n{generation}\n")],
        )
        .unwrap();
}

#[test]
fn vault_floor_install_rechecks_the_live_database_after_stop() {
    let dir = tempfile::tempdir().unwrap();
    let job = paired_job(dir.path());
    let live = fs::read(&job.installed_binary).unwrap();
    let mut actions = Vec::new();
    let result = install_with(
        &job,
        dir.path(),
        &job.installed_binary,
        &mut |action| {
            actions.push(action.to_owned());
            if action == "stop" {
                seed_edited_database(&job.tasks_dir, EARLIER_GENERATION);
            }
            Ok(())
        },
        &mut healthy,
    );
    assert!(result
        .unwrap_err()
        .message()
        .contains("database does not match"));
    assert_eq!(actions, ["stop", "start"]);
    assert_eq!(fs::read(&job.installed_binary).unwrap(), live);
    assert!(!vault_admission::backup_path(&job.tasks_dir, &job.nonce).exists());
}

fn try_rollback(
    job: &Job,
    binary: &Path,
    backup: &Path,
    service: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Result<(), String> {
    use crate::update::provenance;
    let digest = provenance::binary_digest(binary).unwrap();
    let marker = provenance::marker_path(&job.home);
    rollback_with(job, binary, backup, &marker, &digest, service)
}

#[test]
fn vault_floor_rollback_refuses_older_binary_on_the_edited_database() {
    let dir = tempfile::tempdir().unwrap();
    let job = paired_job(dir.path());
    let backup = vault_admission::backup_path(&job.tasks_dir, &job.nonce);
    seed_edited_database(&backup, EDIT_GENERATION);
    let old_binary = dir.path().join("older-bridge");
    fs::write(&old_binary, b"#!/bin/sh\nexit 2\n").unwrap();
    fs::set_permissions(&old_binary, fs::Permissions::from_mode(0o700)).unwrap();
    let error = try_rollback(&job, &old_binary, &backup, &mut |_| {
        panic!("preflight must precede service changes")
    })
    .unwrap_err();
    assert!(error.contains("binary does not support"));
    assert!(backup.join("build.db").is_file());
}

#[test]
fn vault_floor_failed_install_restores_a_matching_backup_over_a_corrupt_live_database() {
    let dir = tempfile::tempdir().unwrap();
    let job = paired_job(dir.path());
    let live_database = job.tasks_dir.join("build.db");
    let original = fs::read(&live_database).unwrap();
    let corrupt = b"synthetic partially copied database";
    let mut actions = Vec::new();

    let failure = install_with(
        &job,
        dir.path(),
        &job.installed_binary,
        &mut |action| {
            actions.push(action.to_owned());
            Ok(())
        },
        &mut |_, _| {
            fs::write(&live_database, corrupt).unwrap();
            Err("synthetic probation failure".into())
        },
    )
    .unwrap_err();

    assert!(
        !failure.pending(),
        "rollback must restore the matching backup: {failure:?}"
    );
    assert_eq!(actions, ["stop", "start", "stop", "start"]);
    assert_eq!(fs::read(live_database).unwrap(), original);
    let rejected = job
        .tasks_dir
        .with_extension(format!("rejected-update-{}", job.nonce));
    assert_eq!(fs::read(rejected.join("build.db")).unwrap(), corrupt);
}

#[test]
fn vault_floor_rollback_admits_the_database_it_will_serve() {
    for (has_backup, stale_live) in [(false, true), (true, true), (true, false)] {
        let dir = tempfile::tempdir().unwrap();
        let job = paired_job(dir.path());
        let backup = vault_admission::backup_path(&job.tasks_dir, &job.nonce);
        if has_backup {
            seed_edited_database(&backup, EDIT_GENERATION);
        }
        let stale = if stale_live { &job.tasks_dir } else { &backup };
        seed_edited_database(stale, EARLIER_GENERATION);
        let mut actions = Vec::new();

        let result = try_rollback(&job, &job.staged_binary, &backup, &mut |action| {
            actions.push(action.to_owned());
            Ok(())
        });
        if has_backup && stale_live {
            result.unwrap();
            assert_eq!(actions, ["stop", "start"]);
            assert!(!backup.exists());
        } else {
            assert!(result.unwrap_err().contains("database does not match"));
            assert!(actions.is_empty());
            assert!(stale.join("build.db").is_file());
        }
    }
}

#[test]
fn vault_floor_rollback_rechecks_the_database_it_will_serve_after_stop() {
    for (has_backup, stale_live) in [(false, true), (true, true), (true, false)] {
        let dir = tempfile::tempdir().unwrap();
        let job = paired_job(dir.path());
        let backup = vault_admission::backup_path(&job.tasks_dir, &job.nonce);
        if has_backup {
            seed_edited_database(&backup, EDIT_GENERATION);
        }
        let stale = if stale_live { &job.tasks_dir } else { &backup };
        let live = fs::read(&job.installed_binary).unwrap();
        let mut actions = Vec::new();

        let result = try_rollback(&job, &job.staged_binary, &backup, &mut |action| {
            actions.push(action.to_owned());
            if action == "stop" {
                seed_edited_database(stale, EARLIER_GENERATION);
            }
            Ok(())
        });
        if has_backup && stale_live {
            result.unwrap();
            assert_eq!(actions, ["stop", "start"]);
            assert!(!backup.exists());
        } else {
            assert!(result.unwrap_err().contains("database does not match"));
            assert_eq!(actions, ["stop"]);
            assert_eq!(fs::read(&job.installed_binary).unwrap(), live);
            assert!(stale.join("build.db").is_file());
        }
    }
}

#[test]
fn vault_floor_preflight_refuses_embedded_vaults_in_either_update_tree() {
    for vault_in_backup in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let job = fixture(dir.path());
        let backup = vault_admission::backup_path(&job.tasks_dir, &job.nonce);
        let tree = if vault_in_backup {
            &backup
        } else {
            &job.tasks_dir
        };
        fs::create_dir_all(tree.join("secrets")).unwrap();
        let marker = tree.join("secrets/synthetic-physical-version");
        fs::write(&marker, b"synthetic ciphertext marker").unwrap();
        let error = try_rollback(&job, &job.staged_binary, &backup, &mut |_| {
            panic!("preflight must precede service changes")
        })
        .unwrap_err();
        assert!(error.contains("contains a device vault"));
        assert!(marker.is_file());
    }
}

#[test]
fn vault_floor_restore_admission_refuses_a_vault_added_after_preflight() {
    for vault_in_backup in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let job = fixture(dir.path());
        let backup = vault_admission::backup_path(&job.tasks_dir, &job.nonce);
        fs::create_dir(&backup).unwrap();
        let tree = if vault_in_backup {
            &backup
        } else {
            &job.tasks_dir
        };
        let mut actions = Vec::new();
        let error = try_rollback(&job, &job.staged_binary, &backup, &mut |action| {
            actions.push(action.to_owned());
            fs::create_dir(tree.join("secrets")).unwrap();
            Ok(())
        })
        .unwrap_err();
        assert!(error.contains("contains a device vault"));
        assert_eq!(actions, ["stop"]);
        assert!(tree.join("secrets").is_dir());
    }
}

#[test]
fn vault_floor_compatible_install_and_rollback_only_copy_task_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let job = paired_job(dir.path());
    let vault = job.home.join(".build/secrets");
    let files = [
        "vault.key",
        "sec_synthetic_original",
        "sec_synthetic_replacement",
    ];
    for name in files {
        fs::write(vault.join(name), name.as_bytes()).unwrap();
    }
    let backup = vault_admission::backup_path(&job.tasks_dir, &job.nonce);
    let mut actions = Vec::new();
    let original = fs::read(&job.installed_binary).unwrap();
    let result = install_with(
        &job,
        dir.path(),
        &job.installed_binary,
        &mut |action| {
            actions.push(action.to_owned());
            Ok(())
        },
        &mut |_, _| {
            let names = fs::read_dir(&backup)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect::<Vec<_>>();
            assert_eq!(names, ["build.db"]);
            Err("synthetic probation failure".into())
        },
    );
    assert_eq!(result.unwrap_err().message(), "synthetic probation failure");
    assert_eq!(actions, ["stop", "start", "stop", "start"]);
    assert_eq!(fs::read(&job.installed_binary).unwrap(), original);
    for name in files {
        assert_eq!(fs::read(vault.join(name)).unwrap(), name.as_bytes());
    }
}
