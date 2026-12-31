use super::*;
use crate::app::fs::{FS_MEDIA_READ_MAX_BYTES, MOVED_SOURCE};
use crate::app::AppMutex;
use base64::Engine as _;

fn paged_tree_fixture() -> (tempfile::TempDir, PathBuf, AppState, String) {
    let (dir, repo) = init_repo();
    let state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/synthetic/tree.sock",
    );
    let project = state.project_at(0).id.clone();
    (dir, repo, state, project)
}

#[test]
fn fs_tree_paged_is_opt_in_and_bounds_pages() {
    let (_dir, repo, mut state, project) = paged_tree_fixture();
    for index in 0..250 {
        std::fs::write(repo.join(format!("entry-{index:03}")), "synthetic").unwrap();
    }
    let legacy = state.handle(req("fs.tree", json!({"project_id":project})));
    assert_eq!(legacy["result"].as_object().unwrap().len(), 2);
    assert_eq!(legacy["result"]["entries"].as_array().unwrap().len(), 251);
    let first = state.handle(req("fs.tree", json!({"project_id":project,"paged":true})));
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(first["result"]["entries"].as_array().unwrap().len(), 100);
    assert_eq!(first["result"]["has_more"], true);
    assert!(first["result"]["next_cursor"].is_string());
    eprintln!("directory pages entries=251 legacy_bytes={} first_page_entries=100 first_page_bytes={} legacy_rpc=1 first_page_rpc=1",
        serde_json::to_vec(&legacy["result"]).unwrap().len(), serde_json::to_vec(&first["result"]).unwrap().len());
    for limit in [0, 201] {
        let rejected = state.handle(req(
            "fs.tree",
            json!({"project_id":project,"paged":true,"limit":limit}),
        ));
        assert_eq!(rejected["ok"], false, "{rejected}");
    }
}

#[test]
fn fs_tree_paged_keyset_keeps_ties_stable_across_insertions_and_deletions() {
    let (_dir, repo, mut state, project) = paged_tree_fixture();
    std::fs::remove_file(repo.join("README.md")).unwrap();
    for name in ["Zoo", "alpha"] {
        std::fs::create_dir(repo.join(name)).unwrap();
    }
    for name in ["a", "A", "b", "z"] {
        std::fs::write(repo.join(name), "synthetic").unwrap();
    }
    let first = state.handle(req(
        "fs.tree",
        json!({"project_id":project,"paged":true,"limit":3}),
    ));
    assert_eq!(first["ok"], true, "{first}");
    let names = |response: &Value| {
        response["result"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["name"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(names(&first), ["alpha", "Zoo", "A"]);
    std::fs::remove_dir(repo.join("alpha")).unwrap();
    std::fs::write(repo.join("0-before-cursor"), "synthetic").unwrap();
    std::fs::write(repo.join("c"), "synthetic").unwrap();
    let second = state.handle(req("fs.tree", json!({"project_id":project,"paged":true,"limit":3,"cursor":first["result"]["next_cursor"]})));
    assert_eq!(second["ok"], true, "{second}");
    assert_eq!(names(&second), ["a", "b", "c"]);
    let third = state.handle(req("fs.tree", json!({"project_id":project,"paged":true,"limit":3,"cursor":second["result"]["next_cursor"]})));
    assert_eq!(names(&third), ["z"]);
    assert_eq!(third["result"]["has_more"], false);
    assert!(third["result"]["next_cursor"].is_null());
}

#[test]
fn fs_tree_paged_rejects_foreign_malformed_and_replaced_directory_cursors() {
    let (_dir, repo, mut state, project) = paged_tree_fixture();
    std::fs::create_dir(repo.join("one")).unwrap();
    std::fs::create_dir(repo.join("two")).unwrap();
    for name in ["a", "b"] {
        std::fs::write(repo.join("one").join(name), "synthetic").unwrap();
    }
    let first = state.handle(req(
        "fs.tree",
        json!({"project_id":project,"path":"one","paged":true,"limit":1}),
    ));
    let cursor = first["result"]["next_cursor"].clone();
    assert!(cursor.is_string(), "{first}");
    for (path, cursor) in [("two", cursor.clone()), ("one", json!("malformed"))] {
        let answer = state.handle(req(
            "fs.tree",
            json!({"project_id":project,"path":path,"paged":true,"cursor":cursor}),
        ));
        assert_eq!(answer["ok"], false, "{answer}");
        assert_eq!(answer["error_code"], "invalid_params", "{answer}");
    }
    std::fs::rename(repo.join("one"), repo.join("retired")).unwrap();
    std::fs::create_dir(repo.join("one")).unwrap();
    let replaced = state.handle(req(
        "fs.tree",
        json!({"project_id":project,"path":"one","paged":true,"cursor":cursor}),
    ));
    assert_eq!(replaced["ok"], false, "{replaced}");
    assert_eq!(replaced["error_code"], "invalid_params", "{replaced}");
    let unopted = state.handle(req(
        "fs.tree",
        json!({"project_id":project,"path":"one","cursor":"unexpected"}),
    ));
    assert_eq!(
        unopted["ok"], false,
        "cursor cannot silently fall back: {unopted}"
    );
}

/// Add a git worktree Build did not create, at `dir/name` on `branch`, cut
/// from `repo`'s current HEAD — the raw material of adoption tests.
pub(in crate::app::tests) fn add_external_worktree(
    repo: &std::path::Path,
    dir: &std::path::Path,
    name: &str,
    branch: &str,
) -> PathBuf {
    let path = dir.join(name);
    assert!(Command::new("git")
        .args([
            "-C",
            repo.to_str().unwrap(),
            "worktree",
            "add",
            path.to_str().unwrap(),
            "-b",
            branch,
        ])
        .status()
        .unwrap()
        .success());
    path
}

/// Whether the project repo still holds a local branch, asked the way
/// every caller asks it: through the project's own checkout seam.
pub(in crate::app::tests) fn local_branch_exists(
    repo: &std::path::Path,
    branch: &str,
) -> Result<bool, crate::worktree::WorktreeError> {
    WorktreeManager::new(repo, repo.join("worktrees")).branch_exists(branch)
}

#[test]
fn merge_cleanup_rejects_non_string_values_instead_of_pruning() {
    // Absent / null → Prune (backward-compat default).
    assert!(matches!(
        merge_cleanup_from(&json!({}), true),
        Ok(MergeCleanup::Prune)
    ));
    assert!(matches!(
        merge_cleanup_from(&json!({ "cleanup": null }), true),
        Ok(MergeCleanup::Prune)
    ));
    // A present-but-non-string value must fail fast — never silently collapse
    // to the destructive Prune default (spec: a mis-typed client must error).
    for bad in [
        json!(true),
        json!(3),
        json!({ "mode": "keep" }),
        json!(["keep"]),
    ] {
        let params = json!({ "cleanup": bad });
        let err = merge_cleanup_from(&params, true).unwrap_err();
        assert!(
            err.starts_with("invalid cleanup:"),
            "non-string cleanup must be rejected, got: {err}"
        );
    }
}
#[test]
fn fs_tree_lists_one_level_dirs_first_case_insensitive_and_skips_git() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();

    std::fs::create_dir(repo.join("Zdir")).unwrap();
    std::fs::create_dir(repo.join("adir")).unwrap();
    std::fs::write(repo.join("adir/nested.txt"), "nested\n").unwrap();
    std::fs::write(repo.join("B.txt"), "b\n").unwrap();
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();

    let res = state.handle(req("fs.tree", json!({ "project_id": project_id })));
    assert_eq!(res["ok"], true, "{res:?}");
    assert_eq!(res["result"]["path"], "");
    let entries = res["result"]["entries"].as_array().unwrap();
    let names: Vec<&str> = entries
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert!(!names.contains(&".git"), "{names:?}");

    // dirs-first, each group case-insensitive.
    let kinds: Vec<&str> = entries
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    let last_dir = kinds.iter().rposition(|k| *k == "dir");
    let first_file = kinds.iter().position(|k| *k == "file");
    if let (Some(last_dir), Some(first_file)) = (last_dir, first_file) {
        assert!(last_dir < first_file, "{kinds:?}");
    }
    let dir_names: Vec<&str> = entries
        .iter()
        .filter(|e| e["kind"] == "dir")
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert_eq!(dir_names, vec!["adir", "Zdir"]);
    let file_names: Vec<&str> = entries
        .iter()
        .filter(|e| e["kind"] == "file")
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert_eq!(file_names, vec!["a.txt", "B.txt", "README.md"]);
    let readme = entries.iter().find(|e| e["name"] == "README.md").unwrap();
    assert!(readme["size"].as_u64().unwrap() > 0);

    // One level only: nested.txt is not listed at the root.
    assert!(!names.contains(&"nested.txt"));

    // Recurse one level via `path`.
    let sub = state.handle(req(
        "fs.tree",
        json!({ "project_id": project_id, "path": "adir" }),
    ));
    assert_eq!(sub["ok"], true, "{sub:?}");
    assert_eq!(sub["result"]["path"], "adir");
    let sub_entries = sub["result"]["entries"].as_array().unwrap();
    assert_eq!(sub_entries.len(), 1);
    assert_eq!(sub_entries[0]["name"], "nested.txt");
    assert_eq!(sub_entries[0]["kind"], "file");
}

#[test]
fn fs_tree_rejects_escapes_and_non_directories() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();

    let escape = state.handle(req(
        "fs.tree",
        json!({ "project_id": project_id, "path": "../../../etc" }),
    ));
    assert_eq!(escape["ok"], false, "{escape:?}");
    assert!(
        escape["error"].as_str().unwrap().contains("escapes"),
        "{escape:?}"
    );

    let not_dir = state.handle(req(
        "fs.tree",
        json!({ "project_id": project_id, "path": "README.md" }),
    ));
    assert_eq!(not_dir["ok"], false, "{not_dir:?}");
    assert_eq!(not_dir["error"], "not a directory");
}

#[test]
fn fs_tree_rejects_a_symlinked_directory_escape() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();

    // A directory symlink inside the worktree pointing outside it: every
    // lexical component is Normal, so only canonical containment (the same
    // fence fs.read rides) can refuse listing through it.
    let outside = dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "secret\n").unwrap();
    std::os::unix::fs::symlink(&outside, repo.join("linkdir")).unwrap();

    let escape = state.handle(req(
        "fs.tree",
        json!({ "project_id": project_id, "path": "linkdir" }),
    ));
    assert_eq!(escape["ok"], false, "{escape:?}");
    assert!(
        escape["error"].as_str().unwrap().contains("escapes"),
        "{escape:?}"
    );

    // Nested through the symlinked directory is refused the same way.
    let nested = state.handle(req(
        "fs.tree",
        json!({ "project_id": project_id, "path": "linkdir/sub" }),
    ));
    assert_eq!(nested["ok"], false, "{nested:?}");
}

#[test]
fn fs_read_round_trips_content_and_infers_mime() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();

    std::fs::write(repo.join("notes.md"), "# hi\n").unwrap();
    std::fs::write(repo.join("page.html"), "<h1>hi</h1>\n").unwrap();
    std::fs::write(repo.join("icon.svg"), "<svg></svg>\n").unwrap();
    std::fs::write(repo.join("pic.png"), b"\x89PNG\r\n\x1a\nrest").unwrap();
    std::fs::write(repo.join("sound.mp3"), b"ID3audio").unwrap();
    std::fs::write(repo.join("clip.mp4"), b"media").unwrap();
    std::fs::write(repo.join("plain.txt"), "just text\n").unwrap();
    std::fs::write(repo.join("blob.bin"), [0u8, 1, 2, 3, 0, 4]).unwrap();

    let mut read = |path: &str| {
        state.handle(req(
            "fs.read",
            json!({ "project_id": project_id, "path": path }),
        ))
    };

    let md = read("notes.md");
    assert_eq!(md["result"]["mime"], "text/markdown");
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(md["result"]["content_b64"].as_str().unwrap())
        .unwrap();
    assert_eq!(decoded, b"# hi\n");
    assert_eq!(md["result"]["truncated"], false);
    assert_eq!(md["result"]["size"], 5);

    assert_eq!(read("page.html")["result"]["mime"], "text/html");
    assert_eq!(read("icon.svg")["result"]["mime"], "image/svg+xml");
    assert_eq!(read("pic.png")["result"]["mime"], "image/png");
    assert_eq!(read("sound.mp3")["result"]["mime"], "audio/mpeg");
    assert_eq!(read("clip.mp4")["result"]["mime"], "video/mp4");
    assert_eq!(read("plain.txt")["result"]["mime"], "text/plain");
    assert_eq!(
        read("blob.bin")["result"]["mime"],
        "application/octet-stream"
    );

    let missing = read("nope.txt");
    assert_eq!(missing["ok"], false, "{missing:?}");

    let dir_read = read("");
    assert_eq!(dir_read["ok"], false, "{dir_read:?}");
}

#[test]
fn fs_read_marks_complete_utf8_text_editable_with_its_revision() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();
    std::fs::write(repo.join("notes.md"), "# hi\n").unwrap();
    std::fs::write(repo.join("blob.bin"), [0_u8, 1, 2]).unwrap();

    let text = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "notes.md" }),
    ));
    assert_eq!(text["result"]["editable"], true);
    assert_eq!(text["result"]["encoding"], "utf-8");
    assert_eq!(text["result"]["revision"], sha256_hex(b"# hi\n"));

    let binary = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "blob.bin" }),
    ));
    assert_eq!(binary["result"]["editable"], false);
    assert!(binary["result"]["encoding"].is_null());
}

