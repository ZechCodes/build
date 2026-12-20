//! A count is reused while the checkout and its base stand still, and never
//! past a change to either.

use super::spy::{let_the_clock_tick, line_counts_in, once_settled};
use super::tests::mixed_fixture;
use super::*;
use crate::git_fixture::git_in;
use std::path::PathBuf;

/// The mixed fixture on its own branch, so `main` stays where it is while the
/// checkout commits.
fn working_checkout() -> (tempfile::TempDir, PathBuf) {
    let (dir, repo) = mixed_fixture();
    git_in(&repo, &["checkout", "-q", "-b", "work"]);
    (dir, repo)
}

fn assert_recounted_after(change: impl FnOnce(&Path)) {
    let (_dir, repo) = working_checkout();
    assert_recounted_in(&repo, change);
}

/// Count, prove the count is reused, make `change`, and prove the next read
/// counts again and agrees with the rendered patch.
fn assert_recounted_in(repo: &Path, change: impl FnOnce(&Path)) {
    once_settled(|| {
        let first = stat_against_base(repo, "main").unwrap();
        let (again, counts) = line_counts_in(|| stat_against_base(repo, "main").unwrap());
        assert_eq!(counts, 0, "an unchanged checkout was counted again");
        assert_eq!(again, first);

        let_the_clock_tick();
        change(repo);

        let (stat, counts) = line_counts_in(|| stat_against_base(repo, "main").unwrap());
        assert_eq!(counts, 1, "the change was missed");
        assert_eq!(
            stat,
            diff_against_base(repo, "main").unwrap().stat(),
            "the count disagrees with the patch"
        );
    });
}

#[test]
fn an_unchanged_checkout_is_not_counted_again_on_any_surface() {
    let (_dir, repo) = working_checkout();
    let surfaces: [fn(&Path) -> DiffStat; 4] = [
        |repo| stat_uncommitted(repo).unwrap(),
        |repo| stat_against_head(repo).unwrap(),
        |repo| stat_against_base(repo, "main").unwrap(),
        |repo| stat_against_merge_base(repo, "main").unwrap(),
    ];
    once_settled(|| {
        let first = surfaces.map(|stat| stat(&repo));
        let (again, counts) = line_counts_in(|| surfaces.map(|stat| stat(&repo)));
        assert_eq!(counts, 0);
        assert_eq!(again, first);
        assert_eq!(first[0], diff_uncommitted(&repo).unwrap().stat());
    });
}

#[test]
fn readers_of_one_checkout_and_base_share_a_count() {
    let (dir, repo) = working_checkout();
    let link = dir.path().join("link");
    std::os::unix::fs::symlink(&repo, &link).unwrap();
    once_settled(|| {
        // HEAD, the base tip and the merge base are all one tree here.
        let (_, counts) = line_counts_in(|| {
            stat_uncommitted(&repo).unwrap();
            stat_against_base(&repo, "main").unwrap();
            stat_against_merge_base(&link, "main").unwrap();
        });
        assert_eq!(counts, 1);
    });
}

#[test]
fn an_edit_to_an_already_modified_file_is_counted() {
    assert_recounted_after(|repo| {
        std::fs::write(repo.join("tracked-modify.txt"), "one\ntwo\nthree\nfour\n").unwrap();
    });
}

#[test]
fn an_edit_to_a_clean_file_is_counted() {
    assert_recounted_after(|repo| {
        std::fs::write(repo.join("README.md"), "rewritten\n").unwrap();
    });
}

/// Git allows any bytes in a name, so the file has to be found by the name git
/// gives and not by a readable rendering of it. Both edits change the length
/// git has on record, so git reports them alike and only the file's metadata
/// tells them apart. Linux only: macOS refuses to create such a name.
#[cfg(target_os = "linux")]
#[test]
fn an_edit_to_a_file_whose_name_is_not_utf8_is_counted() {
    use std::os::unix::ffi::OsStrExt as _;

    let (_dir, repo) = crate::git_fixture::init_repo();
    let file = repo.join(std::ffi::OsStr::from_bytes(b"caf\xe9.txt"));
    std::fs::write(&file, "one\n").unwrap();
    git_in(&repo, &["add", "."]);
    git_in(&repo, &["commit", "-q", "-m", "oddly named"]);
    std::fs::write(&file, "one\ntwo\n").unwrap();

    assert_recounted_in(&repo, |_| {
        std::fs::write(&file, "one\ntwo\nthree\n").unwrap();
    });
}

