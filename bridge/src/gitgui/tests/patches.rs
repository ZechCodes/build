// Exact test bodies moved from the former inline test module.
use super::*;

#[test]
fn a_files_patch_is_answered_for_every_asked_path_in_order() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    std::fs::write(repo.join("new.txt"), "a\nb\n").unwrap();
    std::fs::write(repo.join("README.md"), "# project\nedit\n").unwrap();

    let answer = file_patches(&repo, &["new.txt".to_string(), "README.md".to_string()]).unwrap();
    let files = answer["files"].as_array().unwrap();

    assert_eq!(files.len(), 2);
    assert_eq!(files[0]["path"], "new.txt");
    assert!(files[0]["patch"].as_str().unwrap().contains("+a"));
    assert_eq!(files[0]["truncated"], false);
    assert_eq!(files[1]["path"], "README.md");
    assert!(files[1]["patch"].as_str().unwrap().contains("+edit"));

    let status = status_payload(&repo).unwrap();
    let readme = status["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["path"] == "README.md")
        .unwrap();
    assert_eq!(
        files[1]["content_key"], readme["content_key"],
        "one file, one key on both verbs"
    );
}
/// `git.diff` answers every path it is asked for, in order, so a path it
/// cannot read is an error rather than a silently dropped answer.
#[test]
fn a_path_git_diff_cannot_read_is_an_error_not_a_gap() {
    let (_dir, repo) = crate::git_fixture::init_repo();

    assert!(file_patches(&repo, &["../evil".to_string()])
        .unwrap_err()
        .contains("escapes the worktree"));
    assert!(file_patches(&repo, &[".build/mcp.json".to_string()])
        .unwrap_err()
        .contains("not readable through git.diff"));
    assert!(file_patches(&repo, &[]).is_err());
    let too_many: Vec<String> = (0..=GIT_DIFF_MAX_PATHS)
        .map(|n| format!("f{n}.txt"))
        .collect();
    assert!(file_patches(&repo, &too_many).is_err());
}
#[test]
fn a_patch_past_the_cap_is_truncated_and_flagged() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    std::fs::write(repo.join("big.txt"), "line\n".repeat(500)).unwrap();

    let answer = file_patches_capped(
        &repo,
        &["big.txt".to_string()],
        200,
        GIT_DIFF_MAX_ANSWER_BYTES,
    )
    .unwrap();
    let file = &answer["files"][0];

    assert_eq!(file["truncated"], true);
    assert!(file["patch"].as_str().unwrap().len() <= 200);
}
/// The per-file cap is not the whole story: 50 files at 1 MiB each would be
/// 50 MiB, eight times what a relay frame holds. One budget is spent in
/// request order, and the files past it answer empty and flagged.
#[test]
fn one_answer_budget_is_spent_across_the_files_in_request_order() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    let paths: Vec<String> = (0..GIT_DIFF_MAX_PATHS)
        .map(|n| format!("f{n:02}.txt"))
        .collect();
    for path in &paths {
        std::fs::write(repo.join(path), "line\n".repeat(200)).unwrap();
    }

    let answer = file_patches_capped(&repo, &paths, 200, 1_000).unwrap();
    let files = answer["files"].as_array().unwrap();

    assert_eq!(files.len(), GIT_DIFF_MAX_PATHS);
    let spent: usize = files
        .iter()
        .map(|file| file["patch"].as_str().unwrap().len())
        .sum();
    assert!(spent <= 1_000, "answer spent {spent} bytes");
    assert_eq!(files[0]["truncated"], true);
    assert_eq!(files[0]["patch"].as_str().unwrap().len(), 200);
    let tail = files.last().unwrap();
    assert_eq!(tail["patch"], "", "the budget was gone by the tail");
    assert_eq!(tail["truncated"], true);
    assert_eq!(
        tail["content_key"].as_str().unwrap().len(),
        16,
        "a flagged-empty file still carries its key"
    );

    // The real caps: every path answers whole, inside the answer budget.
    let whole = file_patches(&repo, &paths).unwrap();
    let whole_files = whole["files"].as_array().unwrap();
    let whole_spent: usize = whole_files
        .iter()
        .map(|file| file["patch"].as_str().unwrap().len())
        .sum();
    assert!(whole_spent < GIT_DIFF_MAX_ANSWER_BYTES);
    assert!(whole_files
        .iter()
        .all(|file| file["truncated"] == false && !file["patch"].as_str().unwrap().is_empty()));
}
/// A reader asks for the readable path a status row showed. The answer is that
/// row's file, under that row's key, or the body would never read as current.
#[cfg(target_os = "linux")]
#[test]
fn a_row_whose_name_is_not_utf8_reads_its_own_patch_and_key() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    std::fs::write(repo.join(native_name(b"caf\xe9.txt")), "bonjour\n").unwrap();

    let row = status_payload(&repo).unwrap()["files"][0].clone();
    let asked = [row["path"].as_str().unwrap().to_string()];
    let range = crate::body_page::BodyRange {
        offset: 0,
        bytes: 4096,
    };
    for answer in [
        file_patches(&repo, &asked).unwrap(),
        file_patch_page(&repo, &asked, range).unwrap(),
    ] {
        let file = &answer["files"][0];
        assert_eq!(file["path"], row["path"]);
        assert_eq!(file["content_key"], row["content_key"]);
        assert!(file["patch"].as_str().unwrap().contains("+bonjour"));
    }
}
/// Every way of asking for `paths`: the batch read, and one page of each.
#[cfg(target_os = "linux")]
fn answers_in_both_modes(repo: &Path, path: &str) -> [Value; 2] {
    let asked = [path.to_string()];
    let range = crate::body_page::BodyRange {
        offset: 0,
        bytes: 4096,
    };
    [
        file_patches(repo, &asked).unwrap()["files"][0].clone(),
        file_patch_page(repo, &asked, range).unwrap()["files"][0].clone(),
    ]
}

