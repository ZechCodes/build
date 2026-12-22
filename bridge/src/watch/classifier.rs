//! What a raw filesystem path means to a checkout: which of them its readers
//! are told about, and which can move the counts taken from it.

use super::{metadata, worktree_metadata, Burst};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::Event;
use std::collections::BTreeSet;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

/// What the watcher does with a change. Named so the classification is a pure
/// function over a path and the tests can pin every rule without a bus.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Class {
    /// Metadata movement only: note `git`, name no file.
    Git,
    /// A working-tree path, relative to the root, plus `git`.
    File(String),
    /// Noise. Nothing is noted.
    Drop,
}

/// The root and its ignore rules — everything needed to turn a raw path into a
/// [`Class`].
pub(super) struct Classifier {
    pub(super) root: PathBuf,
    pub(super) metadata: BTreeSet<PathBuf>,
    /// The root's `.gitignore` and `.git/info/exclude`.
    ignores: Gitignore,
    /// The user's global excludes (`core.excludesFile`).
    global: Gitignore,
    /// The files `ignores` was read from.
    ignore_files: Vec<PathBuf>,
    /// This checkout's own Git directory, which a linked worktree keeps apart
    /// from the common one it shares.
    own_git: Option<PathBuf>,
    /// Ignored directories with a tracked file somewhere beneath them.
    tracked: BTreeSet<PathBuf>,
}

impl Classifier {
    /// Build the matcher once, at start. Re-reading the rules per event would
    /// put file I/O on the watcher thread, which is the thing this module
    /// refuses to do, so an edit to them ends this watcher's coverage instead
    /// ([`loses_coverage`](Self::loses_coverage)).
    pub(super) fn for_root(root: &Path) -> Classifier {
        let repository = git2::Repository::open(root).ok();
        let mut ignore_files = vec![root.join(".gitignore")];
        if let Some(repository) = &repository {
            let common = repository.commondir();
            let common = common.canonicalize().unwrap_or_else(|_| common.into());
            ignore_files.push(common.join("info/exclude"));
        }
        let mut builder = GitignoreBuilder::new(root);
        for file in &ignore_files {
            // `add` returns the error rather than failing: a repository with
            // no `.gitignore` is the common case, and an unreadable one must
            // not cost the worktree its watcher.
            builder.add(file);
        }
        let ignores = builder.build().unwrap_or_else(|_| Gitignore::empty());
        let (global, _) = Gitignore::global();
        let mut classifier = Classifier {
            root: root.to_path_buf(),
            metadata: metadata::metadata_roots(root).unwrap_or_default(),
            ignores,
            global,
            ignore_files,
            own_git: repository
                .as_ref()
                .and_then(|repository| repository.path().canonicalize().ok()),
            tracked: BTreeSet::new(),
        };
        classifier.tracked = repository
            .map(|repository| classifier.ignored_dirs_with_tracked_files(&repository))
            .unwrap_or_default();
        classifier
    }

    /// Git counts a tracked file wherever it sits, so the ignored directories
    /// leading to one are watched like any other.
    fn ignored_dirs_with_tracked_files(&self, repository: &git2::Repository) -> BTreeSet<PathBuf> {
        let Ok(index) = repository.index() else {
            return BTreeSet::new();
        };
        let parents: BTreeSet<PathBuf> = index
            .iter()
            .filter_map(|entry| {
                let path = Path::new(std::ffi::OsStr::from_bytes(&entry.path));
                path.parent().map(Path::to_path_buf)
            })
            .collect();
        parents
            .iter()
            .flat_map(|parent| parent.ancestors())
            .filter(|dir| !dir.as_os_str().is_empty() && self.is_ignored_dir(dir))
            .map(Path::to_path_buf)
            .collect()
    }

    /// Fold every path of one raw event into the burst.
    pub(super) fn absorb(&self, burst: &mut Burst, paths: &[PathBuf]) {
        for path in paths {
            match self.classify(path) {
                Class::Drop => {}
                Class::Git => burst.git = true,
                Class::File(relative) => {
                    burst.git = true;
                    burst.files.insert(relative);
                }
            }
        }
    }

