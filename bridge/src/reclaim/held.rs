//! Held trash (#112): build output a prune moved into `.build/reclaim` and
//! never released, because the bridge stopped before the last look or the
//! put-back was refused. Emptying skips it and nothing deletes it, so each
//! sweep counts it onto the lifecycle record and logs it when it changes.
//! Recovering or deleting it is the operator's call.

use super::{human_bytes, Budget, LifecycleRecord, Subject};
use serde::{Deserialize, Serialize};

/// How many `held-` entries a workspace's trash keeps, and their allocated
/// bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct HeldTrash {
    pub entries: u64,
    pub bytes: u64,
    /// The bytes measured before the size walk stopped.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub bytes_partial: bool,
}

impl Subject {
    /// Count the held trash onto `record`. Keep the last count if the trash
    /// directory could not be listed. Once it is listed, the entry count is
    /// known even when walking its contents for bytes stops early.
    pub fn count_held_trash(&self, record: &mut LifecycleRecord, budget: &Budget) {
        self.count_held_trash_with_log(record, budget, |line| eprintln!("{line}"));
    }

    fn count_held_trash_with_log(
        &self,
        record: &mut LifecycleRecord,
        budget: &Budget,
        log: impl FnOnce(String),
    ) {
        let previous = self.previous.as_ref().and_then(|record| record.held_trash);
        let counted = self
            .boundary
            .as_ref()
            .and_then(|boundary| boundary.validate().ok())
            .and_then(|guard| guard.held_trash(budget).ok());
        record.held_trash = match counted {
            Some(held) if held.entries == 0 => None,
            Some(held) => Some(held),
            None => previous,
        };
        if record.held_trash != previous {
            log(held_trash_line(&self.root, record.held_trash));
        }
    }
}

/// The log line for a changed count: where the copies are and that only a
/// person removes them.
fn held_trash_line(root: &std::path::Path, held: Option<HeldTrash>) -> String {
    let trash = root.join(".build/reclaim");
    match held {
        Some(HeldTrash { entries, bytes, bytes_partial }) => format!(
            "workspace reclaim: {} holds {entries} held {} ({}{}) staged for manual recovery; Build never deletes them",
            trash.display(),
            if entries == 1 { "copy" } else { "copies" },
            human_bytes(bytes),
            if bytes_partial { ", partial size" } else { "" },
        ),
        None => format!("workspace reclaim: {} holds no held copies now", trash.display()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reclaim::containment::{StorageAnchor, WorkspaceBoundary};
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::{fs, time::Duration};

    fn budget(entries: u64) -> Budget {
        Budget::new(entries, Duration::from_secs(30), Default::default())
    }

    fn subject() -> (tempfile::TempDir, Subject) {
        let tmp = tempfile::tempdir().unwrap();
        let storage = tmp.path().join("managed");
        let root = storage.join("project/workspace");
        fs::create_dir_all(root.join(".build/reclaim/held-first")).unwrap();
        let anchor = StorageAnchor::new(&storage);
        anchor.capture_workspace(&root).unwrap();
        let boundary = WorkspaceBoundary::new(anchor, &root, vec![]).unwrap();
        let subject = Subject {
            workspace_id: "workspace".into(),
            project_id: "project".into(),
            name: "workspace".into(),
            root,
            boundary: Some(boundary),
            repositories: vec![],
            holds: vec![],
            tasks: vec![],
            conversation_activity_ms: None,
            previous: None,
        };
        (tmp, subject)
    }

    #[test]
    fn a_finished_entry_count_is_reported_when_the_byte_walk_runs_out() {
        let (_tmp, mut subject) = subject();
        let trash = subject.root.join(".build/reclaim");
        let mut previous = LifecycleRecord::default();
        subject.count_held_trash(&mut previous, &budget(100));
        assert_eq!(previous.held_trash.unwrap().entries, 1);
        subject.previous = Some(previous);

        fs::create_dir(trash.join("held-second")).unwrap();
        fs::write(trash.join("held-second/payload"), [42; 4096]).unwrap();
        fs::create_dir(trash.join("released")).unwrap();
        let mut current = LifecycleRecord::default();
        let mut lines = Vec::new();
        // Five dirents, including dot entries, leave one step for the byte walk.
        subject.count_held_trash_with_log(&mut current, &budget(6), |line| lines.push(line));
        let held = serde_json::to_value(current.held_trash).unwrap();
        assert_eq!(held["entries"], 2);
        assert_eq!(held["bytes_partial"], true);
        assert!(held["bytes"].as_u64().is_some());
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains("partial"), "{}", lines[0]);
        assert!(trash.join("held-second/payload").is_file());

        subject.previous = None;
        let mut first = LifecycleRecord::default();
        let mut first_logs = Vec::new();
        subject.count_held_trash_with_log(&mut first, &budget(6), |line| first_logs.push(line));
        assert_eq!(first.held_trash, current.held_trash);
        assert_eq!(first_logs, lines);
    }

    #[test]
    fn an_unreadable_trash_keeps_the_previous_count_without_logging() {
        let (_tmp, mut subject) = subject();
        let trash = subject.root.join(".build/reclaim");
        let mut previous = LifecycleRecord::default();
        let mut initial_logs = Vec::new();
        subject
            .count_held_trash_with_log(&mut previous, &budget(100), |line| initial_logs.push(line));
        let reported = previous.held_trash.unwrap();
        assert_eq!(reported.entries, 1);
        assert_eq!(initial_logs.len(), 1);
        subject.previous = Some(previous);

        fs::create_dir(trash.join("held-second")).unwrap();
        let permissions = fs::metadata(&trash).unwrap().permissions();
        fs::set_permissions(&trash, fs::Permissions::from_mode(0o000)).unwrap();
        let mut current = LifecycleRecord::default();
        let mut logs = Vec::new();
        if fs::read_dir(&trash).is_ok() {
            // A privileged test runner can read mode 000. A symlink is also
            // unreadable through the same no-follow containment boundary.
            let moved = trash.with_file_name("privileged-trash");
            fs::rename(&trash, &moved).unwrap();
            fs::set_permissions(&moved, permissions).unwrap();
            std::os::unix::fs::symlink(moved, trash).unwrap();
            subject.count_held_trash_with_log(&mut current, &budget(100), |line| logs.push(line));
        } else {
            subject.count_held_trash_with_log(&mut current, &budget(100), |line| logs.push(line));
            fs::set_permissions(trash, permissions).unwrap();
        }
        assert_eq!(current.held_trash, Some(reported));
        assert!(logs.is_empty(), "{logs:?}");
    }

    #[test]
    fn the_line_names_the_trash_the_count_and_the_size() {
        let line = held_trash_line(
            Path::new("/ws"),
            Some(HeldTrash {
                entries: 2,
                bytes: 3 * 1024 * 1024,
                bytes_partial: false,
            }),
        );
        assert!(
            line.contains("/ws/.build/reclaim holds 2 held copies"),
            "{line}"
        );
        assert!(line.contains(&human_bytes(3 * 1024 * 1024)), "{line}");
        assert!(line.contains("staged for manual recovery"), "{line}");
    }

    #[test]
    fn one_copy_is_singular_and_none_says_cleared() {
        let one = held_trash_line(
            Path::new("/ws"),
            Some(HeldTrash {
                entries: 1,
                bytes: 4096,
                bytes_partial: false,
            }),
        );
        assert!(one.contains("holds 1 held copy ("), "{one}");
        let none = held_trash_line(Path::new("/ws"), None);
        assert!(none.contains("holds no held copies now"), "{none}");
    }
}
