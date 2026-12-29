//! Agent-authored chat files use the same intake policy as task evidence.
use super::project_agent::{added_project, items, project_agent, rooted};
use super::tracker_agent_files::ANY_FILES;
use super::tracker_tools::coding_agent;
use super::*;
use crate::app::ATTACHMENT_READ_CHUNK_BYTES;
use crate::mcp::{DoneServer, McpSurface};

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nchat screenshot";

struct Scene {
    _root: tempfile::TempDir,
    _home: tempfile::TempDir,
    state: AppState,
    project: String,
    who: (String, String),
    scratch: tempfile::TempDir,
}

fn scene() -> Scene {
    let root = tempfile::tempdir().unwrap();
    let (home, repo) = init_repo();
    let mut state = boot(root.path());
    let project = added_project(&mut state, &std::fs::canonicalize(repo).unwrap());
    let who = coding_agent(&mut state, &project, "chat");
    Scene {
        _root: root,
        _home: home,
        state,
        project,
        who,
        scratch: tempfile::tempdir().unwrap(),
    }
}

fn boot(root: &Path) -> AppState {
    rooted(root)
        .with_config(root.join("config.json"))
        .unwrap()
        .with_task_store(root.join("store"))
        .unwrap()
}

impl Scene {
    fn made(&self, name: &str, bytes: &[u8]) -> String {
        let path = self.scratch.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        path.display().to_string()
    }

    fn call(&mut self, tool: &str, arguments: Value) -> Result<Value, String> {
        let server = DoneServer::launched(
            &self.who.1,
            Some(
                self.state
                    .agent_mcp_surface(&self.who.0, &self.who.1)
                    .as_str(),
            ),
        );
        let parsed = server.handle_message(&json!({"jsonrpc":"2.0", "id":1, "method":"tools/call", "params":{"name":tool,"arguments":arguments}}).to_string());
        let action = parsed
            .action
            .ok_or_else(|| parsed.reply.unwrap_or_default())?;
        self.state.agent_action(&self.who.0, &self.who.1, action)
    }

    fn post(&mut self, attachments: Value) -> Result<Value, String> {
        self.call(
            "post_thread_message",
            json!({"status":"Working", "body":"Screenshot and log.", "attachments":attachments}),
        )
    }

    fn read(&mut self, who: &(String, String), path: &Value) -> Vec<u8> {
        let read = self.state.handle(req(
            "thread.attachment",
            json!({"entity_id":who.0,"agent_id":who.1,"path":path,"offset":0,"length":1024}),
        ));
        assert_eq!(read["ok"], true, "{read:?}");
        crate::encoding::b64decode(read["result"]["content_b64"].as_str().unwrap()).unwrap()
    }
}