#[test]
fn fs_write_replaces_text_when_revision_matches_and_refuses_stale_writes() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();
    let path = repo.join("notes.md");
    std::fs::write(&path, "before\n").unwrap();

    let initial = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "notes.md" }),
    ));
    let revision = initial["result"]["revision"].as_str().unwrap();
    let updated = state.handle(req(
        "fs.write",
        json!({
            "project_id": project_id,
            "path": "notes.md",
            "content_b64": b64encode(b"after\n"),
            "expected_revision": revision,
        }),
    ));
    assert_eq!(updated["ok"], true, "{updated:?}");
    assert_eq!(updated["result"]["editable"], true);
    assert_eq!(updated["result"]["encoding"], "utf-8");
    assert_eq!(updated["result"]["revision"], sha256_hex(b"after\n"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "after\n");

    let stale = state.handle(req(
        "fs.write",
        json!({
            "project_id": project_id,
            "path": "notes.md",
            "content_b64": b64encode(b"lost\n"),
            "expected_revision": revision,
        }),
    ));
    assert_eq!(stale["ok"], false, "{stale:?}");
    assert!(stale["error"]
        .as_str()
        .unwrap()
        .contains("revision conflict"));
    assert_eq!(std::fs::read_to_string(path).unwrap(), "after\n");
}

#[test]
fn fs_write_rejects_binary_oversized_invalid_utf8_and_symlinks() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();
    std::fs::write(repo.join("binary.bin"), [0, 1, 2]).unwrap();
    std::os::unix::fs::symlink(repo.join("README.md"), repo.join("link.txt")).unwrap();

    let write = |state: &mut AppState, path: &str, content: Vec<u8>, revision: &str| {
        state.handle(req(
            "fs.write",
            json!({
                "project_id": project_id,
                "path": path,
                "content_b64": b64encode(&content),
                "expected_revision": revision,
            }),
        ))
    };

    for (path, content, revision) in [
        ("binary.bin", b"text\n".to_vec(), sha256_hex(&[0, 1, 2])),
        ("README.md", vec![0xff], sha256_hex(b"# Test Repo\n")),
        (
            "README.md",
            vec![b'x'; FS_READ_MAX_BYTES as usize + 1],
            sha256_hex(b"# Test Repo\n"),
        ),
        ("link.txt", b"text\n".to_vec(), sha256_hex(b"# Test Repo\n")),
    ] {
        let response = write(&mut state, path, content, &revision);
        assert_eq!(response["ok"], false, "{path}: {response:?}");
    }
    assert_eq!(std::fs::read(repo.join("binary.bin")).unwrap(), [0, 1, 2]);
}

#[test]
fn fs_write_uses_the_same_worktree_for_external_and_run_scopes() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.project_at(0).id.clone();
    let worktree = add_external_worktree(&repo, dir.path(), "file-edit", "file-edit");
    let worktree_id = state
        .scan_external_worktrees_now(&project_id)
        .unwrap()
        .into_iter()
        .find(|item| item.branch.as_deref() == Some("file-edit"))
        .unwrap()
        .id;
    std::fs::write(worktree.join("notes.txt"), "one\n").unwrap();

    let external_scope = json!({
        "project_id": project_id,
        "worktree_id": worktree_id,
        "path": "notes.txt",
    });
    let external_read = state.handle(req("fs.read", external_scope.clone()));
    let mut external_write = external_scope.clone();
    external_write["content_b64"] = json!(b64encode(b"two\n"));
    external_write["expected_revision"] = external_read["result"]["revision"].clone();
    assert_eq!(state.handle(req("fs.write", external_write))["ok"], true);

    let adopted = state.handle(req(
        "run.adopt",
        json!({ "project_id": project_id, "worktree_id": worktree_id }),
    ));
    assert_eq!(adopted["ok"], true, "{adopted:?}");
    let run_id = run_id_of(&adopted);
    let run_scope = json!({ "run_id": run_id, "path": "notes.txt" });
    let run_read = state.handle(req("fs.read", run_scope.clone()));
    assert_eq!(run_read["ok"], true, "{run_read:?}");
    let mut run_write = run_scope;
    run_write["content_b64"] = json!(b64encode(b"three\n"));
    run_write["expected_revision"] = run_read["result"]["revision"].clone();
    assert_eq!(state.handle(req("fs.write", run_write))["ok"], true);
    assert_eq!(
        std::fs::read_to_string(worktree.join("notes.txt")).unwrap(),
        "three\n"
    );
}

#[test]
fn fs_create_directory_creates_root_and_nested_in_project_source() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0);
    let scope = json!({ "project_id": project.id, "source_id": project.sources[0].id });
    for (parent, name, path) in [
        ("", "uploads", "uploads"),
        ("uploads", "nested", "uploads/nested"),
    ] {
        let mut params = scope.clone();
        params["parent"] = json!(parent);
        params["name"] = json!(name);
        let response = state.handle(req("fs.createDirectory", params));
        assert_eq!(response["ok"], true, "{response:?}");
        assert_eq!(response["result"], json!({ "path": path }));
        assert!(repo.join(path).is_dir());
    }
}

#[test]
fn fs_create_file_creates_empty_files_where_fs_write_refuses() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0);
    let scope = json!({ "project_id": project.id, "source_id": project.sources[0].id });
    std::fs::create_dir(repo.join("docs")).unwrap();
    let mut write = scope.clone();
    write["path"] = json!("notes.md");
    write["expected_revision"] = json!("");
    write["content_b64"] = json!("");
    let refused = state.handle(req("fs.write", write));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(!repo.join("notes.md").exists());
    for (parent, name, path) in [("", "notes.md", "notes.md"), ("docs", "plan", "docs/plan")] {
        let mut params = scope.clone();
        params["parent"] = json!(parent);
        params["name"] = json!(name);
        let response = state.handle(req("fs.createFile", params));
        assert_eq!(response["ok"], true, "{response:?}");
        assert_eq!(response["result"], json!({ "path": path }));
        let metadata = std::fs::symlink_metadata(repo.join(path)).unwrap();
        assert!(metadata.is_file());
        assert_eq!(metadata.len(), 0);
    }
}

#[test]
fn fs_create_directory_and_file_refuse_invalid_existing_and_symlinked_paths() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.project_at(0).id.clone();
    std::fs::create_dir(repo.join("existing")).unwrap();
    std::os::unix::fs::symlink(repo.join("existing"), repo.join("linked")).unwrap();
    std::os::unix::fs::symlink(repo.join("absent"), repo.join("dangling")).unwrap();
    let readme = std::fs::read(repo.join("README.md")).unwrap();
    for method in ["fs.createDirectory", "fs.createFile"] {
        for (parent, name) in [
            ("..", "outside"),
            ("/tmp", "outside"),
            ("", "../outside"),
            ("", "/tmp/outside"),
            ("", ""),
            ("", "."),
            ("", ".git"),
            ("", ".GiT"),
            ("", ".G\u{200d}iT"),
            (".giT\u{feff}", "new-child"),
            (".GIT", "new-child"),
            (".git", "objects-new"),
            ("linked", "child"),
            ("existing/.", "child"),
            ("existing//child", "child"),
            ("", "bad\\name"),
            ("", "bad\0name"),
            ("README.md", "child"),
            ("missing", "child"),
        ] {
            let response = state.handle(req(
                method,
                json!({
                    "project_id": project_id, "parent": parent, "name": name,
                }),
            ));
            assert_eq!(
                response["ok"], false,
                "{method} {parent}/{name}: {response:?}"
            );
            assert_eq!(response["error_code"], "invalid_params", "{response:?}");
        }
        for name in ["existing", "README.md", "linked", "dangling"] {
            let response = state.handle(req(
                method,
                json!({
                    "project_id": project_id, "parent": "", "name": name,
                }),
            ));
            assert_eq!(
                response["error_code"], "already_exists",
                "{method} {name}: {response:?}"
            );
        }
    }
    assert!(!repo.join("existing/child").exists());
    assert!(!repo.join("absent").exists());
    assert_eq!(std::fs::read(repo.join("README.md")).unwrap(), readme);
}

#[test]
fn fs_create_directory_selects_one_workspace_source() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.project_at(0).id.clone();
    let sources = [crate::workspace::WorkspaceSource {
        id: "source-1".into(),
        name: "files".into(),
        mount: "files".into(),
        path: repo.clone(),
        is_git: false,
        base_branch: "main".into(),
    }];
    let workspace = state
        .workspaces
        .begin(&project_id, "new-files", &sources)
        .unwrap();
    let target = workspace.directories[0].path.clone();
    std::fs::create_dir_all(&target).unwrap();
    let response = state.handle(req(
        "fs.createDirectory",
        json!({
            "workspace_id": workspace.id, "source_id": "source-1", "parent": "", "name": "assets",
        }),
    ));
    assert_eq!(response["ok"], true, "{response:?}");
    assert!(target.join("assets").is_dir());
    assert!(!repo.join("assets").exists());
}

#[test]
fn fs_upload_and_entry_creation_accept_a_symlinked_scope_root() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0);
    let (project_id, source_id) = (project.id.clone(), project.sources[0].id.clone());
    let linked_root = dir.path().join("linked-root");
    std::os::unix::fs::symlink(&repo, &linked_root).unwrap();
    state
        .projects
        .source_mut(&project_id, &source_id)
        .unwrap()
        .path = linked_root;
    let created = state.handle(req(
        "fs.createDirectory",
        json!({
            "project_id": project_id, "source_id": source_id, "parent": "", "name": "assets",
        }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    let created_file = state.handle(req(
        "fs.createFile",
        json!({
            "project_id": project_id, "source_id": source_id, "parent": "assets", "name": "notes.md",
        }),
    ));
    assert_eq!(created_file["ok"], true, "{created_file:?}");
    assert!(repo.join("assets/notes.md").is_file());
    let sender = SessionSender::detached("uploader");
    let begun = upload_call(
        &mut state,
        &sender,
        "fs.uploadBegin",
        json!({
            "project_id": project_id, "source_id": source_id, "parent": "assets", "name": "new.bin", "size": 1,
        }),
    );
    assert_eq!(begun["ok"], true, "{begun:?}");
    let id = begun["result"]["upload_id"].as_str().unwrap();
    assert_eq!(
        upload_bytes(&mut state, &sender, id, 0, &[0xff])["ok"],
        true
    );
    assert_eq!(
        upload_call(
            &mut state,
            &sender,
            "fs.uploadFinish",
            json!({"upload_id": id})
        )["ok"],
        true
    );
    assert_eq!(std::fs::read(repo.join("assets/new.bin")).unwrap(), [0xff]);
}

fn upload_call(state: &mut AppState, sender: &SessionSender, method: &str, params: Value) -> Value {
    state.handle_with_context(req(method, params), Some(sender))
}

#[test]
fn fs_upload_begin_stages_private_file_and_checks_size_and_destination() {
    use std::os::unix::fs::PermissionsExt as _;
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.project_at(0).id.clone();
    let sender = SessionSender::detached("uploader");
    std::fs::create_dir(repo.join("assets")).unwrap();
    let params =
        json!({ "project_id": project_id, "parent": "assets", "name": "new.bin", "size": 10 });
    let begun = upload_call(&mut state, &sender, "fs.uploadBegin", params.clone());
    assert_eq!(begun["ok"], true, "{begun:?}");
    assert_eq!(begun["result"]["path"], "assets/new.bin");
    assert_eq!(begun["result"]["chunk_bytes"], 4 * 1_048_576);
    let id = begun["result"]["upload_id"].as_str().unwrap();
    let temp = repo.join("assets").join(format!(".build-upload-{id}.part"));
    assert_eq!(
        std::fs::metadata(&temp).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(!repo.join("assets/new.bin").exists());
    let mut oversized = params.clone();
    oversized["size"] = json!((1u64 << 30) + 1);
    assert_eq!(
        upload_call(&mut state, &sender, "fs.uploadBegin", oversized)["error_code"],
        "invalid_params"
    );
    std::fs::write(repo.join("assets/new.bin"), b"original").unwrap();
    assert_eq!(
        upload_call(&mut state, &sender, "fs.uploadBegin", params.clone())["error_code"],
        "already_exists"
    );
    let mut replacing = params;
    replacing["replace"] = json!(true);
    assert_eq!(
        upload_call(&mut state, &sender, "fs.uploadBegin", replacing)["ok"],
        true
    );
    assert_eq!(
        std::fs::read(repo.join("assets/new.bin")).unwrap(),
        b"original"
    );
    drop(state);
    assert!(
        !temp.exists(),
        "dropping app state cleans unfinished uploads"
    );
    assert_eq!(std::fs::read_dir(repo.join("assets")).unwrap().count(), 1);
}

#[test]
fn fs_upload_begin_refuses_traversal_git_symlinks_and_non_files() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.project_at(0).id.clone();
    let sender = SessionSender::detached("uploader");
    std::fs::create_dir(repo.join("assets")).unwrap();
    std::os::unix::fs::symlink(repo.join("assets"), repo.join("linked")).unwrap();
    std::os::unix::fs::symlink(repo.join("README.md"), repo.join("leaf-link")).unwrap();
    std::fs::write(repo.join("assets/.git"), "marker").unwrap();
    std::fs::hard_link(repo.join("assets/.git"), repo.join("assets/alias")).unwrap();
    for (parent, name) in [
        ("..", "new.bin"),
        ("/tmp", "new.bin"),
        ("", "../new.bin"),
        ("", ".git"),
        ("", ".GiT"),
        ("", ".G\u{200d}iT"),
        (".giT\u{feff}", "new-child"),
        (".GIT", "new-child"),
        (".git", "new.bin"),
        ("assets", "alias"),
        ("linked", "new.bin"),
        ("", "leaf-link"),
        ("", "assets"),
    ] {
        let response = upload_call(
            &mut state,
            &sender,
            "fs.uploadBegin",
            json!({
                "project_id": project_id, "parent": parent, "name": name, "size": 1, "replace": true,
            }),
        );
        assert_eq!(
            response["error_code"], "invalid_params",
            "{parent}/{name}: {response:?}"
        );
    }
    assert_eq!(std::fs::read_dir(repo.join("assets")).unwrap().count(), 2);
}

fn begin_upload(
    state: &mut AppState,
    sender: &SessionSender,
    name: &str,
    size: u64,
    replace: bool,
) -> String {
    let project_id = state.project_at(0).id.clone();
    let response = upload_call(
        state,
        sender,
        "fs.uploadBegin",
        json!({
            "project_id": project_id, "parent": "", "name": name, "size": size, "replace": replace,
        }),
    );
    assert_eq!(response["ok"], true, "{response:?}");
    response["result"]["upload_id"].as_str().unwrap().into()
}

fn upload_bytes(
    state: &mut AppState,
    sender: &SessionSender,
    id: &str,
    offset: u64,
    bytes: &[u8],
) -> Value {
    upload_call(
        state,
        sender,
        "fs.uploadChunk",
        json!({
            "upload_id": id, "offset": offset, "content_b64": b64encode(bytes),
        }),
    )
}

#[test]
fn fs_upload_review_limits_each_session_to_eight_open_uploads() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let ids: Vec<_> = (0..8)
        .map(|index| begin_upload(&mut state, &sender, &format!("{index}.bin"), 0, false))
        .collect();
    let project_id = state.project_at(0).id.clone();
    let params = json!({"project_id": project_id, "parent": "", "name": "overflow.bin", "size": 0});
    assert_eq!(
        upload_call(&mut state, &sender, "fs.uploadBegin", params.clone())["error_code"],
        "busy"
    );
    assert_eq!(state.uploads.len(), 8);
    assert_eq!(
        upload_call(
            &mut state,
            &sender,
            "fs.uploadAbort",
            json!({"upload_id": ids[0]})
        )["ok"],
        true
    );
    assert_eq!(
        upload_call(&mut state, &sender, "fs.uploadBegin", params)["ok"],
        true
    );
    assert_eq!(state.uploads.len(), 8);
}

#[test]
fn fs_upload_review_limits_all_sessions_to_sixty_four_open_uploads() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let senders: Vec<_> = (0..9)
        .map(|index| SessionSender::detached(format!("uploader-{index}")))
        .collect();
    let mut first = String::new();
    for (owner, sender) in senders.iter().take(8).enumerate() {
        for index in 0..8 {
            let id = begin_upload(
                &mut state,
                sender,
                &format!("{owner}-{index}.bin"),
                0,
                false,
            );
            if first.is_empty() {
                first = id;
            }
        }
    }
    let project_id = state.project_at(0).id.clone();
    let params = json!({"project_id": project_id, "parent": "", "name": "overflow.bin", "size": 0});
    assert_eq!(
        upload_call(&mut state, &senders[8], "fs.uploadBegin", params.clone())["error_code"],
        "busy"
    );
    assert_eq!(state.uploads.len(), 64);
    assert_eq!(
        upload_call(
            &mut state,
            &senders[0],
            "fs.uploadAbort",
            json!({"upload_id": first})
        )["ok"],
        true
    );
    assert_eq!(
        upload_call(&mut state, &senders[8], "fs.uploadBegin", params)["ok"],
        true
    );
}

