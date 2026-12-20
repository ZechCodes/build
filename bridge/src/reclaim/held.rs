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
}

impl Subject {
    /// Count the held trash onto `record`. A walk that could not finish
    /// keeps the last count rather than reporting nothing held.
    pub fn count_held_trash(&self, record: &mut LifecycleRecord, budget: &Budget) {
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
            eprintln!("{}", held_trash_line(&self.root, record.held_trash));
        }
    }
}

/// The log line for a changed count: where the copies are and that only a
/// person removes them.
fn held_trash_line(root: &std::path::Path, held: Option<HeldTrash>) -> String {
    let trash = root.join(".build/reclaim");
    match held {
        Some(HeldTrash { entries, bytes }) => format!(
            "workspace reclaim: {} holds {entries} held {} ({}) staged for manual recovery; Build never deletes them",
            trash.display(),
            if entries == 1 { "copy" } else { "copies" },
            human_bytes(bytes),
        ),
        None => format!("workspace reclaim: {} holds no held copies now", trash.display()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn the_line_names_the_trash_the_count_and_the_size() {
        let line = held_trash_line(
            Path::new("/ws"),
            Some(HeldTrash {
                entries: 2,
                bytes: 3 * 1024 * 1024,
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
            }),
        );
        assert!(one.contains("holds 1 held copy ("), "{one}");
        let none = held_trash_line(Path::new("/ws"), None);
        assert!(none.contains("holds no held copies now"), "{none}");
    }
}
