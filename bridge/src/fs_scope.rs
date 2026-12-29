//! Canonical containment checks for paths inside a filesystem scope.

use std::path::{Component, Path, PathBuf};

/// True iff `path` stays inside whatever directory it is joined under: it is
/// non-empty, relative, and made only of normal components — no `..`, no `.`
/// segments, no root. This is the fence that keeps agent-supplied paths (the
/// manifest echo, `plan_path`) from escaping the worktree or the store's docs
/// dir; a naive prefix check alone would accept
/// `.build/plan/../../../etc/passwd`.
pub fn is_worktree_contained_path(path: &str) -> bool {
    !path.is_empty()
        && Path::new(path)
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

/// Resolve a client-supplied relative `path` under a worktree-backed `root`,
/// fenced on both ends (spec §4.1): the lexical fence
/// (`is_worktree_contained_path` — no `..`, no root, no non-Normal component)
/// PLUS canonical containment, which is what actually defeats a symlink
/// pointing outside the root (a symlink's own path components are all
/// Normal, so the lexical fence alone cannot catch it). `path` empty means
/// the scope root itself. Returns the joined (not canonicalized) path — safe
/// to use for further fs calls once containment is established.
pub(crate) fn fenced_scope_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    if !path.is_empty() && !is_worktree_contained_path(path) {
        return Err("path escapes the worktree".to_string());
    }
    let joined = if path.is_empty() {
        root.to_path_buf()
    } else {
        root.join(path)
    };
    let canonical_root =
        std::fs::canonicalize(root).map_err(|e| format!("cannot resolve scope root: {e}"))?;
    let canonical_target =
        std::fs::canonicalize(&joined).map_err(|e| format!("cannot read {path}: {e}"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("path escapes the worktree".to_string());
    }
    Ok(joined)
}

/// Reserve the whole component even on a case-sensitive volume and before
/// creation. Skip the HFS+ ignorables from Git's utf8.c (next_hfs_char).
/// Include dotted and dotless I and the decomposed dotted spelling.
pub(crate) fn is_git_metadata_name(name: &str) -> bool {
    if name.is_ascii() {
        return name.eq_ignore_ascii_case(".git");
    }
    let folded: String = name
        .chars()
        .filter(|c| {
            !matches!(
                c,
                '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}'
            )
        })
        .map(|c| match c {
            '\u{130}' | '\u{131}' => 'i',
            _ => c.to_ascii_lowercase(),
        })
        .collect();
    matches!(folded.as_str(), ".git" | ".gi\u{307}t")
}

/// Ask the mounted filesystem as well. A name the volume equates with
/// .git resolves to the same object, even if our spelling rules miss it.
/// Compare in the held parent, without following a .git symlink.
#[cfg(unix)]
pub(crate) fn refuse_git_alias(
    parent: &std::fs::File,
    entry: &rustix::fs::Stat,
) -> Result<(), String> {
    use rustix::fs::{statat, AtFlags};
    match statat(parent, ".git", AtFlags::SYMLINK_NOFOLLOW) {
        Ok(git) if (git.st_dev, git.st_ino) == (entry.st_dev, entry.st_ino) => {
            Err("refusing to edit git metadata".into())
        }
        Ok(_) | Err(rustix::io::Errno::NOENT) => Ok(()),
        Err(error) => Err(format!("cannot check git metadata: {error}")),
    }
}

#[cfg(unix)]
pub(crate) fn check_opened_entry(
    parent: &std::fs::File,
    file: &std::fs::File,
) -> Result<(), String> {
    let stat = rustix::fs::fstat(file).map_err(|e| format!("cannot inspect opened entry: {e}"))?;
    refuse_git_alias(parent, &stat)
}