#[tokio::test]
async fn fs_upload_review_closed_sessions_clean_up_without_touching_reopened_uploads() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let ended = SessionSender::detached("uploader");
    let other = SessionSender::detached("other");
    let old_id = begin_upload(&mut app, &ended, "old.bin", 0, false);
    let other_id = begin_upload(&mut app, &other, "other.bin", 0, false);
    let state = Arc::new(AppMutex::new(app));
    let handler = AppState::handler(state.clone());
    let close = Frame {
        session_id: "uploader".into(),
        message_id: String::new(),
        frame_type: transport::CLOSE_FRAME_TYPE.into(),
        sender: transport::SENDER_DEVICE.into(),
        created_at: String::new(),
        payload: Value::Null,
    };
    ended.opening_ended();
    handler.call(SessionSender::detached("uploader"), close.clone());
    assert!(!repo.join(format!(".build-upload-{old_id}.part")).exists());
    assert!(repo.join(format!(".build-upload-{other_id}.part")).exists());
    let reopened = SessionSender::detached("uploader");
    let new_id = begin_upload(&mut state.lock().unwrap(), &reopened, "new.bin", 0, false);
    handler.call(SessionSender::detached("uploader"), close);
    assert!(repo.join(format!(".build-upload-{new_id}.part")).exists());
    let mut app = state.lock().unwrap();
    let project_id = app.project_at(0).id.clone();
    let refused = upload_call(
        &mut app,
        &ended,
        "fs.uploadBegin",
        json!({
            "project_id": project_id, "parent": "", "name": "late.bin", "size": 0,
        }),
    );
    assert_eq!(refused["error_code"], "not_found", "{refused:?}");
}

#[test]
fn fs_upload_chunk_enforces_order_limits_encoding_and_client_ownership() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let id = begin_upload(&mut state, &sender, "binary.bin", 5, false);
    let temp = repo.join(format!(".build-upload-{id}.part"));
    let first = upload_bytes(&mut state, &sender, &id, 0, &[0xff, 0]);
    assert_eq!(first["result"], json!({"received": 2}), "{first:?}");
    for (offset, bytes) in [
        (3, vec![1]),
        (1, vec![1]),
        (2, vec![1; 4]),
        (2, vec![1; 4 * 1_048_576 + 1]),
    ] {
        assert_eq!(
            upload_bytes(&mut state, &sender, &id, offset, &bytes)["error_code"],
            "invalid_params"
        );
    }
    let invalid = upload_call(
        &mut state,
        &sender,
        "fs.uploadChunk",
        json!({
            "upload_id": id, "offset": 2, "content_b64": "%%%",
        }),
    );
    assert_eq!(invalid["error_code"], "invalid_params", "{invalid:?}");
    for stranger in [
        SessionSender::detached("other"),
        SessionSender::detached("uploader"),
    ] {
        assert_eq!(
            upload_bytes(&mut state, &stranger, &id, 2, &[1])["error_code"],
            "not_found"
        );
    }
    assert_eq!(std::fs::read(&temp).unwrap(), [0xff, 0]);
    let last = upload_bytes(&mut state, &sender, &id, 2, &[1, 2, 3]);
    assert_eq!(last["result"], json!({"received": 5}), "{last:?}");
    assert_eq!(std::fs::read(&temp).unwrap(), [0xff, 0, 1, 2, 3]);
    assert!(!repo.join("binary.bin").exists());

    // Keep the declared total above the chunk cap so each bound is proved independently.
    let chunk_limit = 4 * 1_048_576;
    let large = begin_upload(
        &mut state,
        &sender,
        "large.bin",
        2 * chunk_limit as u64,
        false,
    );
    let large_temp = repo.join(format!(".build-upload-{large}.part"));
    for size in [chunk_limit + 1, chunk_limit + 4] {
        assert_eq!(
            upload_bytes(&mut state, &sender, &large, 0, &vec![1; size])["error_code"],
            "invalid_params"
        );
        assert_eq!(std::fs::metadata(&large_temp).unwrap().len(), 0);
    }
    assert_eq!(
        upload_bytes(&mut state, &sender, &large, 0, &vec![1; chunk_limit])["result"],
        json!({"received": chunk_limit})
    );
}

#[test]
fn fs_upload_finish_publishes_three_chunk_binary_file_and_raw_read_is_exact() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let bytes: Vec<u8> = (0..(8 * 1_048_576 + 17)).map(|index| index as u8).collect();
    let id = begin_upload(&mut state, &sender, "clip.webm", bytes.len() as u64, false);
    let mut received = 0;
    for chunk in bytes.chunks(4 * 1_048_576) {
        let response = upload_bytes(&mut state, &sender, &id, received, chunk);
        received += chunk.len() as u64;
        assert_eq!(response["result"]["received"], received, "{response:?}");
        assert!(!repo.join("clip.webm").exists());
    }
    let finished = upload_call(
        &mut state,
        &sender,
        "fs.uploadFinish",
        json!({ "upload_id": id }),
    );
    assert_eq!(
        finished["result"],
        json!({ "path": "clip.webm", "size": bytes.len() }),
        "{finished:?}"
    );
    let project_id = state.project_at(0).id.clone();
    let mut read = Vec::new();
    while read.len() < bytes.len() {
        let page = state.handle(req(
            "fs.read",
            json!({
                "project_id": project_id, "path": "clip.webm", "range": {
                    "offset": read.len(), "bytes": 1_048_576, "raw": true,
                },
            }),
        ));
        assert_eq!(page["ok"], true, "{page:?}");
        let decoded = b64decode(page["result"]["content_b64"].as_str().unwrap()).unwrap();
        assert!(!decoded.is_empty());
        read.extend_from_slice(&decoded);
    }
    assert_eq!(read, bytes);
    assert!(!repo.join(format!(".build-upload-{id}.part")).exists());
    assert_eq!(
        upload_bytes(&mut state, &sender, &id, received, &[])["error_code"],
        "not_found"
    );
}

#[test]
fn fs_upload_finish_requires_all_bytes_and_never_clobbers_a_late_target() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let id = begin_upload(&mut state, &sender, "new.bin", 3, false);
    assert_eq!(upload_bytes(&mut state, &sender, &id, 0, &[0])["ok"], true);
    let finish = |state: &mut AppState| {
        upload_call(state, &sender, "fs.uploadFinish", json!({"upload_id": id}))
    };
    assert_eq!(finish(&mut state)["error_code"], "invalid_params");
    assert!(!repo.join("new.bin").exists());
    assert_eq!(
        upload_bytes(&mut state, &sender, &id, 1, &[1, 2])["ok"],
        true
    );
    std::fs::write(repo.join("new.bin"), b"another writer").unwrap();
    assert_eq!(finish(&mut state)["error_code"], "already_exists");
    assert_eq!(
        std::fs::read(repo.join("new.bin")).unwrap(),
        b"another writer"
    );
    assert!(!repo.join(format!(".build-upload-{id}.part")).exists());
}

#[test]
fn fs_upload_finish_replaces_atomically_and_accepts_empty_files() {
    use std::io::Read as _;
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    std::fs::write(repo.join("existing.bin"), b"original").unwrap();
    let mut original = std::fs::File::open(repo.join("existing.bin")).unwrap();
    let id = begin_upload(&mut state, &sender, "existing.bin", 0, true);
    assert_eq!(
        std::fs::read(repo.join("existing.bin")).unwrap(),
        b"original"
    );
    let response = upload_call(
        &mut state,
        &sender,
        "fs.uploadFinish",
        json!({"upload_id": id}),
    );
    assert_eq!(
        response["result"],
        json!({"path": "existing.bin", "size": 0}),
        "{response:?}"
    );
    assert!(std::fs::read(repo.join("existing.bin")).unwrap().is_empty());
    let mut old_bytes = Vec::new();
    original.read_to_end(&mut old_bytes).unwrap();
    assert_eq!(old_bytes, b"original");
}

#[test]
fn fs_upload_finish_refuses_a_parent_symlink_swap_and_cleans_the_pinned_directory() {
    let (dir, repo) = init_repo();
    let outside = tempfile::tempdir().unwrap();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let project_id = state.project_at(0).id.clone();
    std::fs::create_dir(repo.join("assets")).unwrap();
    let begun = upload_call(
        &mut state,
        &sender,
        "fs.uploadBegin",
        json!({
            "project_id": project_id, "parent": "assets", "name": "victim.bin", "size": 0, "replace": true,
        }),
    );
    assert_eq!(begun["ok"], true, "{begun:?}");
    let id = begun["result"]["upload_id"].as_str().unwrap();
    std::fs::rename(repo.join("assets"), repo.join("held-assets")).unwrap();
    std::os::unix::fs::symlink(outside.path(), repo.join("assets")).unwrap();
    std::fs::write(outside.path().join("victim.bin"), b"safe").unwrap();
    let response = upload_call(
        &mut state,
        &sender,
        "fs.uploadFinish",
        json!({"upload_id": id}),
    );
    assert_eq!(response["error_code"], "invalid_params", "{response:?}");
    assert_eq!(
        std::fs::read(outside.path().join("victim.bin")).unwrap(),
        b"safe"
    );
    assert_eq!(
        std::fs::read_dir(repo.join("held-assets")).unwrap().count(),
        0
    );
}

