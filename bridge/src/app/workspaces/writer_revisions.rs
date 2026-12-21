//! Revisions a lock-free check holds against new writer reservations.
//!
//! Work that runs under a Git fence cannot wait for app state to ask whether
//! another verb reserved its paths meanwhile. It captures a revision per path
//! (and per pending directory row) under app state instead; reserving a
//! writer over that path drops the revision, so the fenced check refuses.
use crate::workspace::{TopologyRegistration, TopologyRevision};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(in crate::app) struct WriterRevisions {
    paths: HashMap<PathBuf, TopologyRegistration>,
    rows: HashMap<String, TopologyRegistration>,
}

impl WriterRevisions {
    /// The revision of a canonical path, dropped when a writer reserves the
    /// path or a folder that holds it.
    pub(in crate::app) fn path(&mut self, path: &Path) -> TopologyRevision {
        observed(&mut self.paths, path.to_path_buf())
    }

    /// The revision of a pending directory row's entity.
    pub(in crate::app) fn row(&mut self, entity_id: &str) -> TopologyRevision {
        observed(&mut self.rows, entity_id.to_owned())
    }

    pub(in crate::app) fn reserve_paths(&mut self, reserved: &[PathBuf]) {
        self.paths
            .retain(|path, _| !reserved.iter().any(|root| path.starts_with(root)));
    }

    pub(in crate::app) fn reserve_row(&mut self, entity_id: &str) {
        self.rows.remove(entity_id);
    }
}

fn observed<K: Eq + std::hash::Hash>(
    registrations: &mut HashMap<K, TopologyRegistration>,
    key: K,
) -> TopologyRevision {
    if let Some(registration) = registrations.get(&key) {
        return registration.revision();
    }
    registrations.retain(|_, registration| registration.has_observers());
    registrations.entry(key).or_default().revision()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reservation_drops_the_paths_it_covers_and_keeps_others() {
        let mut revisions = WriterRevisions::default();
        let inside = revisions.path(Path::new("/work/one/src"));
        let outside = revisions.path(Path::new("/work/two"));
        revisions.reserve_paths(&[PathBuf::from("/work/one")]);
        assert!(!inside.is_current());
        assert!(outside.is_current());
        assert!(revisions.path(Path::new("/work/one/src")).is_current());
        assert!(
            !inside.is_current(),
            "a fresh capture never revives an old one"
        );
    }

    #[test]
    fn a_row_reservation_drops_only_that_entity() {
        let mut revisions = WriterRevisions::default();
        let edited = revisions.row("source-a");
        let other = revisions.row("source-b");
        revisions.reserve_row("source-a");
        assert!(!edited.is_current());
        assert!(other.is_current());
    }
}