#[test]
fn chat_attachment_schema_matches_task_files_on_both_working_surfaces() {
    for surface in [McpSurface::Coding, McpSurface::Project] {
        let server = DoneServer::for_owner(if surface == McpSurface::Project {
            "project-attachment"
        } else {
            "agent-attachment"
        });
        let list = server.handle_message(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
        let reply: Value = serde_json::from_str(&list.reply.unwrap()).unwrap();
        for tool in [
            "post_thread_message",
            "message_agent",
            "create_task",
            "comment_task",
        ] {
            let schema = &reply["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|entry| entry["name"] == tool)
                .unwrap()["inputSchema"]["properties"]["attachments"];
            assert_eq!(schema["type"], "array", "{surface:?} {tool}: {schema}");
            assert_eq!(schema["maxItems"], 10);
            assert_eq!(schema["items"]["required"], json!(["path"]));
            assert_eq!(schema["items"]["properties"]["name"]["type"], "string");
            let description = schema["description"].as_str().unwrap();
            for promised in ["1 GB", "Any regular file", "PDFs", "archives", "download"] {
                assert!(description.contains(promised), "{tool}: {description}");
            }
        }
    }
}

#[test]
fn chat_files_are_copied_typed_persisted_and_read_after_source_deletion() {
    let mut scene = scene();
    let shot = scene.made("screen.png", PNG);
    let log = scene.made("tests.log", b"passed\n");
    scene
        .post(json!([{ "path": shot, "name":"../Review.png" }, { "path":log }]))
        .unwrap();
    std::fs::remove_file(shot).unwrap();
    let outgoing = items(&mut scene.state, &scene.who.0, &scene.who.1)
        .into_iter()
        .find(|item| item["data"]["body"] == "Screenshot and log.")
        .unwrap();
    let files = &outgoing["data"]["attachments"];
    assert_eq!(files[0]["name"], "Review.png", "{outgoing}");
    assert_eq!(files[0]["mime"], "image/png");
    assert_eq!(files[0]["size"], PNG.len());
    assert_eq!(files[1]["name"], "tests.log");
    assert_eq!(files[1]["mime"], "text/plain");
    assert_eq!(scene.read(&scene.who.clone(), &files[0]["path"]), PNG);
    scene.state = boot(scene._root.path());
    let reloaded = items(&mut scene.state, &scene.who.0, &scene.who.1);
    assert!(
        reloaded
            .iter()
            .any(|item| item["data"]["attachments"] == *files),
        "{reloaded:?}"
    );
    assert_eq!(scene.read(&scene.who.clone(), &files[0]["path"]), PNG);
    let persisted = scene
        .state
        .store
        .as_ref()
        .unwrap()
        .thread_items(&scene.who.1)
        .unwrap();
    let wire = serde_json::to_value(persisted).unwrap();
    assert!(wire.to_string().contains("Review.png"), "{wire}");
}

/// The files each side of an agent's message ends up with, and their bytes.
fn assert_any_files(scene: &mut Scene, who: &(String, String), body: &str) {
    let messages = items(&mut scene.state, &who.0, &who.1);
    let message = messages
        .iter()
        .find(|item| item["data"]["body"] == body)
        .unwrap();
    let files = message["data"]["attachments"].as_array().unwrap();
    assert_eq!(files.len(), 10);
    for (file, (name, bytes, mime)) in files.iter().zip(sent_files()) {
        assert_eq!(file["name"], *name);
        assert_eq!(file["mime"], *mime, "{name}");
        assert_eq!(file["size"], bytes.len(), "{name}");
        assert_eq!(scene.read(who, &file["path"]), *bytes, "{name}");
    }
}

/// One message holds ten files: everything but the two plainest.
fn sent_files() -> impl Iterator<Item = &'static (&'static str, &'static [u8], &'static str)> {
    ANY_FILES
        .iter()
        .filter(|(name, ..)| !matches!(*name, "notes.log" | "latin1.txt"))
}

#[test]
fn any_regular_files_are_posted_and_sent_with_their_names_and_bytes() {
    let mut scene = scene();
    let target = coding_agent(&mut scene.state, &scene.project, "any-files");
    let sources: Vec<String> = sent_files()
        .map(|(name, bytes, _)| scene.made(name, bytes))
        .collect();
    let listed: Vec<Value> = sources.iter().map(|path| json!({ "path": path })).collect();
    scene.post(json!(listed)).unwrap();
    let sent = scene
        .call(
            "message_agent",
            json!({"agent_id":target.1,"body":"Every kind.","attachments":listed}),
        )
        .unwrap();
    for source in sources {
        std::fs::remove_file(source).unwrap();
    }
    let sender = scene.who.clone();
    assert_any_files(&mut scene, &sender, "Screenshot and log.");
    assert_any_files(&mut scene, &sender, "Every kind.");
    assert_any_files(&mut scene, &target, "Every kind.");

    let receipt = scene
        .state
        .operation_receipt(sent["operation_id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let delivered = &receipt.delivery.unwrap().payload.unwrap().messages[0].attachments;
    let root = scene.state.runs[&target.0].worktree.path.clone();
    for (file, (name, bytes, mime)) in delivered.iter().zip(sent_files()) {
        assert_eq!((file.name.as_str(), file.mime.as_str()), (*name, *mime));
        assert_eq!(std::fs::read(root.join(&file.path)).unwrap(), *bytes);
    }
}

#[test]
fn a_large_binary_in_chat_reads_back_in_pages() {
    let mut scene = scene();
    let mut bytes = b"PK\x03\x04\x14\0\0\0".to_vec();
    bytes.extend((0..ATTACHMENT_READ_CHUNK_BYTES).map(|at| (at % 251) as u8));
    let source = scene.made("build output.zip", &bytes);
    scene.post(json!([{ "path":source }])).unwrap();
    let messages = items(&mut scene.state, &scene.who.0, &scene.who.1);
    let file = &messages
        .iter()
        .find(|item| item["data"]["body"] == "Screenshot and log.")
        .unwrap()["data"]["attachments"][0];
    assert_eq!(file["name"], "build output.zip");
    let mut whole = Vec::new();
    while whole.len() < bytes.len() {
        let page = scene.state.handle(req(
            "thread.attachment",
            json!({"entity_id":scene.who.0,"agent_id":scene.who.1,"path":file["path"],"offset":whole.len(),"length":1_048_576}),
        ));
        assert_eq!(page["ok"], true, "{}", page["error"]);
        assert_eq!(page["result"]["mime"], "application/octet-stream");
        assert_eq!(page["result"]["size"], bytes.len());
        whole.extend(
            crate::encoding::b64decode(page["result"]["content_b64"].as_str().unwrap()).unwrap(),
        );
    }
    assert!(whole == bytes, "the pages join to the archive");
}

#[test]
fn project_agent_can_attach_files_in_its_own_chat() {
    let mut scene = scene();
    scene.who = project_agent(&mut scene.state, &scene.project);
    let shot = scene.made("project.png", PNG);
    scene.post(json!([{ "path":shot }])).unwrap();
    let messages = items(&mut scene.state, &scene.who.0, &scene.who.1);
    let file = &messages
        .iter()
        .find(|item| item["data"]["body"] == "Screenshot and log.")
        .unwrap()["data"]["attachments"][0];
    assert_eq!(file["mime"], "image/png");
    assert_eq!(scene.read(&scene.who.clone(), &file["path"]), PNG);
}

#[test]
fn sending_files_records_both_sides_and_freezes_them_in_the_delivery_payload() {
    let mut scene = scene();
    let target = coding_agent(&mut scene.state, &scene.project, "recipient");
    let shot = scene.made("handoff.png", PNG);
    let sent = scene.call("message_agent", json!({"agent_id":target.1,"body":"Inspect the screenshot.","attachments":[{"path":shot}]})).unwrap();
    std::fs::remove_file(shot).unwrap();
    for who in [scene.who.clone(), target.clone()] {
        let messages = items(&mut scene.state, &who.0, &who.1);
        let file = &messages
            .iter()
            .find(|item| item["data"]["body"] == "Inspect the screenshot.")
            .unwrap()["data"]["attachments"][0];
        assert_eq!(file["name"], "handoff.png", "{messages:?}");
        assert_eq!(scene.read(&who, &file["path"]), PNG);
    }
    let receipt = scene
        .state
        .operation_receipt(sent["operation_id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let payload = receipt.delivery.unwrap().payload.unwrap();
    assert_eq!(payload.messages[0].attachments.len(), 1);
    let path = &payload.messages[0].attachments[0].path;
    assert_eq!(
        std::fs::read(scene.state.runs[&target.0].worktree.path.join(path)).unwrap(),
        PNG
    );
    scene.state = boot(scene._root.path());
    let replay = items(&mut scene.state, &target.0, &target.1);
    assert!(replay
        .iter()
        .any(|item| item["data"]["attachments"][0]["name"] == "handoff.png"));
    let stored = scene
        .state
        .store
        .as_ref()
        .unwrap()
        .operation(sent["operation_id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(
        stored.delivery.unwrap().payload.unwrap().messages[0].attachments,
        payload.messages[0].attachments
    );
}

#[test]
fn chat_attachment_intake_refuses_bad_paths_empty_files_counts_and_large_files_without_a_message() {
    let mut scene = scene();
    let empty = scene.made("empty.bin", b"");
    let oversized = scene.scratch.path().join("huge.webm");
    std::fs::File::create(&oversized)
        .unwrap()
        .set_len(crate::app::AGENT_ATTACHMENT_MAX_BYTES + 1)
        .unwrap();
    for (files, expected) in [
        (json!([{ "path":"relative.png" }]), "full path"),
        (
            json!([{ "path":scene.scratch.path().join("missing.png") }]),
            "no file there",
        ),
        (json!([{ "path":scene.scratch.path() }]), "folder"),
        (json!([{ "path":empty }]), "it is empty"),
        (json!([{ "path":oversized }]), "1 GB"),
        (json!(vec![json!({"path":"x"}); 11]), "10 files"),
        (json!({"path":"x"}), "array"),
        (json!([{}]), "path"),
    ] {
        let error = scene.post(files).unwrap_err();
        assert!(error.contains(expected), "{error}: expected {expected}");
    }
    assert!(items(&mut scene.state, &scene.who.0, &scene.who.1)
        .iter()
        .all(|item| item["data"]["body"] != "Screenshot and log."));
}

#[test]
fn chat_attachment_intake_refuses_links_and_does_not_copy_partial_batches() {
    let mut scene = scene();
    let shot = scene.made("good.png", PNG);
    let link = scene.scratch.path().join("link.png");
    std::os::unix::fs::symlink(&shot, &link).unwrap();
    let bad = scene.made("bad.png", b"");
    let store = scene.state.local_attachments_dir();
    let before = std::fs::read_dir(&store)
        .map(|files| files.count())
        .unwrap_or(0);
    for files in [
        json!([{ "path":link }]),
        json!([{ "path":shot }, { "path":bad }]),
    ] {
        assert!(scene.post(files).is_err());
    }
    assert_eq!(
        std::fs::read_dir(store)
            .map(|files| files.count())
            .unwrap_or(0),
        before
    );
}

#[test]
fn forwarding_a_stored_chat_attachment_keeps_shared_bytes_when_sender_is_cleared() {
    let mut scene = scene();
    let shot = scene.made("forward.png", PNG);
    scene.post(json!([{ "path":shot }])).unwrap();
    let outgoing = items(&mut scene.state, &scene.who.0, &scene.who.1)
        .into_iter()
        .find(|item| item["data"]["body"] == "Screenshot and log.")
        .unwrap();
    let file = outgoing["data"]["attachments"][0].clone();
    assert!(
        file.is_object(),
        "the original chat stores its file: {outgoing}"
    );
    let target = coding_agent(&mut scene.state, &scene.project, "forwarded");
    scene
        .call(
            "message_agent",
            json!({"agent_id":target.1,"body":"Forwarded image.","attachments":[file]}),
        )
        .unwrap();
    let retained = scene
        .state
        .store
        .as_ref()
        .unwrap()
        .reset_attachment_leaves(&scene.who.1)
        .unwrap();
    let leaf = Path::new(file["path"].as_str().unwrap())
        .file_name()
        .unwrap()
        .to_string_lossy();
    assert!(
        !retained.contains(leaf.as_ref()),
        "sender reset must retain shared bytes"
    );
    let source_copy = scene.state.runs[&scene.who.0]
        .worktree
        .path
        .join(file["path"].as_str().unwrap());
    std::fs::remove_file(source_copy).unwrap();
    let inbound = items(&mut scene.state, &target.0, &target.1)
        .into_iter()
        .find(|item| item["data"]["body"] == "Forwarded image.")
        .unwrap();
    let path = &inbound["data"]["attachments"][0]["path"];
    assert_eq!(scene.read(&target, path), PNG);
    assert_eq!(
        std::fs::read(
            scene.state.runs[&target.0]
                .worktree
                .path
                .join(path.as_str().unwrap())
        )
        .unwrap(),
        PNG
    );
}

#[test]
fn chat_attachment_actions_still_decode_older_text_only_messages() {
    for value in [
        json!({"action":"post_thread_message", "still_working":true, "body":"Working"}),
        json!({"action":"message_agent", "agent_id":"other", "body":"Hello"}),
    ] {
        let action: crate::mcp::BridgeAction = serde_json::from_value(value).unwrap();
        assert!(serde_json::to_value(action).unwrap()["attachments"].is_null());
    }
}

/// Retention counts what an agent posts here, so the post says it was one. The
/// words Build writes on the agent's side do not.
#[test]
fn only_a_thread_post_is_marked_as_one() {
    let mut scene = scene();
    scene
        .call(
            "post_thread_message",
            json!({"status":"Working","body":"Found it."}),
        )
        .unwrap();
    scene
        .state
        .runs
        .get_mut(&scene.who.0)
        .unwrap()
        .agents
        .iter_mut()
        .find(|agent| agent.id == scene.who.1)
        .unwrap()
        .thread
        .post_outcome(
            crate::thread::MessageOutcome::Failed,
            "The provider failed",
            None,
            "2026-12-23T12:00:00Z",
        );
    let marked: Vec<(Value, Value)> = items(&mut scene.state, &scene.who.0, &scene.who.1)
        .into_iter()
        .filter(|item| item["data"]["role"] == "agent")
        .map(|item| {
            (
                item["data"]["body"].clone(),
                item["data"]["thread_post"].clone(),
            )
        })
        .collect();
    assert_eq!(
        marked,
        [
            (json!("Found it."), json!(true)),
            (json!("The provider failed"), Value::Null)
        ]
    );
}

#[test]
fn a_refused_chat_file_does_not_emit_a_complete_report() {
    let mut scene = scene();
    let source = scene.made("bad.png", b"");
    let frame = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Complete","body":"Finished with evidence.","attachments":[{"path":source}]}}});
    let mut output = Vec::new();
    let mut reports = Vec::new();
    DoneServer::new(&scene.who.1)
        .run_stdio(
            std::io::Cursor::new(format!("{frame}\n")),
            &mut output,
            |report| reports.push(report),
            |action| scene.state.agent_action(&scene.who.0, &scene.who.1, action),
        )
        .unwrap();
    assert!(
        reports.is_empty(),
        "the failed post must not finish the turn"
    );
    let reply: Value = serde_json::from_slice(&output).unwrap();
    assert_eq!(reply["result"]["isError"], true, "{reply}");
    assert!(items(&mut scene.state, &scene.who.0, &scene.who.1)
        .iter()
        .all(|item| item["data"]["body"] != "Finished with evidence."));
}

#[test]
fn a_refused_agent_target_does_not_copy_its_files() {
    let mut scene = scene();
    let source = scene.made("unsent.png", PNG);
    for target in [scene.who.1.clone(), "agent-missing".to_string()] {
        assert!(scene
            .call(
                "message_agent",
                json!({"agent_id":target,"body":"Unsent.","attachments":[{"path":source}]})
            )
            .is_err());
    }
    assert!(!scene.state.local_attachments_dir().exists());
}

#[test]
fn a_large_agent_chat_recording_reads_in_transport_sized_pieces() {
    let mut scene = scene();
    let mut bytes = b"\x1a\x45\xdf\xa3webm".to_vec();
    bytes.resize(ATTACHMENT_READ_CHUNK_BYTES as usize + 37, 42);
    let source = scene.made("recording.webm", &bytes);
    scene.post(json!([{ "path":source }])).unwrap();
    let outgoing = items(&mut scene.state, &scene.who.0, &scene.who.1)
        .into_iter()
        .find(|item| item["data"]["body"] == "Screenshot and log.")
        .unwrap();
    let path = &outgoing["data"]["attachments"][0]["path"];
    let read = scene.state.handle(req(
        "thread.attachment",
        json!({"entity_id":scene.who.0,"agent_id":scene.who.1,"path":path}),
    ));
    assert_eq!(read["ok"], true, "{read:?}");
    assert_eq!(read["result"]["size"], bytes.len());
    let head = crate::encoding::b64decode(read["result"]["content_b64"].as_str().unwrap()).unwrap();
    assert_eq!(head.len() as u64, ATTACHMENT_READ_CHUNK_BYTES);
    let rest = scene.state.handle(req(
        "thread.attachment",
        json!({"entity_id":scene.who.0,"agent_id":scene.who.1,"path":path,"offset":head.len()}),
    ));
    let tail = crate::encoding::b64decode(rest["result"]["content_b64"].as_str().unwrap()).unwrap();
    assert_eq!([head, tail].concat(), bytes);
    let target = coding_agent(&mut scene.state, &scene.project, "large-recording");
    let sent = scene.call("message_agent", json!({"agent_id":target.1,"body":"Full recording.","attachments":[outgoing["data"]["attachments"][0]]})).unwrap();
    let receipt = scene
        .state
        .operation_receipt(sent["operation_id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let file = &receipt.delivery.unwrap().payload.unwrap().messages[0].attachments[0];
    assert_eq!(file.size, bytes.len() as u64);
    assert_eq!(
        std::fs::read(scene.state.runs[&target.0].worktree.path.join(&file.path)).unwrap(),
        bytes
    );
}

#[test]
fn malformed_chat_file_arguments_never_reach_the_daemon_on_either_surface() {
    for owner in ["agent-attachment", "project-attachment"] {
        for tool in ["post_thread_message", "message_agent"] {
            for attachments in [
                json!({"path":"/tmp/x"}),
                json!([null]),
                json!(["x"]),
                json!([{}]),
                json!([{"path":42}]),
                json!([{"path":""}]),
                json!([{"path":"/tmp/x","name":42}]),
            ] {
                let parsed = DoneServer::for_owner(owner).handle_message(&json!({
                    "jsonrpc":"2.0","id":1,"method":"tools/call",
                    "params":{"name":tool,"arguments":{"status":"Complete","agent_id":"other","body":"Completed.","attachments":attachments}}
                }).to_string());
                assert!(parsed.action.is_none(), "{owner} {tool}: {attachments}");
                assert!(parsed.report.is_none(), "a refused post must not complete");
                let reply: Value = serde_json::from_str(&parsed.reply.unwrap()).unwrap();
                assert_eq!(reply["result"]["isError"], true, "{reply}");
            }
        }
    }
}

/// Real MCP intake and RPC replies consumed by the SPA wire integration test.
#[test]
fn agent_attachment_chat_wire_probe() {
    let mut scene = scene();
    let size = ATTACHMENT_READ_CHUNK_BYTES as usize + 123_123;
    let bytes: Vec<u8> = b"Build attachment probe: complete log evidence.\n"
        .iter()
        .copied()
        .cycle()
        .take(size)
        .collect();
    let source = scene.made("complete-run.log", &bytes);
    scene.post(json!([{ "path":source }])).unwrap();
    let target = coding_agent(&mut scene.state, &scene.project, "wire-recipient");
    scene.call("message_agent", json!({"agent_id":target.1,"body":"Full log for review.","attachments":[{"path":source}]})).unwrap();
    std::fs::remove_file(source).unwrap();
    scene.state = boot(scene._root.path());
    let thread = scene.state.handle(req(
        "thread.page",
        json!({"entity_id":scene.who.0,"agent_id":scene.who.1}),
    ));
    assert_eq!(thread["ok"], true, "{thread}");
    let recipient_thread = scene.state.handle(req(
        "thread.page",
        json!({"entity_id":target.0,"agent_id":target.1}),
    ));
    assert_eq!(recipient_thread["ok"], true, "{recipient_thread}");
    let file = &thread["result"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["data"]["body"] == "Screenshot and log.")
        .unwrap()["data"]["attachments"][0];
    let path = file["path"].clone();
    let default_reply = scene.state.handle(req(
        "thread.attachment",
        json!({"entity_id":scene.who.0,"agent_id":scene.who.1,"path":path}),
    ));
    assert_eq!(default_reply["ok"], true, "{default_reply}");
    assert_eq!(default_reply["result"]["size"], size);
    assert_eq!(
        crate::encoding::b64decode(default_reply["result"]["content_b64"].as_str().unwrap())
            .unwrap()
            .len() as u64,
        ATTACHMENT_READ_CHUNK_BYTES
    );
    let mut ranged_replies = Vec::new();
    let mut reconstructed = Vec::new();
    for offset in (0..size).step_by(1_048_576) {
        let reply = scene.state.handle(req("thread.attachment", json!({"entity_id":scene.who.0,"agent_id":scene.who.1,"path":path,"offset":offset,"length":1_048_576})));
        assert_eq!(reply["ok"], true);
        reconstructed.extend(
            crate::encoding::b64decode(reply["result"]["content_b64"].as_str().unwrap()).unwrap(),
        );
        ranged_replies.push(reply);
    }
    assert_eq!(reconstructed, bytes);
    println!(
        "AGENT_ATTACHMENT_WIRE={}",
        json!({
            "thread":thread["result"], "recipient_thread":recipient_thread["result"],
            "entity_id":scene.who.0, "agent_id":scene.who.1,
            "path":path, "name":file["name"], "mime":file["mime"],
            "size":size, "sha256":crate::app::sha256_hex(&bytes),
            "default_reply":default_reply, "ranged_replies":ranged_replies,
        })
    );
}

#[test]
fn in_progress_uploads_are_not_attachments() {
    let scene = scene();
    let store = scene.state.local_attachments_dir();
    std::fs::create_dir_all(&store).unwrap();
    let part = store.join(format!(".build-upload-{}.part", uuid::Uuid::new_v4()));
    std::fs::write(&part, PNG).unwrap();
    let path = part.to_str().unwrap();
    assert!(scene.state.resolve_task_attachment(path).is_err());
    assert!(scene.state.resolve_attachment(&scene.who.0, path).is_err());
}

#[test]
fn repeated_agent_attachment_preserves_an_edited_checkout_file() {
    let mut scene = scene();
    let shot = scene.made("repeat.png", PNG);
    scene.post(json!([{"path":shot}])).unwrap();
    let first = items(&mut scene.state, &scene.who.0, &scene.who.1)
        .into_iter()
        .find(|item| item["data"]["attachments"][0].is_object())
        .unwrap();
    let original = &first["data"]["attachments"][0];
    let checkout = scene.state.runs[&scene.who.0]
        .worktree
        .path
        .join(original["path"].as_str().unwrap());
    std::fs::write(&checkout, b"my edits").unwrap();
    for file in [json!({"path":shot}), original.clone()] {
        scene.post(json!([file])).unwrap();
        assert_eq!(std::fs::read(&checkout).unwrap(), b"my edits");
    }
    let posted: Vec<_> = items(&mut scene.state, &scene.who.0, &scene.who.1)
        .into_iter()
        .filter_map(|item| {
            item["data"]["attachments"][0]["path"]
                .as_str()
                .map(str::to_owned)
        })
        .collect();
    assert_eq!(posted.len(), 3);
    for path in posted
        .into_iter()
        .filter(|path| path != original["path"].as_str().unwrap())
    {
        assert_eq!(scene.read(&scene.who.clone(), &json!(path)), PNG);
    }
}

fn assert_batch_paths(scene: &mut Scene, who: &(String, String), files: &Value) {
    assert_eq!(files[0]["name"], "Before");
    assert_eq!(files[1]["name"], "After");
    assert_ne!(files[0]["path"], files[1]["path"]);
    for file in files.as_array().unwrap() {
        let path = Path::new(file["path"].as_str().unwrap());
        let leaf = path.file_name().unwrap().to_str().unwrap();
        assert!(leaf.len() <= 255 && leaf.ends_with(".png"));
        let checkout = scene.state.runs[&who.0].worktree.path.join(path);
        let durable = scene.state.local_attachments_dir().join(leaf);
        assert_eq!(std::fs::read(checkout).unwrap(), PNG);
        assert_eq!(std::fs::read(durable).unwrap(), PNG);
        assert_eq!(scene.read(who, &file["path"]), PNG);
    }
}

fn post_pair_twice(scene: &mut Scene, before: &str, after: &str) {
    for _ in 0..2 {
        scene
            .post(json!([{"path":before,"name":"Before"},{"path":after,"name":"After"}]))
            .unwrap();
    }
    let who = scene.who.clone();
    let mut paths = std::collections::HashSet::new();
    for item in items(&mut scene.state, &who.0, &who.1) {
        if item["data"]["body"] == "Screenshot and log." {
            let files = &item["data"]["attachments"];
            assert_batch_paths(scene, &who, files);
            for file in files.as_array().unwrap() {
                assert!(paths.insert(file["path"].as_str().unwrap().to_owned()));
            }
        }
    }
    assert_eq!(paths.len(), 4);
}

#[test]
fn attachment_batch_keeps_both_labels_for_the_same_file() {
    let mut scene = scene();
    let shot = scene.made("frame.png", PNG);
    post_pair_twice(&mut scene, &shot, &shot);
}

#[test]
fn attachment_batch_reserves_the_truncated_utf8_name() {
    let mut scene = scene();
    // Both source leaves fit on disk. Adding the hash truncates the only
    // difference, so the second copy must already use a fresh name.
    let prefix = "🎥".repeat(60);
    let first = scene.made(&format!("{prefix}a.png"), PNG);
    let second = scene.made(&format!("{prefix}b.png"), PNG);
    post_pair_twice(&mut scene, &first, &second);
}

#[test]
fn attachment_batch_forwards_one_stored_file_under_two_labels() {
    let mut scene = scene();
    let shot = scene.made("source.png", PNG);
    scene.post(json!([{"path":shot}])).unwrap();
    let path = items(&mut scene.state, &scene.who.0, &scene.who.1)
        .into_iter()
        .find(|item| item["data"]["body"] == "Screenshot and log.")
        .unwrap()["data"]["attachments"][0]["path"]
        .clone();
    let target = coding_agent(&mut scene.state, &scene.project, "forward");
    scene
        .call(
            "message_agent",
            json!({"agent_id":target.1, "body":"Both", "attachments":[
                {"path":path,"name":"Before"},{"path":path,"name":"After"}
            ]}),
        )
        .unwrap();
    let messages = items(&mut scene.state, &target.0, &target.1);
    let files = &messages
        .iter()
        .find(|item| item["data"]["body"] == "Both")
        .unwrap()["data"]["attachments"];
    assert_batch_paths(&mut scene, &target, files);
}