#[test]
fn fs_upload_abort_removes_staging_file_and_refuses_other_clients() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let id = begin_upload(&mut state, &sender, "new.bin", 5, false);
    assert_eq!(
        upload_bytes(&mut state, &sender, &id, 0, &[0, 1])["ok"],
        true
    );
    let temp = repo.join(format!(".build-upload-{id}.part"));
    for stranger in [
        SessionSender::detached("other"),
        SessionSender::detached("uploader"),
    ] {
        for method in ["fs.uploadAbort", "fs.uploadFinish"] {
            let refused = upload_call(&mut state, &stranger, method, json!({"upload_id": id}));
            assert_eq!(refused["error_code"], "not_found", "{refused:?}");
        }
        assert!(temp.exists());
    }
    let aborted = upload_call(
        &mut state,
        &sender,
        "fs.uploadAbort",
        json!({"upload_id": id}),
    );
    assert_eq!(aborted["result"], json!({}), "{aborted:?}");
    assert!(!temp.exists());
    assert!(!repo.join("new.bin").exists());
    assert_eq!(
        upload_bytes(&mut state, &sender, &id, 2, &[2])["error_code"],
        "not_found"
    );
}
#[test]
fn fs_upload_scope_cannot_move_after_begin_but_abort_can_still_clean_up() {
    let (dir, repo) = init_repo();
    let outside = tempfile::tempdir().unwrap();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let project = state.project_at(0);
    let (project_id, source_id) = (project.id.clone(), project.sources[0].id.clone());
    let mut ids = Vec::new();
    for name in ["finish.bin", "abort.bin"] {
        let begun = upload_call(
            &mut state,
            &sender,
            "fs.uploadBegin",
            json!({
                "project_id": project_id, "source_id": source_id, "parent": "", "name": name, "size": 0,
            }),
        );
        assert_eq!(begun["ok"], true, "{begun:?}");
        ids.push(begun["result"]["upload_id"].as_str().unwrap().to_string());
    }
    state
        .projects
        .source_mut(&project_id, &source_id)
        .unwrap()
        .path = outside.path().into();
    assert_eq!(
        upload_bytes(&mut state, &sender, &ids[0], 0, &[])["error_code"],
        "invalid_params"
    );
    let finished = upload_call(
        &mut state,
        &sender,
        "fs.uploadFinish",
        json!({"upload_id": ids[0]}),
    );
    assert_eq!(finished["error_code"], "invalid_params", "{finished:?}");
    let aborted = upload_call(
        &mut state,
        &sender,
        "fs.uploadAbort",
        json!({"upload_id": ids[1]}),
    );
    assert_eq!(aborted["result"], json!({}), "{aborted:?}");
    for id in ids {
        assert!(!repo.join(format!(".build-upload-{id}.part")).exists());
    }
    assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
}

#[test]
fn fs_upload_cleanup_preserves_a_reused_temp_name() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    for method in ["fs.uploadFinish", "fs.uploadAbort"] {
        let id = begin_upload(&mut state, &sender, "new.bin", 0, false);
        let temp = repo.join(format!(".build-upload-{id}.part"));
        std::fs::remove_file(&temp).unwrap();
        std::fs::write(&temp, b"someone else's file").unwrap();
        let response = upload_call(&mut state, &sender, method, json!({"upload_id": id}));
        if method == "fs.uploadFinish" {
            assert_eq!(response["error_code"], "invalid_params", "{response:?}");
        } else {
            assert_eq!(response["ok"], true, "{response:?}");
        }
        assert_eq!(std::fs::read(&temp).unwrap(), b"someone else's file");
        assert!(!repo.join("new.bin").exists());
    }
}

#[tokio::test]
async fn fs_upload_and_create_verbs_are_pushed_with_the_new_path() {
    use super::push::{greeted_push_session, pushes_until, settled_pushes};
    let (dir, repo) = init_repo();
    let (_state, handler, sender, mut rx, key) = greeted_push_session(&repo, dir.path());
    let board = handler.call(sender.clone(), req("board.list", json!({})));
    let project_id = board["result"]["projects"][0]["project_id"]
        .as_str()
        .unwrap();
    let subscribed = handler.call(sender.clone(), req("changes.subscribe", json!({
        "subscription_id": "uploads", "scope": {"kind": "entity", "id": project_id}, "kinds": ["files"],
    })));
    assert_eq!(subscribed["result"]["watch"], "live");
    settled_pushes(&mut rx, &key).await;
    let created = handler.call(
        sender.clone(),
        req(
            "fs.createDirectory",
            json!({
                "project_id": project_id, "parent": "", "name": "assets",
            }),
        ),
    );
    assert_eq!(created["ok"], true, "{created:?}");
    let created_file = handler.call(
        sender.clone(),
        req(
            "fs.createFile",
            json!({
                "project_id": project_id, "parent": "assets", "name": "empty.txt",
            }),
        ),
    );
    assert_eq!(created_file["ok"], true, "{created_file:?}");
    let begun = handler.call(
        sender.clone(),
        req(
            "fs.uploadBegin",
            json!({
                "project_id": project_id, "parent": "assets", "name": "new.bin", "size": 3,
            }),
        ),
    );
    assert_eq!(begun["ok"], true, "{begun:?}");
    let id = &begun["result"]["upload_id"];
    let chunk = handler.call(
        sender.clone(),
        req(
            "fs.uploadChunk",
            json!({
                "upload_id": id, "offset": 0, "content_b64": b64encode(&[0,1,2]),
            }),
        ),
    );
    assert_eq!(chunk["ok"], true, "{chunk:?}");
    let finished = handler.call(
        sender.clone(),
        req("fs.uploadFinish", json!({"upload_id": id})),
    );
    assert_eq!(finished["ok"], true, "{finished:?}");
    let pushed = |frames: &[Value], path: &str| {
        frames.iter().any(|frame| {
            frame["items"].as_array().is_some_and(|items| {
                items.iter().any(|item| {
                    item["entity_id"] == project_id
                        && item["files"]["paths"]
                            .as_array()
                            .is_some_and(|paths| paths.contains(&json!(path)))
                })
            })
        })
    };
    let frames = pushes_until(&mut rx, &key, |frames| {
        pushed(frames, "assets/new.bin") && pushed(frames, "assets/empty.txt")
    })
    .await;
    assert!(!frames.is_empty());
    assert_eq!(
        std::fs::read(repo.join("assets/new.bin")).unwrap(),
        [0, 1, 2]
    );
    assert_eq!(std::fs::read(repo.join("assets/empty.txt")).unwrap(), b"");
}
#[test]
fn fs_upload_chunk_refuses_a_truncated_staging_file() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let id = begin_upload(&mut state, &sender, "new.bin", 3, false);
    assert_eq!(
        upload_bytes(&mut state, &sender, &id, 0, &[1, 2])["ok"],
        true
    );
    let temp = repo.join(format!(".build-upload-{id}.part"));
    std::fs::File::options()
        .write(true)
        .open(&temp)
        .unwrap()
        .set_len(1)
        .unwrap();
    let response = upload_bytes(&mut state, &sender, &id, 2, &[3]);
    assert_eq!(response["error_code"], "invalid_params", "{response:?}");
    assert!(!temp.exists());
    assert!(!repo.join("new.bin").exists());
}

#[test]
fn fs_upload_idle_reaper_removes_only_uploads_past_ten_minutes() {
    use std::time::{Duration, Instant};
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let id = begin_upload(&mut state, &sender, "new.bin", 1, false);
    let temp = repo.join(format!(".build-upload-{id}.part"));
    assert_eq!(
        state.reap_idle_uploads_at(Instant::now() + Duration::from_secs(599)),
        0
    );
    assert!(temp.exists());
    assert_eq!(
        state.reap_idle_uploads_at(Instant::now() + Duration::from_secs(601)),
        1
    );
    assert!(!temp.exists());
    assert_eq!(
        upload_bytes(&mut state, &sender, &id, 0, &[1])["error_code"],
        "not_found"
    );
    let reused_id = begin_upload(&mut state, &sender, "new.bin", 0, false);
    let reused_temp = repo.join(format!(".build-upload-{reused_id}.part"));
    std::fs::remove_file(&reused_temp).unwrap();
    std::fs::write(&reused_temp, b"unrelated").unwrap();
    assert_eq!(
        state.reap_idle_uploads_at(Instant::now() + Duration::from_secs(601)),
        1
    );
    assert_eq!(std::fs::read(&reused_temp).unwrap(), b"unrelated");
}

fn orphaned_upload_file(root: &std::path::Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt as _;
    let path = root.join(format!(".build-upload-{}.part", uuid::Uuid::new_v4()));
    std::fs::write(&path, b"unfinished upload").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    path
}

/// The markers this process holds for its unsettled uploads.
fn upload_markers(state_root: &std::path::Path) -> Vec<String> {
    let Ok(generations) = std::fs::read_dir(state_root.join("upload-staging")) else {
        return Vec::new();
    };
    generations
        .flat_map(|generation| std::fs::read_dir(generation.unwrap().path()).unwrap())
        .map(|marker| marker.unwrap().file_name().into_string().unwrap())
        .collect()
}

/// A bridge that starts where an earlier process stopped, in the same state
/// directory: every marker on disk belongs to a process before it.
fn restart_cleanup(state_root: &std::path::Path) -> crate::staging_ledger::Cleanup {
    crate::staging_ledger::clean_generations_before(state_root, "restarted").unwrap()
}

/// A bridge cannot tell, from a staging file alone, its own crashed upload
/// from a peer bridge's live upload on a root they share. It removes staging
/// only by the markers in its own state directory, so staging it has no
/// marker for survives its start, its service, its idle reaper and its
/// restart, while the upload it left unsettled itself is removed.
#[test]
fn a_restarted_bridge_removes_its_own_unsettled_upload_and_no_other_staging() {
    use std::time::{Duration, Instant};
    let _filesystem = crate::staging_ledger::test_filesystem::with_a_verified_identity();
    let (_dir, mut app, project_id, repo, plain) = project_files_fixture();
    let state_root = app.state_root.clone();
    let nested = plain.join("assets");
    std::fs::create_dir(&nested).unwrap();
    let sources = [crate::workspace::WorkspaceSource {
        id: "source-2".into(),
        name: "files".into(),
        mount: "files".into(),
        path: plain.clone(),
        is_git: false,
        base_branch: "main".into(),
    }];
    let workspace = app
        .workspaces
        .begin(&project_id, "uploads", &sources)
        .unwrap();
    let output = workspace.directories[0].path.join("node_modules");
    std::fs::create_dir_all(&output).unwrap();
    let orphans = [
        orphaned_upload_file(&repo),
        orphaned_upload_file(&nested),
        orphaned_upload_file(&output),
    ];
    let state = app.shared();
    let handler = AppState::handler(state.clone());
    let sender = SessionSender::detached("uploader");
    let scope = json!({ "project_id": project_id, "source_id": "source-2", "parent": "assets" });
    let begin = |name: &str| {
        let mut begin = scope.clone();
        begin["name"] = json!(name);
        begin["size"] = json!(1);
        let begun = handler.call(sender.clone(), req("fs.uploadBegin", begin));
        assert_eq!(begun["ok"], true, "{begun}");
        begun["result"]["upload_id"].as_str().unwrap().to_string()
    };
    let aborted_id = begin("aborted.bin");
    let aborted_staging = nested.join(format!(".build-upload-{aborted_id}.part"));
    assert!(aborted_staging.exists());
    assert_eq!(
        upload_markers(&state_root),
        std::slice::from_ref(&aborted_id)
    );
    let aborted = handler.call(
        sender.clone(),
        req("fs.uploadAbort", json!({ "upload_id": aborted_id })),
    );
    assert_eq!(aborted["ok"], true, "{aborted}");
    assert!(
        !aborted_staging.exists(),
        "the bridge kept its own aborted staging"
    );
    assert!(upload_markers(&state_root).is_empty());
    let late = Instant::now() + Duration::from_secs(601);
    assert_eq!(state.lock().unwrap().reap_idle_uploads_at(late), 0);

    let unsettled_id = begin("unsettled.bin");
    let unsettled = nested.join(format!(".build-upload-{unsettled_id}.part"));
    assert!(unsettled.exists());
    let cleanup = restart_cleanup(&state_root);

    assert_eq!((cleanup.removed, cleanup.left, cleanup.deferred), (1, 0, 0));
    assert!(!unsettled.exists(), "the restart kept its own dead staging");
    assert!(upload_markers(&state_root).is_empty());
    for orphan in &orphans {
        assert_eq!(
            std::fs::read(orphan).unwrap(),
            b"unfinished upload",
            "{orphan:?}"
        );
    }
}