    /// What one raw path means.
    pub(super) fn classify(&self, path: &Path) -> Class {
        for root in self.metadata.iter().rev() {
            if let Ok(relative) = path.strip_prefix(root) {
                return classify_git_metadata(relative);
            }
        }
        let Ok(relative) = path.strip_prefix(&self.root) else {
            return Class::Drop; // outside the worktree; not ours to report
        };
        if let Ok(inside_git) = relative.strip_prefix(".git") {
            return classify_git_metadata(inside_git);
        }
        let text = slash_path(relative);
        if text.is_empty() {
            return Class::Drop; // the root itself
        }
        if self.is_ignored(relative) {
            return Class::Git;
        }
        Class::File(text)
    }

    /// Whether a change at this path can move a count taken from the checkout.
    /// Branch tips are left out: whoever keeps a count compares the tips it
    /// was measured between, and a commit on one branch would otherwise
    /// disturb every checkout sharing the repository.
    pub(super) fn moves_counts(&self, path: &Path) -> bool {
        if self.classify(path) == Class::Drop {
            return false;
        }
        let inside_git = self
            .metadata
            .iter()
            .rev()
            .find_map(|root| Some((root, path.strip_prefix(root).ok()?)));
        match inside_git {
            None => true,
            Some((root, relative)) if self.own_git.as_ref() == Some(root) => {
                !is_git_bookkeeping(relative)
            }
            Some((_, relative)) => is_shared_git_state(relative),
        }
    }

    /// Why this event leaves the wrong directories watched, if it does.
    pub(super) fn loses_coverage(&self, event: &Event) -> Option<&'static str> {
        if event.need_rescan() {
            return Some("events were dropped");
        }
        for (index, path) in event.paths.iter().enumerate() {
            if self.ignore_files.contains(path) {
                return Some("the ignore rules changed");
            }
            if *path == self.root && worktree_metadata::removal(&event.kind, index) {
                return Some("the checkout was moved or removed");
            }
        }
        None
    }

    /// Whether the walk leaves this directory, and everything in it, alone.
    pub(super) fn skips_dir(&self, relative: &Path) -> bool {
        self.is_ignored_dir(relative) && !self.tracked.contains(relative)
    }

    /// Ignored by the root's rules or by the user's global excludes. Parents
    /// count: `node_modules/` ignores everything beneath it.
    pub(super) fn is_ignored(&self, relative: &Path) -> bool {
        self.matched(relative, false)
    }

    /// The same question for a directory, which a rule like `target/` names
    /// only when asked about a directory.
    fn is_ignored_dir(&self, relative: &Path) -> bool {
        self.matched(relative, true)
    }

    fn matched(&self, relative: &Path, is_dir: bool) -> bool {
        self.ignores
            .matched_path_or_any_parents(relative, is_dir)
            .is_ignore()
            || self
                .global
                .matched_path_or_any_parents(relative, is_dir)
                .is_ignore()
    }
}

/// A path under `.git/`, relative to `.git/` itself. `index`, `HEAD`, `refs/`,
/// `MERGE_HEAD` and `logs/HEAD` are real movement; loose-object writes and any
/// lock file are the churn every one of those writes drags behind it.
fn classify_git_metadata(inside_git: &Path) -> Class {
    let text = slash_path(inside_git);
    if text.is_empty() {
        return Class::Drop; // the `.git` directory's own mtime
    }
    if text.ends_with(".lock") || worktree_metadata::excluded(inside_git) {
        return Class::Drop;
    }
    Class::Git
}

/// What Git writes in a checkout's own directory without moving any count, or
/// beside a branch tip that says the same.
fn is_git_bookkeeping(inside_git: &Path) -> bool {
    [
        "refs/heads",
        "logs",
        "FETCH_HEAD",
        "ORIG_HEAD",
        "COMMIT_EDITMSG",
    ]
    .iter()
    .any(|path| inside_git.starts_with(path))
}

/// The part of a common directory a linked worktree's counts are read from.
/// The rest of it belongs to the repository's main checkout.
fn is_shared_git_state(inside_git: &Path) -> bool {
    !is_git_bookkeeping(inside_git)
        && ["refs", "packed-refs", "config", "info"]
            .iter()
            .any(|path| inside_git.starts_with(path))
}

/// A relative path as the wire spells it: `/`-separated, never `\`.
pub(super) fn slash_path(relative: &Path) -> String {
    relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}
