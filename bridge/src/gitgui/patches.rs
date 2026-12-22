use super::history::{open_repo, truncate_at_utf8_boundary, GIT_SHOW_MAX_PATCH_BYTES};
use super::status::{changed_files_options, native_entry_path, ContentKeys};
use crate::body_page::{text_page, BodyRange};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub const GIT_DIFF_MAX_PATHS: usize = 50;

/// The most bytes of patch one `git.diff` answer may carry, across all its
/// files. The per-file cap alone does not bound the answer:
/// [`GIT_DIFF_MAX_PATHS`] files at [`GIT_SHOW_MAX_PATCH_BYTES`] each is
/// 50 MiB, and the DataChannel refuses a reassembly over `MAX_REASSEMBLED_BYTES`
/// (8 MiB, `rtc/chunk.rs`) — which base64-after-encryption reaches at roughly
/// 6 MiB of plaintext. The budget is spent in request order.
pub const GIT_DIFF_MAX_ANSWER_BYTES: usize = 4 * 1_048_576;

/// `git.diff` — the uncommitted patch of each of `paths`, with the content key
/// each body should be cached under.
///
/// Answers in request order, one entry per asked path: a path with no change
/// answers an empty patch and its key, a path more than one file displays as
/// answers `ambiguous` and neither body, each patch is capped at
/// [`GIT_SHOW_MAX_PATCH_BYTES`], and the answer as a whole is capped at
/// [`GIT_DIFF_MAX_ANSWER_BYTES`] — a shortened patch carries `truncated`.
pub fn file_patches(repo_path: &Path, paths: &[String]) -> Result<Value, String> {
    file_patches_capped(
        repo_path,
        paths,
        GIT_SHOW_MAX_PATCH_BYTES,
        GIT_DIFF_MAX_ANSWER_BYTES,
    )
}

/// `git.diff` with a `range` (#95): one page of ONE path's patch, under the
/// same content key the whole read answers. The per-file and per-answer caps
/// give way to the page's own.
pub fn file_patch_page(
    repo_path: &Path,
    paths: &[String],
    range: BodyRange,
) -> Result<Value, String> {
    reject_unreadable_paths(paths)?;
    let [path] = paths else {
        return Err("git.diff takes one path with a range".to_string());
    };
    let asked = AskedPatches::read(repo_path, paths)?;
    if asked.is_ambiguous(path) {
        return Ok(json!({ "files": [ambiguous_file(path)] }));
    }
    let (page, span) = text_page(asked.patch(path), range);
    Ok(json!({ "files": [{
        "path": path,
        "content_key": asked.content_key(path),
        "patch": page,
        "truncated": false,
        "range": span,
    }] }))
}

/// [`file_patches`] with both caps injectable, so a test exercises the
/// truncation paths without megabytes of fixture.
pub(super) fn file_patches_capped(
    repo_path: &Path,
    paths: &[String],
    max_patch_bytes: usize,
    max_answer_bytes: usize,
) -> Result<Value, String> {
    reject_unreadable_paths(paths)?;
    let asked = AskedPatches::read(repo_path, paths)?;
    let mut unspent = max_answer_bytes;
    let mut files: Vec<Value> = Vec::with_capacity(paths.len());
    for path in paths {
        if asked.is_ambiguous(path) {
            files.push(ambiguous_file(path));
            continue;
        }
        let (patch, truncated) =
            truncate_at_utf8_boundary(asked.patch(path).to_string(), max_patch_bytes.min(unspent));
        unspent -= patch.len();
        files.push(json!({
            "path": path,
            "content_key": asked.content_key(path),
            "patch": patch,
            "truncated": truncated,
        }));
    }
    Ok(json!({ "files": files }))
}

/// The answer for a readable path more than one file displays as: no patch, and
/// a key no status row carries, so it never reads as any one file's body.
fn ambiguous_file(path: &str) -> Value {
    json!({
        "path": path,
        "content_key": "",
        "patch": "",
        "truncated": false,
        "ambiguous": true,
    })
}

/// The patch and content key of each path a reader asked for by its readable
/// name, and which of those names more than one file displays as.
struct AskedPatches {
    ambiguous: HashSet<String>,
    keys: HashMap<String, String>,
    patches: HashMap<String, String>,
}