/// The whole answer for a readable path several files share: no body, no key a
/// row could match, and the reason.
#[cfg(target_os = "linux")]
fn ambiguous_answer(path: &str) -> Value {
    json!({
        "path": path,
        "content_key": "",
        "patch": "",
        "truncated": false,
        "ambiguous": true,
    })
}

/// A readable path cannot say which of two colliding files it means, so
/// neither body is answered as the other's.
#[cfg(target_os = "linux")]
#[test]
fn a_readable_path_two_unreadable_names_share_is_ambiguous_in_both_modes() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    std::fs::write(repo.join(native_name(b"caf\xe9.txt")), "one\n").unwrap();
    std::fs::write(repo.join(native_name(b"caf\xe8.txt")), "other\n").unwrap();

    for file in answers_in_both_modes(&repo, "caf\u{fffd}.txt") {
        assert_eq!(file, ambiguous_answer("caf\u{fffd}.txt"));
    }
}

/// A name that really holds U+FFFD is valid UTF-8, and still reads the same as
/// a name whose bytes were replaced by one.
#[cfg(target_os = "linux")]
#[test]
fn a_literal_replacement_character_beside_an_unreadable_name_is_ambiguous_in_both_modes() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    std::fs::write(repo.join("caf\u{fffd}.txt"), "literal\n").unwrap();
    std::fs::write(repo.join(native_name(b"caf\xe8.txt")), "other\n").unwrap();

    for file in answers_in_both_modes(&repo, "caf\u{fffd}.txt") {
        assert_eq!(file, ambiguous_answer("caf\u{fffd}.txt"));
    }
}

/// The literally named file need not have changed to be what was asked for.
#[cfg(target_os = "linux")]
#[test]
fn an_unchanged_literal_name_still_makes_a_changed_unreadable_one_ambiguous() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    std::fs::write(repo.join("caf\u{fffd}.txt"), "literal\n").unwrap();
    git_ok(&repo, &["add", "."]);
    git_ok(&repo, &["commit", "-q", "-m", "literal"]);
    std::fs::write(repo.join(native_name(b"caf\xe8.txt")), "other\n").unwrap();

    for file in answers_in_both_modes(&repo, "caf\u{fffd}.txt") {
        assert_eq!(file, ambiguous_answer("caf\u{fffd}.txt"));
    }
}

#[cfg(target_os = "linux")]
#[test]
fn a_literal_replacement_character_alone_reads_its_own_patch() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    std::fs::write(repo.join("caf\u{fffd}.txt"), "literal\n").unwrap();

    let row = status_payload(&repo).unwrap()["files"][0].clone();
    for file in answers_in_both_modes(&repo, "caf\u{fffd}.txt") {
        assert_eq!(file["content_key"], row["content_key"]);
        assert!(file["patch"].as_str().unwrap().contains("+literal"));
        assert!(file.get("ambiguous").is_none(), "{file}");
    }
}

/// One ambiguous path costs its batch nothing, and once its collision clears
/// the same path reads the file that is left.
#[cfg(target_os = "linux")]
#[test]
fn an_ambiguous_path_leaves_its_batch_intact_and_reads_again_once_it_clears() {
    let (_dir, repo) = crate::git_fixture::init_repo();
    std::fs::write(repo.join(native_name(b"caf\xe9.txt")), "one\n").unwrap();
    std::fs::write(repo.join(native_name(b"caf\xe8.txt")), "other\n").unwrap();
    std::fs::write(repo.join("README.md"), "# project\nedit\n").unwrap();
    std::fs::write(repo.join("new.txt"), "fresh\n").unwrap();

    let asked = ["README.md", "caf\u{fffd}.txt", "new.txt"].map(str::to_string);
    let batch = file_patches(&repo, &asked).unwrap();
    let alone = file_patches(&repo, &[asked[0].clone(), asked[2].clone()]).unwrap();
    assert_eq!(batch["files"].as_array().unwrap().len(), 3);
    assert_eq!(batch["files"][0], alone["files"][0]);
    assert_eq!(batch["files"][1], ambiguous_answer(&asked[1]));
    assert_eq!(batch["files"][2], alone["files"][1]);
    assert!(batch["files"][0]["patch"]
        .as_str()
        .unwrap()
        .contains("+edit"));

    std::fs::remove_file(repo.join(native_name(b"caf\xe8.txt"))).unwrap();
    for file in answers_in_both_modes(&repo, &asked[1]) {
        assert!(file["patch"].as_str().unwrap().contains("+one"));
        assert!(file.get("ambiguous").is_none(), "{file}");
    }
}
