use super::*;
use crate::app::ATTACHMENT_READ_CHUNK_BYTES;

// ---- thread.attach: files sent with a conversation message -------------

pub(in crate::app::tests) const ONE_PIXEL_PNG: &[u8] =
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR one pixel";

/// The reviewer's file has to become something the AGENT can open. It lands
/// in the worktree the agent already works in, the message carries the path,
/// and the agent's mail hands it that path verbatim.
#[test]
fn an_attached_file_lands_in_the_worktree_and_rides_the_message() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "attach a screenshot");
    let worktree = state.runs[&run_id].worktree.path.clone();

    let attached = state.handle(req(
        "thread.attach",
        json!({
            "entity_id": run_id,
            "filename": "screenshot.png",
            "content_b64": b64encode(ONE_PIXEL_PNG),
        }),
    ));
    assert_eq!(attached["ok"], true, "{attached:?}");
    let attachment = attached["result"].clone();
    assert_eq!(attachment["name"], "screenshot.png");
    assert_eq!(attachment["mime"], "image/png");
    assert_eq!(attachment["size"], ONE_PIXEL_PNG.len());
    let path = attachment["path"].as_str().unwrap().to_string();
    assert!(
        path.starts_with(".build/attachments/"),
        "an attachment lives in its own fenced folder: {path}"
    );
    assert_eq!(
        std::fs::read(worktree.join(&path)).unwrap(),
        ONE_PIXEL_PNG,
        "the bytes must be on disk before the message references them"
    );

    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "body": "the button is misaligned here",
            "attachments": [attachment],
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");

    let unread = read_unread(&mut state, &run_id);
    let message = &unread["messages"][0];
    assert_eq!(message["body"], "the button is misaligned here");
    assert_eq!(message["attachments"][0]["path"], path);
    assert_eq!(message["attachments"][0]["name"], "screenshot.png");
}

/// Attachments are conversation, not work. They must never show up as an
/// uncommitted change in the diff the human is reviewing, nor ride the
/// agent's own `git add -A`.
#[test]
fn an_attachment_is_invisible_to_git() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "attachments stay out of the diff");
    let worktree = state.runs[&run_id].worktree.path.clone();

    state.handle(req(
        "thread.attach",
        json!({
            "entity_id": run_id,
            "filename": "screenshot.png",
            "content_b64": b64encode(ONE_PIXEL_PNG),
        }),
    ));

    // -uall, because the default collapses an untracked directory to one
    // line and would pass whether or not the ignore rule exists.
    let status = std::process::Command::new("git")
        .args(["status", "--porcelain", "-uall"])
        .current_dir(&worktree)
        .output()
        .unwrap();
    let status = String::from_utf8_lossy(&status.stdout).to_string();
    assert!(
        !status.contains("attachments"),
        "git must not see the attachment: {status}"
    );
}

/// A filename comes straight from the reviewer's machine, so it is hostile
/// input: traversal, separators and control characters all get flattened
/// into one leaf that cannot leave the attachments folder.
#[test]
fn a_hostile_filename_cannot_escape_the_attachments_folder() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "hostile names");
    let worktree = state.runs[&run_id].worktree.path.clone();

    let attached = state.handle(req(
        "thread.attach",
        json!({
            "entity_id": run_id,
            "filename": "../../../../etc/passwd",
            "content_b64": b64encode(b"root:x:0:0"),
        }),
    ));
    assert_eq!(attached["ok"], true, "{attached:?}");
    let path = attached["result"]["path"].as_str().unwrap().to_string();
    assert!(path.starts_with(".build/attachments/"), "{path}");
    assert!(!path.contains(".."), "{path}");
    let written = std::fs::canonicalize(worktree.join(&path)).unwrap();
    assert!(
        written.starts_with(std::fs::canonicalize(&worktree).unwrap()),
        "the file must land inside the worktree: {written:?}"
    );
}