/// Where the filesystem gives the staging directory no identity (off Linux,
/// or a filesystem that is not listed), uploads work and settle as anywhere,
/// and a restart removes nothing: the unsettled upload's staging stays.
#[test]
fn a_restarted_bridge_leaves_its_unsettled_upload_where_nothing_identifies_the_directory() {
    let _filesystem = crate::staging_ledger::test_filesystem::without_an_identity();
    let (_dir, app, project_id, _repo, plain) = project_files_fixture();
    let state_root = app.state_root.clone();
    let handler = AppState::handler(app.shared());
    let sender = SessionSender::detached("uploader");
    let begin = |name: &str| {
        let begun = handler.call(
            sender.clone(),
            req(
                "fs.uploadBegin",
                json!({
                    "project_id": project_id, "source_id": "source-2",
                    "parent": "", "name": name, "size": 1,
                }),
            ),
        );
        assert_eq!(begun["ok"], true, "{begun}");
        begun["result"]["upload_id"].as_str().unwrap().to_string()
    };
    let staging = |id: &str| plain.join(format!(".build-upload-{id}.part"));
    let aborted_id = begin("aborted.bin");
    assert!(staging(&aborted_id).exists());
    let aborted = handler.call(
        sender.clone(),
        req("fs.uploadAbort", json!({ "upload_id": aborted_id })),
    );
    assert_eq!(aborted["ok"], true, "{aborted}");
    assert!(!staging(&aborted_id).exists());

    let unsettled_id = begin("unsettled.bin");
    assert_eq!(
        upload_markers(&state_root),
        std::slice::from_ref(&unsettled_id)
    );
    let cleanup = restart_cleanup(&state_root);

    assert_eq!((cleanup.removed, cleanup.left, cleanup.deferred), (0, 1, 0));
    assert!(
        staging(&unsettled_id).exists(),
        "the restart unlinked staging it could not place"
    );
    assert!(upload_markers(&state_root).is_empty());
}

/// Finishing and idle reaping settle an upload as abort does: no marker
/// outlives the upload, so a restart finds nothing to remove and the
/// published file is safe from it.
#[test]
fn a_finished_or_reaped_upload_leaves_no_marker_for_a_restart() {
    use std::time::{Duration, Instant};
    let (_dir, app, project_id, _repo, plain) = project_files_fixture();
    let state_root = app.state_root.clone();
    let state = app.shared();
    let handler = AppState::handler(state.clone());
    let sender = SessionSender::detached("uploader");
    let begin = |name: &str, size: u64| {
        let begun = handler.call(
            sender.clone(),
            req(
                "fs.uploadBegin",
                json!({
                    "project_id": project_id, "source_id": "source-2",
                    "parent": "", "name": name, "size": size,
                }),
            ),
        );
        assert_eq!(begun["ok"], true, "{begun}");
        begun["result"]["upload_id"].as_str().unwrap().to_string()
    };
    let finished = begin("finished.bin", 0);
    assert_eq!(upload_markers(&state_root), std::slice::from_ref(&finished));
    let done = handler.call(
        sender.clone(),
        req("fs.uploadFinish", json!({ "upload_id": finished })),
    );
    assert_eq!(done["ok"], true, "{done}");
    assert!(upload_markers(&state_root).is_empty());

    let idle = begin("idle.bin", 1);
    assert_eq!(upload_markers(&state_root), std::slice::from_ref(&idle));
    let late = Instant::now() + Duration::from_secs(601);
    assert_eq!(state.lock().unwrap().reap_idle_uploads_at(late), 1);
    assert!(upload_markers(&state_root).is_empty());

    assert_eq!(restart_cleanup(&state_root), Default::default());
    assert!(plain.join("finished.bin").is_file());
    assert!(!plain.join(format!(".build-upload-{idle}.part")).exists());
}

#[test]
fn fs_upload_reserves_staging_names_for_internal_files() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let project_id = state.project_at(0).id.clone();
    let name = format!(".build-upload-{}.part", uuid::Uuid::new_v4());
    for name in [&name, &name.to_ascii_uppercase()] {
        let begun = upload_call(
            &mut state,
            &sender,
            "fs.uploadBegin",
            json!({
                "project_id": project_id, "parent": "", "name": name, "size": 0,
            }),
        );
        assert_eq!(begun["error_code"], "invalid_params", "{begun:?}");
        for method in ["fs.createDirectory", "fs.createFile"] {
            let created = state.handle(req(
                method,
                json!({
                    "project_id": project_id, "parent": "", "name": name,
                }),
            ));
            assert_eq!(
                created["error_code"], "invalid_params",
                "{method}: {created:?}"
            );
        }
    }
    assert!(!repo.join(name).exists());
    assert!(state.uploads.is_empty());
}

#[test]
fn fs_read_truncates_oversized_files() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();

    let real_size = FS_READ_MAX_BYTES as usize + 4096;
    std::fs::write(repo.join("big.bin"), vec![b'a'; real_size]).unwrap();
    std::fs::write(repo.join("clip.mp4"), vec![b'm'; real_size]).unwrap();

    let res = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id.clone(), "path": "big.bin" }),
    ));
    assert_eq!(res["ok"], true, "{res:?}");
    assert_eq!(res["result"]["size"], real_size as u64);
    assert_eq!(res["result"]["truncated"], true);
    assert_eq!(res["result"]["editable"], false);
    assert!(res["result"]["revision"].is_null());
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(res["result"]["content_b64"].as_str().unwrap())
        .unwrap();
    assert_eq!(decoded.len(), FS_READ_MAX_BYTES as usize);

    let media = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "clip.mp4" }),
    ));
    assert_eq!(media["result"]["mime"], "video/mp4");
    assert_eq!(media["result"]["truncated"], false);
    let media_decoded = base64::engine::general_purpose::STANDARD
        .decode(media["result"]["content_b64"].as_str().unwrap())
        .unwrap();
    assert_eq!(media_decoded.len(), real_size);
}

#[test]
fn fs_read_media_raw_pages_keep_every_byte_and_bound_file_size() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();
    let mut bytes = vec![b'x'; 5000];
    bytes[2] = b'\n';
    bytes[3] = 0xff;
    std::fs::write(repo.join("short.webm"), &bytes).unwrap();
    let raw = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "short.webm",
            "range": { "offset": 0, "bytes": 4096, "raw": true } }),
    ));
    assert_eq!(raw["ok"], true, "{raw:?}");
    assert_eq!(raw["result"]["range"]["end"], 4096);
    assert_eq!(
        b64decode(raw["result"]["content_b64"].as_str().unwrap()).unwrap(),
        bytes[..4096]
    );
    std::fs::write(repo.join("large.png"), &bytes).unwrap();
    let image = state.handle(req(
        "fs.read",
        json!({
            "project_id": project_id, "path": "large.png",
            "range": { "offset": 0, "bytes": 4096, "raw": true },
        }),
    ));
    assert_eq!(image["ok"], true, "{image:?}");
    assert_eq!(image["result"]["range"]["end"], 4096);
    std::fs::write(repo.join("note.txt"), &bytes).unwrap();
    let text = state.handle(req(
        "fs.read",
        json!({
            "project_id": project_id, "path": "note.txt",
            "range": { "offset": 0, "bytes": 4096, "raw": true },
        }),
    ));
    assert_eq!(text["error_code"], "invalid_params", "{text:?}");

    let forty_megabytes = 40 * 1_048_576u64;
    let large = std::fs::File::create(repo.join("large.mp4")).unwrap();
    large.set_len(forty_megabytes).unwrap();
    let page = state.handle(req(
        "fs.read",
        json!({
            "project_id": project_id, "path": "large.mp4",
            "range": { "offset": 34 * 1_048_576, "bytes": 1_048_576, "raw": true },
        }),
    ));
    assert_eq!(page["ok"], true, "{page:?}");
    assert_eq!(page["result"]["range"]["offset"], 34 * 1_048_576);
    assert_eq!(page["result"]["range"]["end"], 35 * 1_048_576);

    let too_large = std::fs::File::create(repo.join("too-large.mp4")).unwrap();
    too_large.set_len(FS_MEDIA_READ_MAX_BYTES + 1).unwrap();
    let oversized_page = state.handle(req(
        "fs.read",
        json!({
            "project_id": project_id, "path": "too-large.mp4",
            "range": { "offset": 0, "bytes": 1_048_576, "raw": true },
        }),
    ));
    assert_eq!(oversized_page["ok"], true, "{oversized_page:?}");
    assert_eq!(
        oversized_page["result"]["size"],
        FS_MEDIA_READ_MAX_BYTES + 1
    );
    assert_eq!(oversized_page["result"]["truncated"], true);
    assert_eq!(oversized_page["result"]["content_b64"], "");
}

/// One page of `big.log` from `offset`: its bytes and its `range`, checked
/// against what every page of a `size`-byte file answers.
fn read_file_page(
    state: &mut AppState,
    project_id: &str,
    offset: u64,
    size: u64,
) -> (Vec<u8>, Value) {
    let res = state.handle(req(
        "fs.read",
        json!({
            "project_id": project_id,
            "path": "big.log",
            "range": { "offset": offset, "bytes": 262_144 },
        }),
    ));
    assert_eq!(res["ok"], true, "{res:?}");
    let result = &res["result"];
    assert_eq!(result["size"], size);
    assert_eq!(result["truncated"], false);
    assert_eq!(result["editable"], false);
    assert_eq!(result["mime"], "text/plain");
    assert!(result["revision"].is_null());
    let page = base64::engine::general_purpose::STANDARD
        .decode(result["content_b64"].as_str().unwrap())
        .unwrap();
    assert!(page.len() <= 262_144);
    let range = result["range"].clone();
    assert_eq!(range["offset"], offset);
    assert_eq!(range["total"], size);
    assert_eq!(range["end"], offset + page.len() as u64);
    (page, range)
}

/// The pages of a file, read on from each `end`, are the file (#95): whole
/// lines each, past the whole-read cap, and a page is never truncated.
#[test]
fn fs_read_answers_a_range_in_pages_of_whole_lines() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();
    let body: String = (0..200_000)
        .map(|line| format!("line {line:06}\n"))
        .collect();
    assert!(body.len() as u64 > FS_READ_MAX_BYTES);
    std::fs::write(repo.join("big.log"), &body).unwrap();

    let mut offset = 0u64;
    let mut joined = Vec::new();
    let mut versions = std::collections::BTreeSet::new();
    loop {
        let (page, range) = read_file_page(&mut state, &project_id, offset, body.len() as u64);
        versions.insert(range["version"].as_str().unwrap().to_string());
        joined.extend_from_slice(&page);
        offset = range["end"].as_u64().unwrap();
        if offset == body.len() as u64 {
            break;
        }
        assert!(
            page.ends_with(b"\n"),
            "a page that is not the last ends a line"
        );
    }
    assert_eq!(joined, body.as_bytes());
    assert_eq!(versions.len(), 1, "every page names the same file");
}

/// A range past the file's end is the empty last page, and the version moves
/// when the file does, so a client knows its pages no longer belong together.
#[test]
fn fs_read_range_names_the_file_version_and_answers_past_the_end() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();
    std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
    let mut read = |offset: u64| {
        state.handle(req(
            "fs.read",
            json!({
                "project_id": project_id.clone(),
                "path": "a.txt",
                "range": { "offset": offset, "bytes": 4096 },
            }),
        ))["result"]
            .clone()
    };
    let past = read(100);
    assert_eq!(past["content_b64"], "");
    assert_eq!(past["range"]["offset"], 8);
    assert_eq!(past["range"]["end"], 8);
    let before = read(0)["range"]["version"].clone();
    std::fs::write(repo.join("a.txt"), "one\ntwo\nthree\n").unwrap();
    assert_ne!(read(0)["range"]["version"], before);

    let refused = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "a.txt", "range": { "offset": 0 } }),
    ));
    assert_eq!(refused["ok"], false, "{refused:?}");
}

#[test]
fn fs_read_rejects_lexical_and_symlink_escapes() {
    let (dir, repo) = init_repo();
    let mut state = AppState::new(
        repo.clone(),
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();

    let fifo_path = repo.join("pipe");
    let fifo = std::ffi::CString::new(fifo_path.to_str().unwrap()).unwrap();
    // SAFETY: `fifo` is a valid NUL-terminated path in the temporary repo.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let fifo_read = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "pipe" }),
    ));
    assert_eq!(fifo_read["ok"], false, "{fifo_read:?}");
    assert_eq!(fifo_read["error"], "not a file");

    // Lexical escape: caught before any filesystem access.
    let lexical = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "../../../etc/passwd" }),
    ));
    assert_eq!(lexical["ok"], false, "{lexical:?}");
    assert!(
        lexical["error"].as_str().unwrap().contains("escapes"),
        "{lexical:?}"
    );

    // Symlink leaf pointing inside the root: still refused (leaf check,
    // regardless of target).
    std::os::unix::fs::symlink(repo.join("README.md"), repo.join("inside-link")).unwrap();
    let inside_link = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "inside-link" }),
    ));
    assert_eq!(inside_link["ok"], false, "{inside_link:?}");
    assert!(
        inside_link["error"].as_str().unwrap().contains("symlink"),
        "{inside_link:?}"
    );

    // Symlinked directory pointing outside the root: canonical containment
    // catches it even though every lexical component is Normal.
    let outside = dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "secret\n").unwrap();
    std::os::unix::fs::symlink(&outside, repo.join("linkdir")).unwrap();
    let dir_escape = state.handle(req(
        "fs.read",
        json!({ "project_id": project_id, "path": "linkdir/secret.txt" }),
    ));
    assert_eq!(dir_escape["ok"], false, "{dir_escape:?}");
    assert!(
        dir_escape["error"].as_str().unwrap().contains("escapes"),
        "{dir_escape:?}"
    );
}

