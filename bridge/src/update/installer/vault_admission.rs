//! Admission at both ends of the service-stop boundary. The task-store backup
//! and the device vault have different lifetimes.
use super::{bounded_version_output, Job};
use crate::secrets::vault::format_floor::FormatFloor;
use crate::store::DB_FILE;
use rusqlite::{Connection, OpenFlags};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub(super) fn backup_path(tasks: &Path, nonce: &str) -> PathBuf {
    tasks.with_extension(format!("bridge-update-{nonce}"))
}

pub(super) fn paths(home: &Path, target: &Path, backup: &Path) -> Result<(), String> {
    for path in [target, backup] {
        crate::config::vault::validate_update_tasks(home, path)?;
        match fs::symlink_metadata(path.join("secrets")) {
            Ok(_) => return Err("update task tree contains a device vault entry".into()),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

pub(super) fn install(
    job: &Job,
    staged: &Path,
    previous: &Path,
    backup: &Path,
) -> Result<(), String> {
    paths(&job.home, &job.tasks_dir, backup)?;
    if backup_exists(backup)? {
        return Err("update task-store backup already exists".into());
    }
    if let Some(floor) = read_floor(&job.home)? {
        for binary in [staged, previous] {
            binary_support(binary)?;
        }
        if !check_database(&job.tasks_dir, floor)? {
            return Err("edited device vault is missing its task database".into());
        }
    }
    Ok(())
}

pub(super) fn rollback(job: &Job, previous: &Path, backup: &Path) -> Result<bool, String> {
    paths(&job.home, &job.tasks_dir, backup)?;
    let has_backup = backup_exists(backup)?;
    if let Some(floor) = read_floor(&job.home)? {
        binary_support(previous)?;
        let live_database = check_database(&job.tasks_dir, floor)?;
        let paired = if has_backup {
            check_database(backup, floor)?
        } else {
            live_database
        };
        if !paired {
            return Err("edited device vault is missing its rollback database".into());
        }
    }
    Ok(has_backup)
}

pub(super) fn helper(home: &Path, binary: &Path) -> Result<(), String> {
    if read_floor(home)?.is_some() {
        binary_support(binary)?;
    }
    Ok(())
}

fn read_floor(home: &Path) -> Result<Option<FormatFloor>, String> {
    FormatFloor::read(&home.join(".build"))
        .map_err(|_| "cannot read device vault format floor".into())
}

fn backup_exists(backup: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(backup) {
        Ok(metadata) if metadata.is_dir() => Ok(true),
        Ok(_) => Err("invalid update task-store backup type".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

fn binary_support(binary: &Path) -> Result<(), String> {
    const UNSUPPORTED: &str = "bridge binary does not support the device vault format floor";
    let mut command = crate::core_dump::command(binary);
    command.arg("--vault-format");
    let output = bounded_version_output(&mut command, Duration::from_secs(10))
        .map_err(|_| UNSUPPORTED.to_string())?;
    let capacity = std::str::from_utf8(&output.stdout)
        .ok()
        .and_then(|text| text.strip_prefix("build-bridge vault-format "))
        .and_then(|text| text.strip_suffix('\n'))
        .and_then(|text| text.parse::<u32>().ok());
    if output.status.success()
        && capacity
            .is_some_and(|format| format >= crate::secrets::vault::format_floor::SUPPORTED_FORMAT)
    {
        Ok(())
    } else {
        Err(UNSUPPORTED.into())
    }
}

fn check_database(dir: &Path, floor: FormatFloor) -> Result<bool, String> {
    const MISMATCH: &str = "task database does not match the device vault format floor";
    let path = dir.join(DB_FILE);
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() => {}
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        _ => return Err(MISMATCH.into()),
    }
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| MISMATCH.to_string())?;
    let actual = FormatFloor::from_database(&connection).map_err(|_| MISMATCH.to_string())?;
    if actual != Some(floor) {
        return Err(MISMATCH.into());
    }
    Ok(true)
}