/// The relay carries one frame per attachment, so an upload bigger than the
/// frame is refused with a limit the client can show — not a dropped socket.
#[test]
fn an_oversized_attachment_is_refused_with_its_limit() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "too big");

    let refused = state.handle(req(
        "thread.attach",
        json!({
            "entity_id": run_id,
            "filename": "huge.bin",
            "content_b64": b64encode(&vec![0u8; ATTACHMENT_MAX_BYTES as usize + 1]),
        }),
    ));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(
        refused["error"]
            .as_str()
            .unwrap_or_default()
            .contains(&ATTACHMENT_MAX_BYTES.to_string()),
        "the refusal must name the limit: {refused:?}"
    );
}

/// A message may only reference bytes this bridge wrote. Otherwise a post
/// is an arbitrary-path read primitive dressed up as a conversation.
#[test]
fn posting_cannot_reference_a_path_the_bridge_did_not_write() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "no smuggling");

    for path in [
        ".build/mcp.json",
        "../../etc/hosts",
        ".build/attachments/ghost.png",
    ] {
        let refused = state.handle(req(
            "thread.post",
            json!({
                "entity_id": run_id,
                "body": "look",
                "attachments": [{ "name": "x", "path": path, "mime": "image/png", "size": 1 }],
            }),
        ));
        assert_eq!(refused["ok"], false, "{path} must be refused: {refused:?}");
    }
}

/// The reviewer's own view has to render what they sent, and the browser
/// cannot reach the disk — so the bytes come back through the same entity
/// that took them, with no worktree scope for the caller to get wrong.
#[test]
fn an_attachment_reads_back_for_the_surface_that_sent_it() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "read it back");

    let attached = state.handle(req(
        "thread.attach",
        json!({
            "entity_id": run_id,
            "filename": "screenshot.png",
            "content_b64": b64encode(ONE_PIXEL_PNG),
        }),
    ));
    let path = attached["result"]["path"].as_str().unwrap().to_string();

    let read = state.handle(req(
        "thread.attachment",
        json!({ "entity_id": run_id, "path": path }),
    ));
    assert_eq!(read["ok"], true, "{read:?}");
    assert_eq!(read["result"]["mime"], "image/png");
    assert_eq!(
        b64decode(read["result"]["content_b64"].as_str().unwrap()).unwrap(),
        ONE_PIXEL_PNG
    );

    let escaped = state.handle(req(
        "thread.attachment",
        json!({ "entity_id": run_id, "path": ".build/mcp.json" }),
    ));
    assert_eq!(
        escaped["ok"], false,
        "only attachments read back: {escaped:?}"
    );
}

/// A screenshot on its own IS the message. Demanding a caption for a file
/// the reviewer already chose to send would just produce "see attached".
#[test]
fn a_file_can_be_sent_with_no_words_at_all() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "wordless send");

    let attached = state.handle(req(
        "thread.attach",
        json!({
            "entity_id": run_id,
            "filename": "screenshot.png",
            "content_b64": b64encode(ONE_PIXEL_PNG),
        }),
    ));
    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "body": "",
            "attachments": [attached["result"].clone()],
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");

    let unread = read_unread(&mut state, &run_id);
    assert_eq!(unread["messages"][0]["body"], "");
    assert_eq!(
        unread["messages"][0]["attachments"][0]["name"],
        "screenshot.png"
    );

    // Only an attachment earns the exemption: an empty send with nothing on
    // it is still a mistake, and posting it would look like a dropped edit.
    let empty = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "body": "   " }),
    ));
    assert_eq!(empty["ok"], false, "{empty:?}");
}