/// Distinct configured sources, including a plain folder, with the same leaf
/// name so resolving the wrong root cannot silently satisfy a file request.
fn project_files_fixture() -> (tempfile::TempDir, AppState, String, PathBuf, PathBuf) {
    let (directory, repo) = init_repo();
    let plain = directory.path().join("plain");
    std::fs::create_dir(&plain).unwrap();
    std::fs::write(repo.join("notes.md"), "git source\n").unwrap();
    std::fs::write(plain.join("notes.md"), "plain source\n").unwrap();
    let mut state = AppState::new(
        repo.clone(),
        directory.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.project_at(0).id.clone();
    let mut sources = state.project_at(0).sources.clone();
    sources.push(crate::app::projects::ProjectSource::added(
        "source-2".into(),
        "Plain folder".into(),
        "plain".into(),
        plain.clone(),
        false,
        "main".into(),
    ));
    assert!(state.projects.set_sources(&project_id, sources));
    (directory, state, project_id, repo, plain)
}

/// Send only the verb's declared fields, then inspect its completed reply.
/// This keeps scope failures distinct from strict unknown-parameter refusals.
fn project_file_rpc(state: &mut AppState, method: &str, params: &Value) -> Value {
    let mut params = params.clone();
    if method != "fs.write" {
        params.as_object_mut().unwrap().remove("expected_revision");
        params.as_object_mut().unwrap().remove("content_b64");
    }
    state.handle(req(method, params))
}

fn assert_file_refusal(response: &Value, code: &str) {
    assert_eq!(response["ok"], false, "{response:?}");
    assert_eq!(response["error_code"], code, "{response:?}");
    assert!(
        !response["error"].as_str().unwrap().is_empty(),
        "{response:?}"
    );
}

fn project_file_params(project_id: &str, source_id: &str, path: &str) -> Value {
    json!({
        "project_id": project_id, "source_id": source_id, "path": path,
        "content_b64": b64encode(b"after\n"),
        "expected_revision": sha256_hex(b"plain source\n"),
    })
}

#[test]
fn project_source_files_tree_read_and_write_use_the_selected_configured_root() {
    let (_directory, mut state, project_id, repo, plain) = project_files_fixture();
    for (source_id, contents) in [("source-1", "git source\n"), ("source-2", "plain source\n")] {
        let tree = state.handle(req(
            "fs.tree",
            json!({
                "project_id": project_id, "source_id": source_id,
            }),
        ));
        assert_eq!(tree["ok"], true, "{tree}");
        assert!(tree["result"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["name"] == "notes.md"));
        let read = state.handle(req(
            "fs.read",
            json!({
                "project_id": project_id, "source_id": source_id, "path": "notes.md",
            }),
        ));
        assert_eq!(read["ok"], true, "{read}");
        assert_eq!(
            read["result"]["content_b64"],
            b64encode(contents.as_bytes())
        );
        assert_eq!(read["result"]["editable"], true);
    }
    let params = project_file_params(&project_id, "source-2", "notes.md");
    let write = state.handle(req("fs.write", params.clone()));
    assert_eq!(write["ok"], true, "{write}");
    assert_eq!(write["result"]["revision"], sha256_hex(b"after\n"));
    assert_eq!(
        std::fs::read_to_string(plain.join("notes.md")).unwrap(),
        "after\n"
    );
    assert_eq!(
        std::fs::read_to_string(repo.join("notes.md")).unwrap(),
        "git source\n"
    );
    let stale = state.handle(req("fs.write", params));
    assert_eq!(stale["ok"], false, "{stale}");
    assert!(
        stale["error"]
            .as_str()
            .unwrap()
            .contains("revision conflict"),
        "{stale}"
    );
    assert_eq!(
        std::fs::read_to_string(plain.join("notes.md")).unwrap(),
        "after\n"
    );
}

#[test]
fn project_source_file_save_publishes_only_shared_checkout_views() {
    use crate::app::snapshot_projection::work_counts::{self, detail_scans};

    let (directory, mut state, project_id, repo, plain) = project_files_fixture();
    let alias = directory.path().join("alias");
    std::os::unix::fs::symlink(&plain, &alias).unwrap();
    for (id, root, source, git) in [
        ("direct", plain, "source-2", false),
        ("alias", alias, "source-2", false),
        ("unrelated", repo, "source-1", true),
    ] {
        state
            .workspaces
            .adopt_root(&project_id, id.into(), id.into(), root, source.into(), git);
    }
    state.initialize_snapshot_projection();
    let previous = state.read_view.load();
    let board_revision = state.changes.board_revision();
    let params = project_file_params(&project_id, "source-2", "notes.md");
    let ((write, renders), work) =
        work_counts::measure(|| detail_scans::measure(|| state.handle(req("fs.write", params))));
    assert_eq!(write["ok"], true, "{write}");
    for workspace in ["direct", "alias"] {
        let read = state.handle(req(
            "fs.read",
            json!({"workspace_id": workspace, "source_id": "source-2", "path": "notes.md"}),
        ));
        assert_eq!(read["ok"], true, "{read}");
        assert_eq!(read["result"]["revision"], write["result"]["revision"]);
        assert_eq!(read["result"]["content_b64"], b64encode(b"after\n"));
    }
    assert_eq!(renders.base_renders, 2, "{renders:?}");
    assert_eq!(work.workspace_details_full, 0, "{work:?}");
    assert_eq!(work.watched_tasks, 0, "{work:?}");
    assert_eq!(state.changes.board_revision(), board_revision);
    let current = state.read_view.load();
    for (method, owner) in [("board.list", ""), ("workspace.get", "unrelated")] {
        assert!(previous
            .get_shared(method, owner)
            .unwrap()
            .ptr_eq(current.get_shared(method, owner).unwrap()));
    }
}

#[test]
fn project_source_file_save_publishes_an_unobserved_workspace_on_fallback() {
    let (directory, mut state, project_id, _repo, plain) = project_files_fixture();
    state.initialize_snapshot_projection();
    let alias = directory.path().join("late-alias");
    std::os::unix::fs::symlink(&plain, &alias).unwrap();
    state.workspaces.adopt_root(
        &project_id,
        "late".into(),
        "late".into(),
        alias,
        "source-2".into(),
        false,
    );
    let params = project_file_params(&project_id, "source-2", "notes.md");
    let (write, work) = crate::app::snapshot_projection::work_counts::measure(|| {
        state.handle(req("fs.write", params))
    });
    assert_eq!(write["ok"], true, "{write}");
    assert_eq!(work.workspace_details_full, 1, "{work:?}");
    assert!(state
        .read_view
        .load()
        .get_shared("workspace.get", "late")
        .is_some());
}

#[test]
fn project_source_files_refuse_unknown_cross_project_and_mixed_scope_ids() {
    let (directory, mut state, project_id, repo, plain) = project_files_fixture();
    let other = directory.path().join("other-project");
    std::fs::create_dir(&other).unwrap();
    std::fs::write(other.join("notes.md"), "other project's source\n").unwrap();
    let other_id = state.add_project(other.clone(), "main".into());
    // Source ids are project-local: both source-1 rows must select their own root.
    let other_read = state.handle(req(
        "fs.read",
        json!({
            "project_id": other_id, "source_id": "source-1", "path": "notes.md",
        }),
    ));
    assert_eq!(other_read["ok"], true, "{other_read}");
    assert_eq!(
        other_read["result"]["content_b64"],
        b64encode(b"other project's source\n")
    );
    // source-2 exists in the first project but never belonged to this one.
    for params in [
        json!({ "project_id": other_id, "source_id": "source-2" }),
        json!({ "project_id": project_id, "source_id": "missing" }),
        json!({ "project_id": "missing", "source_id": "source-2" }),
    ] {
        for method in ["fs.tree", "fs.read", "fs.write"] {
            let mut params = params.clone();
            params["path"] = json!("notes.md");
            params["expected_revision"] = json!("stale");
            params["content_b64"] = json!("YQ==");
            let response = project_file_rpc(&mut state, method, &params);
            assert_file_refusal(&response, "not_found");
            let field = if params["project_id"] == "missing" {
                "project_id"
            } else {
                "source_id"
            };
            assert!(
                response["error"].as_str().unwrap().contains(field),
                "{response:?}"
            );
        }
    }
    for field in ["workspace_id", "run_id", "worktree_id"] {
        let mut params = project_file_params(&project_id, "source-2", "notes.md");
        params[field] = json!("other-scope");
        for method in ["fs.tree", "fs.read", "fs.write"] {
            let response = project_file_rpc(&mut state, method, &params);
            assert_file_refusal(&response, "invalid_params");
            assert!(
                response["error"].as_str().unwrap().contains("scope"),
                "{response:?}"
            );
        }
    }
    assert_eq!(
        std::fs::read_to_string(repo.join("notes.md")).unwrap(),
        "git source\n"
    );
    assert_eq!(
        std::fs::read_to_string(plain.join("notes.md")).unwrap(),
        "plain source\n"
    );
    assert_eq!(
        std::fs::read_to_string(other.join("notes.md")).unwrap(),
        "other project's source\n"
    );
}

#[test]
fn project_source_files_refuse_host_paths_and_traversal_without_writing() {
    let (directory, mut state, project_id, _repo, plain) = project_files_fixture();
    let outside = directory.path().join("outside.md");
    std::fs::write(&outside, "outside\n").unwrap();
    for path in [
        outside.to_str().unwrap(),
        "../outside.md",
        "plain/../../outside.md",
    ] {
        let params = project_file_params(&project_id, "source-2", path);
        for method in ["fs.tree", "fs.read", "fs.write"] {
            let response = project_file_rpc(&mut state, method, &params);
            assert_file_refusal(&response, "internal");
            assert!(
                response["error"].as_str().unwrap().contains("path"),
                "{response:?}"
            );
            assert_eq!(response["error"], "path escapes the worktree", "{response}");
        }
    }
    let forged = state.handle(req(
        "fs.tree",
        json!({
            "project_id": project_id, "source_id": "source-2", "root": directory.path(),
        }),
    ));
    assert_eq!(forged["error_code"], "invalid_params", "{forged}");
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "outside\n");
    assert_eq!(
        std::fs::read_to_string(plain.join("notes.md")).unwrap(),
        "plain source\n"
    );
}

#[cfg(unix)]
#[test]
fn project_source_files_refuse_symlink_escape_without_writing() {
    use std::os::unix::fs::symlink;
    let (_directory, mut state, project_id, repo, plain) = project_files_fixture();
    symlink(&repo, plain.join("escape")).unwrap();
    symlink(repo.join("notes.md"), plain.join("leaf.md")).unwrap();
    for path in ["escape/notes.md", "leaf.md"] {
        let params = project_file_params(&project_id, "source-2", path);
        for method in ["fs.tree", "fs.read", "fs.write"] {
            let response = project_file_rpc(&mut state, method, &params);
            assert_file_refusal(&response, "internal");
            assert!(
                response["error"].as_str().unwrap().contains("path"),
                "{response:?}"
            );
            assert_eq!(response["error"], "path escapes the worktree", "{response}");
        }
    }
    let tree = project_file_rpc(
        &mut state,
        "fs.tree",
        &json!({
            "project_id": project_id, "source_id": "source-2", "path": "escape",
        }),
    );
    assert_file_refusal(&tree, "internal");
    assert!(tree["error"].as_str().unwrap().contains("path"), "{tree:?}");
    assert_eq!(tree["error"], "path escapes the worktree", "{tree}");
    assert_eq!(
        std::fs::read_to_string(repo.join("notes.md")).unwrap(),
        "git source\n"
    );
}

/// Every scoped verb other than `fs.write`, naming the folder a tab opened,
/// is refused with `conflict` once the source has moved away from it.
fn refuse_every_scoped_verb_naming(
    state: &mut AppState,
    project_id: &str,
    opened: &std::path::Path,
) {
    let sender = SessionSender::detached("uploader");
    for (method, extra) in [
        ("fs.tree", json!({})),
        ("fs.read", json!({})),
        (
            "fs.createDirectory",
            json!({ "parent": "", "name": "assets" }),
        ),
        (
            "fs.createFile",
            json!({ "parent": "", "name": "created.md" }),
        ),
        (
            "fs.uploadBegin",
            json!({ "parent": "", "name": "new.bin", "size": 1 }),
        ),
    ] {
        let mut params = json!({
            "project_id": project_id, "source_id": "source-2",
            "source_path": opened.display().to_string(),
        });
        params
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        if method == "fs.read" {
            params["path"] = json!("notes.md");
        }
        let refused = upload_call(state, &sender, method, params);
        assert_eq!(refused["error_code"], "conflict", "{method}: {refused}");
    }
}

/// A source moved after a tab captured it: the same `source_id` now resolves
/// to the new folder. The tab's `source_path` is the folder it opened, and the
/// bridge refuses every scoped verb that names the old one, even when the
/// revision would still match there.
#[test]
fn project_source_files_refuse_a_source_path_captured_before_the_source_moved() {
    let (directory, mut state, project_id, _repo, plain) = project_files_fixture();
    let moved = directory.path().join("moved");
    std::fs::create_dir(&moved).unwrap();
    std::fs::write(moved.join("notes.md"), "plain source\n").unwrap();
    let mut stale = project_file_params(&project_id, "source-2", "notes.md");
    stale["source_path"] = json!(plain.display().to_string());
    let read = state.handle(req(
        "fs.read",
        json!({
            "project_id": project_id, "source_id": "source-2", "path": "notes.md",
            "source_path": plain.display().to_string(),
        }),
    ));
    assert_eq!(read["ok"], true, "{read}");

    let update = state.handle(req(
        "project.update_source",
        json!({ "project_id": project_id, "source_id": "source-2", "path": moved }),
    ));
    assert_eq!(update["ok"], true, "{update}");

    let save = state.handle(req("fs.write", stale.clone()));
    assert_eq!(save["ok"], false, "{save}");
    assert_eq!(save["error_code"], "conflict", "{save}");
    assert_eq!(save["error"], MOVED_SOURCE, "{save}");
    refuse_every_scoped_verb_naming(&mut state, &project_id, &plain);
    assert_eq!(
        std::fs::read_to_string(moved.join("notes.md")).unwrap(),
        "plain source\n"
    );
    assert_eq!(
        std::fs::read_to_string(plain.join("notes.md")).unwrap(),
        "plain source\n"
    );
    assert!(!moved.join("assets").exists());
    assert!(!moved.join("created.md").exists());
    assert!(!moved.join("new.bin").exists());

    // The folder the source row now names is accepted.
    let row_path = state.projects.get(&project_id).unwrap().sources[1]
        .path
        .display()
        .to_string();
    let mut fresh = stale;
    fresh["source_path"] = json!(row_path);
    let saved = state.handle(req("fs.write", fresh));
    assert_eq!(saved["ok"], true, "{saved}");
    assert_eq!(
        std::fs::read_to_string(moved.join("notes.md")).unwrap(),
        "after\n"
    );
}