/// Same length, and the old mtime put back: only the change time tells.
#[test]
fn a_same_size_edit_with_its_mtime_restored_is_counted() {
    for name in ["tracked-modify.txt", "untracked.txt"] {
        assert_recounted_after(|repo| {
            let path = repo.join(name);
            let before = std::fs::read(&path).unwrap();
            let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
            let joined: Vec<u8> = before
                .iter()
                .map(|byte| if *byte == b'\n' { b' ' } else { *byte })
                .collect();
            assert_ne!(joined, before);
            std::fs::write(&path, joined).unwrap();
            std::fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(modified)
                .unwrap();
        });
    }
}

#[test]
fn staging_is_counted() {
    assert_recounted_after(|repo| git_in(repo, &["add", "tracked-modify.txt"]));
    assert_recounted_after(|repo| git_in(repo, &["add", "untracked.txt"]));
}

#[test]
fn a_new_untracked_file_is_counted() {
    assert_recounted_after(|repo| {
        std::fs::create_dir(repo.join("fresh")).unwrap();
        std::fs::write(repo.join("fresh/note.txt"), "new\n").unwrap();
    });
}

#[test]
fn an_edited_untracked_file_is_counted() {
    assert_recounted_after(|repo| {
        std::fs::write(repo.join("untracked.txt"), "alpha\nbeta\ngamma\ndelta\n").unwrap();
    });
}

#[test]
fn a_deleted_untracked_file_is_counted() {
    assert_recounted_after(|repo| std::fs::remove_file(repo.join("untracked.txt")).unwrap());
}

#[test]
fn a_mode_change_is_counted() {
    use std::os::unix::fs::PermissionsExt as _;
    for name in ["README.md", "tracked-modify.txt", "untracked.txt"] {
        assert_recounted_after(|repo| {
            std::fs::set_permissions(repo.join(name), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        });
    }
}

#[test]
fn a_commit_is_counted() {
    let commit_everything = |repo: &Path| {
        git_in(repo, &["add", "-A"]);
        git_in(repo, &["commit", "-q", "-m", "work"]);
    };
    assert_recounted_after(commit_everything);

    let (_dir, repo) = working_checkout();
    once_settled(|| {
        stat_uncommitted(&repo).unwrap();
        commit_everything(&repo);
        assert_eq!(stat_uncommitted(&repo).unwrap(), DiffStat::default());
    });
}

#[test]
fn a_moved_base_is_counted() {
    assert_recounted_after(|repo| {
        git_in(repo, &["commit", "-q", "-m", "staged work"]);
        git_in(repo, &["branch", "-f", "main", "work"]);
    });
}

/// Line endings are normalized before lines are compared, so the setting
/// changes the count of a file nobody touched.
#[test]
fn a_changed_line_ending_setting_is_counted() {
    assert_recounted_after(|repo| git_in(repo, &["config", "core.autocrlf", "input"]));
}

/// An edit inside a submodule need not touch anything the outer checkout can
/// see cheaply, so a checkout with a changed submodule is always counted.
#[test]
fn a_checkout_with_a_changed_submodule_is_always_counted() {
    let (_dir, repo) = working_checkout();
    let inner = crate::git_fixture::init_repo_with_readme(&repo, "inner", "inner\n");
    assert!(inner.starts_with(&repo));
    git_in(&repo, &["add", "inner"]);
    once_settled(|| {
        let (stats, counts) = line_counts_in(|| {
            [
                stat_uncommitted(&repo).unwrap(),
                stat_uncommitted(&repo).unwrap(),
            ]
        });
        assert_eq!(counts, 2);
        assert_eq!(stats[0], stats[1]);
    });
}

/// A second edit can land in the same clock tick as the one just counted and
/// leave every piece of metadata alike, so a fresh edit is not trusted yet.
#[test]
fn a_file_written_moments_ago_is_counted_again() {
    let (_dir, repo) = working_checkout();
    std::fs::write(repo.join("untracked.txt"), "just now\n").unwrap();
    let (_, counts) = line_counts_in(|| {
        stat_uncommitted(&repo).unwrap();
        stat_uncommitted(&repo).unwrap();
    });
    assert_eq!(counts, 2);
}