/// A conversation outlives its checkouts — implementations get archived —
/// so a screenshot sent last week must not render as a broken image once
/// its tree is gone.
#[test]
fn an_attachment_outlives_the_worktree_it_was_written_into() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "outlive the checkout");
    let worktree = state.runs[&run_id].worktree.path.clone();

    let attached = state.handle(req(
        "thread.attach",
        json!({
            "entity_id": run_id,
            "filename": "screenshot.png",
            "content_b64": b64encode(ONE_PIXEL_PNG),
        }),
    ));
    let path = attached["result"]["path"].as_str().unwrap().to_string();
    state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "body": "here is the mock",
            "attachments": [attached["result"].clone()],
        }),
    ));

    std::fs::remove_dir_all(worktree.join(".build").join("attachments")).unwrap();
    let read = state.handle(req(
        "thread.attachment",
        json!({ "entity_id": run_id, "path": path }),
    ));
    assert_eq!(read["ok"], true, "the durable copy answers: {read:?}");
    assert_eq!(
        b64decode(read["result"]["content_b64"].as_str().unwrap()).unwrap(),
        ONE_PIXEL_PNG
    );
}

/// Check the shared contract of an unranged read, an offset-only read, and
/// a requested range larger than the transport permits.
fn assert_attachment_first_piece(reply: &Value, complete: &[u8]) -> Vec<u8> {
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["result"]["size"], complete.len());
    assert_eq!(reply["result"]["offset"], 0);
    let piece = b64decode(reply["result"]["content_b64"].as_str().unwrap()).unwrap();
    assert_eq!(piece.len() as u64, ATTACHMENT_READ_CHUNK_BYTES);
    assert!(piece == complete[..ATTACHMENT_READ_CHUNK_BYTES as usize]);
    piece
}

#[test]
fn thread_attachment_pages_are_bounded_and_cover_the_last_byte() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "page a recording");
    let path = ".build/attachments/recording.webm";
    let bytes: Vec<u8> = (0..ATTACHMENT_READ_CHUNK_BYTES as usize + 13)
        .map(|index| (index % 251) as u8)
        .collect();
    let target = state.runs[&run_id].worktree.path.join(path);
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, &bytes).unwrap();

    let unranged = state.handle(req(
        "thread.attachment",
        json!({ "entity_id": run_id, "path": path }),
    ));
    let unranged_bytes = assert_attachment_first_piece(&unranged, &bytes);

    let read = |state: &mut AppState, offset: u64, length: Option<u64>| {
        let mut params = json!({ "entity_id": run_id, "path": path, "offset": offset });
        if let Some(length) = length {
            params["length"] = json!(length);
        }
        state.handle(req("thread.attachment", params))
    };
    let first = read(&mut state, 0, None);
    assert_attachment_first_piece(&first, &bytes);
    let capped = read(&mut state, 0, Some(u64::MAX));
    assert_attachment_first_piece(&capped, &bytes);

    let last = read(&mut state, ATTACHMENT_READ_CHUNK_BYTES, Some(u64::MAX));
    assert_eq!(last["ok"], true, "{last:?}");
    assert_eq!(last["result"]["offset"], ATTACHMENT_READ_CHUNK_BYTES);
    let last_bytes = b64decode(last["result"]["content_b64"].as_str().unwrap()).unwrap();
    assert_eq!(last_bytes, bytes[ATTACHMENT_READ_CHUNK_BYTES as usize..]);
    assert!(
        [unranged_bytes, last_bytes].concat() == bytes,
        "the default piece and ranged continuation cover every byte"
    );
    let short = read(&mut state, 7, Some(3));
    assert_eq!(
        b64decode(short["result"]["content_b64"].as_str().unwrap()).unwrap(),
        bytes[7..10]
    );
}

#[test]
fn thread_attachment_refuses_bad_offsets() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "bad offset");
    let path = ".build/attachments/offset.webm";
    let target = state.runs[&run_id].worktree.path.join(path);
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(target, b"bytes").unwrap();
    let past_end = state.handle(req(
        "thread.attachment",
        json!({ "entity_id": run_id, "path": path, "offset": 6, "length": 9 }),
    ));
    assert_eq!(past_end["result"]["content_b64"], "");
    assert_eq!(past_end["result"]["size"], 5);
    for bad_offset in [json!(-1), json!("7"), json!(1.5)] {
        let refused = state.handle(req(
            "thread.attachment",
            json!({
                "entity_id": run_id, "path": path, "offset": bad_offset,
            }),
        ));
        assert_eq!(refused["error_code"], "invalid_params", "{refused:?}");
    }
}