impl AskedPatches {
    fn read(repo_path: &Path, paths: &[String]) -> Result<Self, String> {
        let repo = open_repo(repo_path)?;
        let (native_paths, ambiguous) = native_paths_of(&repo, paths)?;
        let mut asked = AskedPatches {
            ambiguous,
            keys: HashMap::new(),
            patches: HashMap::new(),
        };
        // libgit2 takes an empty pathspec for every path there is.
        if native_paths.is_empty() {
            return Ok(asked);
        }
        asked.keys = content_keys_for_paths(&repo, &native_paths)?;
        let natives: Vec<PathBuf> = native_paths.into_values().collect();
        asked.patches = crate::diff::patch_for_paths(repo_path, &natives)
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|file| (file.path, file.patch))
            .collect();
        Ok(asked)
    }

    fn is_ambiguous(&self, path: &str) -> bool {
        self.ambiguous.contains(path)
    }

    fn patch(&self, path: &str) -> &str {
        self.patches.get(path).map_or("", String::as_str)
    }

    fn content_key(&self, path: &str) -> &str {
        self.keys.get(path).map_or("", String::as_str)
    }
}

/// The fence `git.diff` reads paths through. It is the pair of predicates
/// [`stageable_paths`] is built from, but both are fatal here: `git.diff`
/// answers every path it is asked for, in order, so a path it cannot read is
/// an error rather than a dropped answer nobody can align.
fn reject_unreadable_paths(paths: &[String]) -> Result<(), String> {
    if paths.is_empty() || paths.len() > GIT_DIFF_MAX_PATHS {
        return Err(format!(
            "git.diff takes 1 to {GIT_DIFF_MAX_PATHS} paths, got {}",
            paths.len()
        ));
    }
    for path in paths {
        if !crate::plan::is_worktree_contained_path(path) {
            return Err(format!("path escapes the worktree: {path}"));
        }
        if crate::diff::is_mcp_config(path) {
            return Err(format!("path is not readable through git.diff: {path}"));
        }
    }
    Ok(())
}

/// The path git holds for each of `paths`, by the readable path a status row
/// showed, and the readable paths that could mean more than one file. The two
/// kinds of path differ only where bytes that are not UTF-8 were replaced, so
/// only a path holding a replacement character costs a walk.
fn native_paths_of(
    repo: &git2::Repository,
    paths: &[String],
) -> Result<(HashMap<String, PathBuf>, HashSet<String>), String> {
    let changed = if paths
        .iter()
        .any(|path| path.contains(char::REPLACEMENT_CHARACTER))
    {
        changed_files_by_readable_path(repo)?
    } else {
        HashMap::new()
    };
    let worktree_root = repo.workdir().unwrap_or_else(|| repo.path());
    let mut native_paths = HashMap::new();
    let mut ambiguous = HashSet::new();
    for path in paths {
        let literal = PathBuf::from(path);
        let changed = changed.get(path).map_or(&[][..], Vec::as_slice);
        // A file really named this counts even when it has not changed.
        let another_is_literal = !changed.contains(&literal)
            && std::fs::symlink_metadata(worktree_root.join(&literal)).is_ok();
        match changed {
            [] => native_paths.insert(path.clone(), literal),
            [only] if !another_is_literal => native_paths.insert(path.clone(), only.clone()),
            _ => {
                ambiguous.insert(path.clone());
                None
            }
        };
    }
    Ok((native_paths, ambiguous))
}

/// Every changed file, under the readable path its status row shows.
fn changed_files_by_readable_path(
    repo: &git2::Repository,
) -> Result<HashMap<String, Vec<PathBuf>>, String> {
    let statuses = repo
        .statuses(Some(&mut changed_files_options()))
        .map_err(|e| e.to_string())?;
    let mut changed: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for entry in statuses.iter() {
        changed
            .entry(String::from_utf8_lossy(entry.path_bytes()).into_owned())
            .or_default()
            .push(native_entry_path(&entry));
    }
    Ok(changed)
}

/// The content key of each of `native_paths`, from a status walk restricted to
/// them. A path the walk does not report is unchanged, and keys off its file on
/// disk.
fn content_keys_for_paths(
    repo: &git2::Repository,
    native_paths: &HashMap<String, PathBuf>,
) -> Result<HashMap<String, String>, String> {
    let keys = ContentKeys::of(repo);
    let mut opts = changed_files_options();
    opts.disable_pathspec_match(true);
    for native_path in native_paths.values() {
        opts.pathspec(native_path.as_path());
    }
    let statuses = repo.statuses(Some(&mut opts)).map_err(|e| e.to_string())?;
    let mut found: HashMap<String, String> = statuses
        .iter()
        .map(|entry| {
            let path = String::from_utf8_lossy(entry.path_bytes()).into_owned();
            (path, keys.key_for(&native_entry_path(&entry), &entry))
        })
        .collect();
    for (path, native_path) in native_paths {
        found
            .entry(path.clone())
            .or_insert_with(|| keys.key_off_disk(native_path));
    }
    Ok(found)
}
