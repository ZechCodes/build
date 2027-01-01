//! A patch retains pointers into its input until it has finished printing.
//! Truncate precisely in that interval instead of racing the test scheduler.

use super::*;
use crate::git_fixture::{
    environment::isolated_git_test, git_in, init_repo, init_repo_with_readme,
};
use std::fs;
use std::time::Instant;

#[test]
fn truncating_worktree_during_patch_render_keeps_the_reader_alive() {
    isolated_git_test!();
    crate::core_dump::protect_credentials().unwrap();
    let (_dir, root) = init_repo();
    let file = root.join("README.md");
    fs::write(&file, "a line of text\n".repeat(128 * 1024) + "last line\n").unwrap();

    // Same two steps as patch_for_paths. An old file-backed patch faults
    // on a page beyond EOF in to_buf, killing just this test subprocess.
    let repo = git2::Repository::open(&root).unwrap();
    let tree = head_tree_if_born(&repo).unwrap();
    let diff = repo
        .diff_tree_to_workdir_with_index(tree.as_ref(), Some(&mut dirty_workdir_options(true)))
        .unwrap();
    let mut patch = git2::Patch::from_diff(&diff, 0).unwrap().unwrap();
    fs::write(&file, "replacement\n").unwrap();
    assert!(patch.to_buf().unwrap().ends_with(b"+last line\n"));
    let next = patch_for_paths(&root, &["README.md"]).unwrap();
    assert!(next[0].patch.ends_with("+replacement\n"));
}

#[test]
fn packed_repository_reads_keep_no_file_mappings() {
    let (_dir, root) = init_repo();
    git_in(&root, &["gc", "--quiet"]);
    let repo = git2::Repository::open(&root).unwrap();
    let tree = base_tree(&repo, "main").unwrap();
    assert_eq!(tree.len(), 1);
    let maps = fs::read_to_string("/proc/self/maps").unwrap();
    assert!(
        !maps.contains(root.to_str().unwrap()),
        "mapped repository data"
    );
}

#[test]
#[ignore = "local before/after diff measurements"]
fn dirty_diff_timings() {
    for size in [4096, 3 * 1024 * 1024] {
        let dir = tempfile::tempdir().unwrap();
        let body = "123456789abcdef\n".repeat(size / 16);
        let root = init_repo_with_readme(dir.path(), "repo", &body);
        let file = root.join("README.md");
        git_in(&root, &["gc", "--quiet"]);
        fs::write(file, body + "one more line\n").unwrap();

        let patch = || {
            assert_eq!(
                diff_against_base(&root, "main").unwrap().stat().insertions,
                1
            )
        };
        let stat = || {
            let (result, counts) =
                spy::line_counts_in(|| stat_against_base(&root, "main").unwrap());
            assert_eq!(result.insertions, 1);
            assert_eq!(counts, 1);
        };
        for (name, read) in [("patch", &patch as &dyn Fn()), ("stat", &stat)] {
            let mut samples = Vec::new();
            for _ in 0..31 {
                fs::File::options()
                    .write(true)
                    .open(root.join("README.md"))
                    .unwrap()
                    .set_modified(std::time::SystemTime::now())
                    .unwrap();
                let start = Instant::now();
                read();
                samples.push(start.elapsed());
            }
            samples.sort();
            eprintln!("{size} {name} p50={:?} p95={:?}", samples[15], samples[29]);
        }
    }
}