#[test]
fn attachment_admission_refreshes_old_files_before_durable_publication() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "attachment admission");
    let relative = ".build/attachments/old.png";
    let message_file = state.runs[&run_id].worktree.path.join(relative);
    let task_file = state.local_attachments_dir().join("old-task.png");
    let mirror = state.local_attachments_dir().join("old.png");
    let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(100);
    for file in [&message_file, &task_file, &mirror] {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, ONE_PIXEL_PNG).unwrap();
        std::fs::File::open(file)
            .unwrap()
            .set_modified(old)
            .unwrap();
    }
    let before = std::time::SystemTime::now();
    state
        .parse_message_attachments(
            &run_id,
            &json!({"attachments":[{"path":relative}]}),
            crate::app::conversations::AttachmentAuthor::User,
        )
        .unwrap();
    state
        .parse_task_attachments(
            &json!({"attachments":[{"path":task_file}]}),
            crate::app::conversations::AttachmentAuthor::User,
        )
        .unwrap();
    for file in [&message_file, &task_file, &mirror] {
        assert!(
            std::fs::metadata(file).unwrap().modified().unwrap() >= before,
            "{} must stay safe until its reference commits",
            file.display()
        );
    }
}

#[test]
fn checkout_staging_never_follows_links_or_recreates_a_removed_checkout() {
    use crate::app::conversations::prepare_attachment_checkout;
    use std::os::unix::fs::symlink;

    let root = tempfile::tempdir().unwrap();
    let checkout = root.path().join("checkout");
    let build = checkout.join(".build");
    let home = build.join("attachments");
    assert!(prepare_attachment_checkout(&home).is_err());
    assert!(!checkout.exists());

    let other = root.path().join("other");
    std::fs::create_dir(&other).unwrap();
    std::fs::create_dir(&checkout).unwrap();
    symlink(&other, &build).unwrap();
    assert!(prepare_attachment_checkout(&home).is_err());
    assert!(!other.join("attachments").exists());

    std::fs::remove_file(&build).unwrap();
    std::fs::create_dir(&build).unwrap();
    let ignore = build.join(".gitignore");
    let target = other.join("notes");
    std::fs::write(&target, b"untouched").unwrap();
    symlink(&target, &ignore).unwrap();
    assert!(prepare_attachment_checkout(&home).is_err());
    assert_eq!(std::fs::read(&target).unwrap(), b"untouched");
    std::fs::remove_file(&ignore).unwrap();
    std::fs::write(&ignore, b"mcp.json").unwrap();
    prepare_attachment_checkout(&home).unwrap();
    prepare_attachment_checkout(&home).unwrap();
    assert_eq!(std::fs::read(&ignore).unwrap(), b"mcp.json\nattachments/\n");
}

#[test]
fn thread_attachment_reuses_unchanged_small_files_and_preserves_checkout_edits() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run) = planned_run_in_review(&mut state, "reattach a file");
    let root = state.runs[&run].worktree.path.clone();
    let mut send = || {
        let reply = state.handle(req(
            "thread.attach",
            json!({
                "entity_id": run, "filename":format!("{}.txt", "旅".repeat(70)), "content_b64":b64encode(b"recipe")
            }),
        ));
        assert_eq!(reply["ok"], true, "{reply}");
        root.join(reply["result"]["path"].as_str().unwrap())
    };
    let first = send();
    assert_eq!(first, send());
    std::fs::write(&first, b"edited").unwrap();
    let second = send();
    assert_ne!(first, second);
    assert_eq!(second.extension().unwrap(), "txt");
    assert_eq!(std::fs::read(first).unwrap(), b"edited");
    assert_eq!(std::fs::read(second).unwrap(), b"recipe");
}