#[test]
fn source_path_is_refused_outside_a_project_source_scope() {
    let (_directory, mut state, project_id, repo, _plain) = project_files_fixture();
    let path = repo.display().to_string();
    for params in [
        json!({ "project_id": project_id, "source_path": path }),
        json!({ "run_id": "run-1", "source_path": path }),
        json!({ "workspace_id": "workspace-1", "source_id": "source-1", "source_path": path }),
    ] {
        let refused = state.handle(req("fs.tree", params));
        assert_eq!(refused["error_code"], "invalid_params", "{refused}");
    }
}

/// Paths a Windows or case-insensitive client might expect to alias another
/// file stay literal names on the bridge: a NUL byte, a `\` separator and a
/// case variant neither reach outside the source nor create or replace a file.
#[test]
fn project_source_files_refuse_nul_backslash_and_case_variant_paths_without_writing() {
    let (directory, mut state, project_id, repo, plain) = project_files_fixture();
    let outside = directory.path().join("outside.md");
    std::fs::write(&outside, "plain source\n").unwrap();
    let before: Vec<_> = std::fs::read_dir(&plain)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    let mut paths = vec![
        "notes.md\0",
        "notes.md\0/../../outside.md",
        "..\\outside.md",
        "..\\..\\outside.md",
        "sub\\notes.md",
    ];
    // On a case-insensitive filesystem a variant is the same file inside the
    // source; where case matters it must not reach notes.md.
    if !plain.join("NOTES.md").exists() {
        paths.extend(["NOTES.md", "Notes.MD"]);
    }
    for path in paths {
        let params = project_file_params(&project_id, "source-2", path);
        for method in ["fs.tree", "fs.read", "fs.write"] {
            let response = project_file_rpc(&mut state, method, &params);
            assert_file_refusal(&response, "internal");
        }
    }
    let after: Vec<_> = std::fs::read_dir(&plain)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(before, after);
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "plain source\n");
    assert_eq!(
        std::fs::read_to_string(plain.join("notes.md")).unwrap(),
        "plain source\n"
    );
    assert_eq!(
        std::fs::read_to_string(repo.join("notes.md")).unwrap(),
        "git source\n"
    );
}

#[path = "../fs/lock_tests.rs"]
mod lock_tests;

#[path = "../fs/race_tests.rs"]
mod race_tests;

mod publication_guards;

#[test]
fn large_upload_limits_and_attachment_publication() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0).id.clone();
    let sender = SessionSender::detached("uploader");
    let (_, run) = planned_run_in_review(&mut state, "attachment upload");
    for mut params in [
        json!({"project_id":project, "parent":""}),
        json!({"attachment":{"project_id":project}}),
        json!({"attachment":{"entity_id":run}}),
    ] {
        params["name"] = json!("video.mp4");
        params["size"] = json!(1u64 << 30);
        let begun = upload_call(&mut state, &sender, "fs.uploadBegin", params.clone());
        assert_eq!(begun["ok"], true, "{begun}");
        let id = &begun["result"]["upload_id"];
        let abort = upload_call(
            &mut state,
            &sender,
            "fs.uploadAbort",
            json!({"upload_id":id}),
        );
        assert_eq!(abort["ok"], true, "{abort}");
        params["size"] = json!((1u64 << 30) + 1);
        assert_eq!(
            upload_call(&mut state, &sender, "fs.uploadBegin", params)["error_code"],
            "invalid_params"
        );
    }
    for target in [json!({"project_id":project}), json!({"entity_id":run})] {
        let begun = upload_call(
            &mut state,
            &sender,
            "fs.uploadBegin",
            json!({"attachment":target,"name":"../video.mp4","size":6}),
        );
        assert_eq!(begun["ok"], true, "{begun}");
        let id = begun["result"]["upload_id"].as_str().unwrap();
        for (offset, chunk) in [(0, b"abc"), (3, b"def")] {
            let reply = upload_bytes(&mut state, &sender, id, offset, chunk);
            assert_eq!(reply["ok"], true, "{reply}");
        }
        let finish = upload_call(
            &mut state,
            &sender,
            "fs.uploadFinish",
            json!({"upload_id":id}),
        );
        assert_eq!(finish["ok"], true, "{finish}");
        let leaf = "bef57ec7f53a-video.mp4";
        let local = state.local_attachments_dir().join(leaf);
        assert_eq!(std::fs::read(&local).unwrap(), b"abcdef");
        let path = if target.get("entity_id").is_some() {
            let path = PathBuf::from(".build/attachments").join(leaf);
            let checkout = state.runs[&run].worktree.path.join(&path);
            assert_eq!(std::fs::read(&checkout).unwrap(), b"abcdef");
            assert_repeat_preserves_checkout(&mut state, &sender, &run, &checkout);
            assert_eq!(std::fs::read(&local).unwrap(), b"abcdef");
            path
        } else {
            local
        };
        assert_eq!(
            finish["result"],
            json!({"name":"video.mp4","mime":"video/mp4","path":path,"size":6})
        );
    }
}

fn assert_repeat_preserves_checkout(
    state: &mut AppState,
    sender: &SessionSender,
    run: &str,
    checkout: &Path,
) {
    std::fs::write(checkout, b"edited").unwrap();
    let key = uuid::Uuid::new_v4().to_string();
    let request = json!({"attachment":{"entity_id":run},"name":"video.mp4","size":6});
    let repeat = upload_call(
        state,
        sender,
        "fs.uploadBegin",
        signed_begin(sender, request.clone(), &key, 1),
    );
    let id = repeat["result"]["upload_id"].as_str().unwrap();
    assert_eq!(upload_bytes(state, sender, id, 0, b"abcdef")["ok"], true);
    let again = upload_call(state, sender, "fs.uploadFinish", json!({"upload_id":id}));
    assert_eq!(again["ok"], true, "{again}");
    let next = SessionSender::detached("recovered");
    let receipt = upload_call(
        state,
        &next,
        "fs.uploadBegin",
        signed_begin(&next, request, &key, 1),
    );
    assert_eq!(receipt["result"]["path"], again["result"]["path"]);
    assert_eq!(receipt["result"]["completed"], again["result"]);
    assert_eq!(std::fs::read(checkout).unwrap(), b"edited");
    let fresh = state.runs[run]
        .worktree
        .path
        .join(again["result"]["path"].as_str().unwrap());
    assert_eq!(std::fs::read(&fresh).unwrap(), b"abcdef");
    assert_eq!(
        std::fs::read(
            state
                .local_attachments_dir()
                .join(fresh.file_name().unwrap())
        )
        .unwrap(),
        b"abcdef"
    );
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "run alone for a meaningful process high-water mark; writes 384 MiB"]
fn large_upload_peak_memory() {
    use sha2::{Digest, Sha256};
    fn peak_kib() -> u64 {
        std::fs::read_to_string("/proc/self/status")
            .unwrap()
            .lines()
            .find_map(|line| line.strip_prefix("VmHWM:"))
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .parse()
            .unwrap()
    }

    // Never stage large test data on tmpfs, even when TMPDIR is unset.
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let repo = init_repo_named(dir.path(), "upload");
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0).id.clone();
    let sender = SessionSender::detached("memory-probe");
    const SIZE: u64 = 384 << 20;
    let before = peak_kib();
    let begun = upload_call(
        &mut state,
        &sender,
        "fs.uploadBegin",
        json!({"attachment":{"project_id":project},"name":"memory.bin","size":SIZE}),
    );
    assert_eq!(begun["ok"], true, "{begun}");
    let id = begun["result"]["upload_id"].as_str().unwrap();
    let mut hash = Sha256::new();
    let mut chunk = vec![0u8; 1 << 20];
    for offset in (0..SIZE).step_by(chunk.len()) {
        chunk[..8].copy_from_slice(&offset.to_le_bytes());
        hash.update(&chunk);
        let answer = upload_bytes(&mut state, &sender, id, offset, &chunk);
        assert_eq!(
            answer["result"]["received"],
            offset + chunk.len() as u64,
            "{answer}"
        );
    }
    let finish = upload_call(
        &mut state,
        &sender,
        "fs.uploadFinish",
        json!({"upload_id":id}),
    );
    assert_eq!(finish["result"]["size"], SIZE, "{finish}");
    let path = PathBuf::from(finish["result"]["path"].as_str().unwrap());
    assert!(path.starts_with(dir.path()));
    let mut disk = Sha256::new();
    assert_eq!(
        std::io::copy(&mut std::fs::File::open(&path).unwrap(), &mut disk).unwrap(),
        SIZE
    );
    assert_eq!(disk.finalize(), hash.finalize());
    let peak = peak_kib();
    eprintln!("384 MiB upload, peak RSS {peak} KiB (before {before} KiB)");
    assert!(peak < before + 96 * 1024);
    drop(state);
    dir.close().unwrap();
    assert!(!path.exists());
}

#[test]
fn large_upload_rejects_ambiguous_and_stale_attachment_scopes() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0).id.clone();
    let sender = SessionSender::detached("uploader");
    let (_, run) = planned_run_in_review(&mut state, "attachment guards");
    for mut params in [
        json!({"attachment":{"project_id":project}, "project_id":project, "parent":""}),
        json!({"attachment":{"project_id":project,"entity_id":run}}),
        json!({"attachment":{"project_id":project}, "replace":true}),
        json!({"attachment":{"entity_id":run, "thread_id":"stale"}}),
        json!({"attachment":{"project_id":"missing"}}),
    ] {
        params["name"] = json!("draft.txt");
        params["size"] = json!(12);
        let answer = upload_call(&mut state, &sender, "fs.uploadBegin", params);
        assert_eq!(answer["ok"], false, "{answer}");
        assert!(state.uploads.is_empty());
    }
}

fn signed_begin(session: &SessionSender, mut params: Value, key: &str, seed: u8) -> Value {
    use p256::ecdsa::{signature::Signer, Signature, SigningKey};
    let signer = SigningKey::from_slice(&[seed; 32]).unwrap();
    let signature: Signature =
        signer.sign(format!("build-upload-v1\n{key}\n{}", session.session_id()).as_bytes());
    params["resume_key"] = json!(key);
    params["resume_public_key"] = json!(b64encode(
        signer.verifying_key().to_encoded_point(false).as_bytes()
    ));
    params["resume_signature"] = json!(b64encode(&signature.to_bytes()));
    params
}

#[test]
fn output_cleanup_steps_aside_and_retries_retired_uploads() {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    use std::sync::mpsc;
    use std::time::Duration;

    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let project = app.project_at(0).id.clone();
    let retired = SessionSender::detached("retired");
    let live = SessionSender::detached("live");
    let resumable = SessionSender::detached("resumable");
    let mut begin = |session: &SessionSender, resumable| {
        let mut params = json!({
            "project_id": project, "parent": "", "name": format!("{}.bin", session.session_id()),
            "size": 3,
        });
        if resumable {
            params = signed_begin(session, params, &uuid::Uuid::new_v4().to_string(), 1);
        }
        let reply = upload_call(&mut app, session, "fs.uploadBegin", params);
        assert_eq!(reply["ok"], true, "{reply}");
        reply["result"]["upload_id"].as_str().unwrap().to_string()
    };
    let retired_id = begin(&retired, false);
    let live_id = begin(&live, false);
    let resumable_id = begin(&resumable, true);
    retired.opening().invalidate();
    resumable.opening().invalidate();

    let state = app.shared();
    let handler = AppState::handler(state.clone());
    let narrow = state
        .scopes()
        .try_reserve(
            "test.owner.commit",
            ScopeSet::builder()
                .exclusive(&OwnerChain::project(&project), ScopeLevel::Project)
                .build(),
        )
        .unwrap();
    let (done, finished) = mpsc::channel();
    let cleanup = handler.clone();
    let worker = std::thread::spawn(move || {
        let _ = cleanup.cleanup_outputs();
        done.send(()).unwrap();
    });
    let stepped_aside = finished.recv_timeout(Duration::from_secs(1)).is_ok();
    let read = state.try_scoped(
        "test.device.read",
        ScopeSet::builder()
            .shared(&OwnerChain::default(), ScopeLevel::Device)
            .build(),
    );
    let read_passed = read.is_ok();
    drop(read);
    drop(narrow);
    worker.join().unwrap();
    assert!(
        stepped_aside,
        "periodic cleanup waited behind the held owner"
    );
    assert!(
        read_passed,
        "periodic cleanup queued ahead of a device read"
    );
    assert!(state.lock().unwrap().uploads.contains_key(&retired_id));

    let _ = handler.cleanup_outputs();
    let app = state.lock().unwrap();
    assert!(!app.uploads.contains_key(&retired_id));
    assert!(app.uploads.contains_key(&live_id));
    assert!(app.uploads.contains_key(&resumable_id));
}

#[test]
fn large_upload_reconnect_recovers_a_lost_ack_and_fences_the_old_session() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0).id.clone();
    let old = SessionSender::detached("phone");
    let new = SessionSender::detached("reconnected");
    let key = uuid::Uuid::new_v4().to_string();
    let params = json!({"project_id":project,"parent":"","name":"saved.bin","size":6});
    let begin = upload_call(
        &mut state,
        &old,
        "fs.uploadBegin",
        signed_begin(&old, params.clone(), &key, 1),
    );
    assert_eq!(begin["ok"], true, "{begin}");
    let id = begin["result"]["upload_id"].as_str().unwrap();
    assert_eq!(upload_bytes(&mut state, &old, id, 0, b"abc")["ok"], true);
    for forged in [
        signed_begin(&old, params.clone(), &key, 1),
        signed_begin(&new, params.clone(), &key, 2),
    ] {
        assert_eq!(
            upload_call(&mut state, &new, "fs.uploadBegin", forged)["ok"],
            false
        );
    }
    let request = signed_begin(&new, params, &key, 1);
    let mut changed = request.clone();
    changed["name"] = json!("another.bin");
    assert_eq!(
        upload_call(&mut state, &new, "fs.uploadBegin", changed)["ok"],
        false
    );
    let resumed = upload_call(&mut state, &new, "fs.uploadBegin", request.clone());
    assert_eq!(resumed["result"]["received"], 3, "{resumed}");
    assert_eq!(upload_bytes(&mut state, &old, id, 3, b"def")["ok"], false);
    assert_eq!(
        upload_call(
            &mut state,
            &old,
            "fs.uploadBegin",
            signed_begin(&old, request.clone(), &key, 1)
        )["ok"],
        false
    );
    let id = resumed["result"]["upload_id"].as_str().unwrap();
    assert_eq!(upload_bytes(&mut state, &new, id, 3, b"def")["ok"], true);
    let finish = upload_call(&mut state, &new, "fs.uploadFinish", json!({"upload_id":id}));
    assert_eq!(finish["ok"], true, "{finish}");
    assert_eq!(std::fs::read(repo.join("saved.bin")).unwrap(), b"abcdef");
    let recovered = upload_call(&mut state, &new, "fs.uploadBegin", request);
    assert_eq!(recovered["result"]["completed"], finish["result"]);
}

#[test]
fn large_upload_keeps_disconnected_partials_for_one_hour_only() {
    use std::time::{Duration, Instant};
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0).id.clone();
    for n in 0..9 {
        let session = SessionSender::detached(format!("session-{n}"));
        let key = uuid::Uuid::new_v4().to_string();
        let params = json!({"attachment":{"project_id":project},"name":"video.mp4","size":6});
        let result = upload_call(
            &mut state,
            &session,
            "fs.uploadBegin",
            signed_begin(&session, params, &key, 1),
        );
        assert_eq!(result["ok"], n < 8, "{result}");
        session.opening().invalidate();
        assert!(state.drop_retired_uploads().is_empty());
    }
    let at = Instant::now();
    assert_eq!(
        state.reap_idle_uploads_at(at + Duration::from_secs(3500)),
        0
    );
    assert_eq!(
        state.reap_idle_uploads_at(at + Duration::from_secs(3601)),
        8
    );
    assert_eq!(
        std::fs::read_dir(state.local_attachments_dir())
            .unwrap()
            .count(),
        0
    );
}

#[test]
fn large_upload_cleanup_never_creates_a_partial_or_repeats_a_finish() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0).id.clone();
    let old = SessionSender::detached("before");
    let new = SessionSender::detached("after");
    let key = uuid::Uuid::new_v4().to_string();
    let params = json!({"project_id":project, "parent":"", "name":"movie", "size":3});
    let mut cleanup = signed_begin(&new, params.clone(), &key, 1);
    cleanup["resume_only"] = json!(true);
    let absent = upload_call(&mut state, &new, "fs.uploadBegin", cleanup.clone());
    assert_eq!(absent["error_code"], "not_found", "{absent}");
    assert!(state.uploads.is_empty());
    let begun = upload_call(
        &mut state,
        &old,
        "fs.uploadBegin",
        signed_begin(&old, params.clone(), &key, 1),
    );
    let id = begun["result"]["upload_id"].as_str().unwrap();
    let mut forged = signed_begin(&new, params, &key, 2);
    forged["resume_only"] = json!(true);
    assert_eq!(
        upload_call(&mut state, &new, "fs.uploadBegin", forged)["ok"],
        false
    );
    let bound = upload_call(&mut state, &new, "fs.uploadBegin", cleanup.clone());
    assert_eq!(bound["result"]["upload_id"], id, "{bound}");
    assert_eq!(upload_bytes(&mut state, &new, id, 0, b"abc")["ok"], true);
    let finished = upload_call(&mut state, &new, "fs.uploadFinish", json!({"upload_id":id}));
    let receipt = upload_call(&mut state, &new, "fs.uploadBegin", cleanup);
    assert_eq!(receipt["result"]["completed"], finished["result"]);
    assert!(state.uploads.is_empty());
    assert_eq!(std::fs::read(repo.join("movie")).unwrap(), b"abc");
}

#[test]
fn large_upload_legacy_readers_cannot_collect_an_oversize_body() {
    use crate::app::conversations::{read_thread_attachment, AttachmentHomes};
    use crate::app::tracker::read_task_attachment;
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let homes = AttachmentHomes::from_paths(None, dir.path().to_owned());
    let path = dir.path().join("photo.png");
    let file = std::fs::File::create(&path).unwrap();
    let mut read = json!({"path":"photo.png","offset":0,"length":3});
    file.set_len(50 << 20).unwrap();
    assert!(read_task_attachment(dir.path(), &read).is_ok());
    assert!(read_thread_attachment(homes.clone(), &read).is_ok());
    for size in [(50 << 20) + 1, 1 << 30] {
        file.set_len(size).unwrap();
        for offset in [0, size - 3] {
            read["offset"] = json!(offset);
            let legacy = read_task_attachment(dir.path(), &read).unwrap_err();
            assert!(legacy.contains("Update"), "{legacy}");
            assert_eq!(
                read_thread_attachment(homes.clone(), &read).unwrap_err(),
                legacy
            );
            let mut streaming = read.clone();
            streaming["streaming"] = json!(true);
            let page = read_task_attachment(dir.path(), &streaming).unwrap();
            assert_eq!(page["size"], size);
            assert_eq!(page["content_b64"], "AAAA");
            assert_eq!(
                read_thread_attachment(homes.clone(), &streaming).unwrap(),
                page
            );
        }
    }
    drop(file);
    dir.close().unwrap();
}

#[test]
fn large_upload_versions_track_edits_and_checkout_fallback() {
    use crate::app::conversations::{read_thread_attachment, AttachmentHomes};
    let local = tempfile::tempdir().unwrap();
    let checkout = tempfile::tempdir().unwrap();
    let homes =
        AttachmentHomes::from_paths(Some(checkout.path().to_owned()), local.path().to_owned());
    let params = json!({"path":"clip.txt","length":3,"streaming":true});
    let version = || {
        read_thread_attachment(homes.clone(), &params).unwrap()["version"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let file = checkout.path().join("clip.txt");
    std::fs::write(local.path().join("clip.txt"), b"abcdef").unwrap();
    std::fs::write(&file, b"abcdef").unwrap();
    let first = version();
    assert_eq!(first, version());
    std::thread::sleep(std::time::Duration::from_millis(10));
    std::fs::write(&file, b"abc123").unwrap();
    let edited = version();
    assert_ne!(first, edited);
    std::fs::remove_file(file).unwrap();
    assert_ne!(edited, version());
}

#[test]
fn large_upload_first_rtc_pairing_and_reload_share_quota_but_not_authority() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project = state.project_at(0).id.clone();
    let first = SessionSender::detached("first-offer");
    let reload = SessionSender::detached("reload");
    let hint = uuid::Uuid::new_v4();
    reload.opening().bind_client_hint(Some(hint));
    let params = json!({"attachment":{"project_id":project},"name":"video.mp4","size":6,"quota_hint":hint.to_string()});
    let mut keys = Vec::new();
    for _ in 0..8 {
        let key = uuid::Uuid::new_v4().to_string();
        let request = signed_begin(&first, params.clone(), &key, 1);
        let reply = upload_call(&mut state, &first, "fs.uploadBegin", request);
        assert_eq!(reply["ok"], true, "{reply}");
        keys.push(key);
    }
    first.opening().invalidate();
    assert!(state.drop_retired_uploads().is_empty());
    let denied = upload_call(
        &mut state,
        &reload,
        "fs.uploadBegin",
        signed_begin(&reload, params.clone(), &keys[0], 2),
    );
    assert_eq!(denied["ok"], false);
    let mut fresh = params;
    fresh.as_object_mut().unwrap().remove("quota_hint");
    let mut lookup = signed_begin(&reload, fresh.clone(), &keys[0], 1);
    lookup["resume_only"] = json!(true);
    let resumed = upload_call(&mut state, &reload, "fs.uploadBegin", lookup);
    assert_eq!(resumed["ok"], true, "{resumed}");
    let mut wrong_hint = fresh.clone();
    wrong_hint["quota_hint"] = json!(uuid::Uuid::new_v4().to_string());
    let denied = upload_call(
        &mut state,
        &reload,
        "fs.uploadBegin",
        signed_begin(&reload, wrong_hint, &uuid::Uuid::new_v4().to_string(), 2),
    );
    assert_eq!(denied["error_code"], "busy", "{denied}");
    assert_eq!(state.uploads.len(), 8);
    let other = SessionSender::detached("other");
    other.opening().bind_client_hint(Some(uuid::Uuid::new_v4()));
    let allowed = upload_call(
        &mut state,
        &other,
        "fs.uploadBegin",
        signed_begin(&other, fresh, &uuid::Uuid::new_v4().to_string(), 3),
    );
    assert_eq!(allowed["ok"], true, "{allowed}");
}

#[test]
fn large_upload_losing_disk_space_discards_both_homes_and_the_slot() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("uploader");
    let (_, run) = planned_run_in_review(&mut state, "disk space");
    let checkout = state.runs[&run].worktree.path.join(".build/attachments");
    let count = |path: &Path| {
        std::fs::read_dir(path)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                crate::scoped_upload::is_staging_name(&entry.file_name().to_string_lossy())
            })
            .count()
    };
    let params = json!({"attachment":{"entity_id":run},"name":"movie.mp4","size":6});
    let begun = upload_call(
        &mut state,
        &sender,
        "fs.uploadBegin",
        signed_begin(&sender, params, &uuid::Uuid::new_v4().to_string(), 1),
    );
    let id = begun["result"]["upload_id"].as_str().unwrap();
    assert_eq!(upload_bytes(&mut state, &sender, id, 0, b"abc")["ok"], true);
    let home = state.local_attachments_dir();
    assert_eq!((count(&home), count(&checkout)), (1, 1));
    state.uploads[id].simulate_disk_pressure();
    let failed = upload_bytes(&mut state, &sender, id, 3, b"def");
    assert_eq!(failed["error_code"], "unavailable", "{failed}");
    assert!(failed["error"].as_str().unwrap().contains("512 MiB"));
    assert!(state.uploads.is_empty());
    assert_eq!((count(&home), count(&checkout)), (0, 0));
}

#[test]
fn large_upload_repeated_utf8_names_fit_both_homes() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let sender = SessionSender::detached("phone");
    let (_, run) = planned_run_in_review(&mut state, "repeat");
    for name in [
        format!("{}.mov", "旅".repeat(70)),
        format!("{}.mov", "🎥".repeat(75)),
    ] {
        let params = json!({"attachment":{"entity_id":run},"name":name,"size":6});
        let mut leaves = std::collections::HashSet::new();
        for _ in 0..2 {
            let started = upload_call(
                &mut state,
                &sender,
                "fs.uploadBegin",
                signed_begin(
                    &sender,
                    params.clone(),
                    &uuid::Uuid::new_v4().to_string(),
                    1,
                ),
            );
            let id = started["result"]["upload_id"].as_str().unwrap();
            assert_eq!(
                upload_bytes(&mut state, &sender, id, 0, b"abcdef")["ok"],
                true
            );
            let result = upload_call(
                &mut state,
                &sender,
                "fs.uploadFinish",
                json!({"upload_id":id}),
            );
            assert_eq!(result["ok"], true, "{result}");
            let path = std::path::Path::new(result["result"]["path"].as_str().unwrap());
            let leaf = path.file_name().unwrap().to_str().unwrap();
            assert!(leaf.len() <= 255 && leaf.ends_with(".mov"));
            assert!(leaves.insert(leaf.to_owned()));
            for home in [
                state.local_attachments_dir(),
                state.runs[&run].worktree.path.join(".build/attachments"),
            ] {
                assert_eq!(std::fs::read(home.join(leaf)).unwrap(), b"abcdef");
            }
        }
    }
}
