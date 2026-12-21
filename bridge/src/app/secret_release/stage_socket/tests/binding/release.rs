use super::*;
use crate::app::AppMutex;
use crate::carrier::SessionSender;
use crate::execution::CallContext;
use crate::secret_cli::stage_from_test_pipe;
use std::io::Write;
use std::path::PathBuf;

const RETRY: &[u8] = b"synthetic stage retry with different input bytes";

const TASK_FILE: (&str, &str) = ("task-steps.md", "# Qualification steps\n");
const COMMENT_FILE: (&str, &str) = ("comment-result.md", "# Qualification result\n");

struct StdinClient<'a> {
    socket: PathBuf,
    agent: &'a str,
    token: &'a str,
}

impl StdinClient<'_> {
    async fn run(
        &self,
        args: &[&str],
        input: &[u8],
    ) -> std::result::Result<(i32, Value), &'static str> {
        let (reader, mut writer) = std::io::pipe().unwrap();
        writer.write_all(input).unwrap();
        drop(writer);
        let args = args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        let (code, json) = stage_from_test_pipe(
            &args,
            self.socket.clone(),
            self.agent,
            self.token,
            std::fs::File::from(std::os::fd::OwnedFd::from(reader)),
        )
        .await?;
        assert_clean(&json);
        Ok((code, serde_json::from_slice(&json).unwrap()))
    }

    async fn stage(
        &self,
        request: &str,
        draft: &str,
        target: &str,
        task: Option<&str>,
        input: &[u8],
    ) -> std::result::Result<(i32, Value), &'static str> {
        let mut args = vec![
            "stage-task",
            "--env",
            "dev",
            "--stdin",
            "--target",
            target,
            "--draft-id",
            draft,
            "--request-id",
            request,
            "--name",
            target,
            "--ttl-seconds",
            "120",
        ];
        if let Some(task) = task {
            args.extend(["--task-id", task]);
        }
        self.run(&args, input).await
    }

    async fn status(&self, request: &str) -> Value {
        let (code, status) = self
            .run(
                &["stage-status", "--env", "dev", "--request-id", request],
                &[],
            )
            .await
            .unwrap();
        assert_eq!(code, 0);
        assert_eq!(status["status"], "stage_status");
        status
    }
}

async fn lose_final_reply(listener: UnixListener, actual: PathBuf) -> Value {
    let (incoming, _) = listener.accept().await.unwrap();
    let mut client = BufReader::new(incoming);
    let mut server = BufReader::new(UnixStream::connect(actual).await.unwrap());
    let mut header = Zeroizing::new(Vec::new());
    client.read_until(b'\n', &mut header).await.unwrap();
    server.write_all(&header).await.unwrap();

    let mut ready = Vec::new();
    server.read_until(b'\n', &mut ready).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&ready).unwrap()["status"],
        "ready"
    );
    client.write_all(&ready).await.unwrap();
    let mut input = Zeroizing::new(vec![0; MARKER.len()]);
    client.read_exact(&mut input).await.unwrap();
    assert_eq!(client.read(&mut [0]).await.unwrap(), 0);
    server.write_all(&input).await.unwrap();
    drop(input);
    server.shutdown().await.unwrap();
    // Observe the daemon's durable acceptance without forwarding it to the client.
    reply(&mut server).await
}

async fn stage_before_filing(client: &StdinClient<'_>, root: &Path) -> Value {
    let request = new_uuid();
    let draft = new_uuid();
    let (code, staged) = client
        .stage(&request, &draft, "new_body", None, MARKER)
        .await
        .unwrap();
    assert_eq!(code, 0);
    assert_eq!(staged["status"], "staged");
    let (code, replay) = client
        .stage(&request, &draft, "new_body", None, RETRY)
        .await
        .unwrap();
    assert_eq!(code, 3);
    assert_eq!(replay["status"], "already_staged");
    assert_eq!(replay["secret"], staged["secret"]);

    let dropped_request = new_uuid();
    let proxy_path = root.join("reply-loss.sock");
    let listener = UnixListener::bind(&proxy_path).unwrap();
    let proxy = tokio::spawn(lose_final_reply(listener, client.socket.clone()));
    let lossy = StdinClient {
        socket: proxy_path,
        agent: client.agent,
        token: client.token,
    };
    assert_eq!(
        lossy
            .stage(&dropped_request, &new_uuid(), "new_body", None, MARKER)
            .await
            .err(),
        Some("secret_unavailable")
    );
    let accepted = proxy.await.unwrap();
    assert_eq!(accepted["status"], "staged");
    let status = client.status(&dropped_request).await;
    assert_eq!(status["state"], "staged");
    assert_eq!(status["secret"], accepted["secret"]);
    staged["secret"].clone()
}

async fn register_task_attachments(
    root: &Path,
    state: &Arc<AppMutex>,
    client: &StdinClient<'_>,
    worker: &str,
    first: &Value,
) -> (String, String, [String; 3]) {
    let first_id = first["secret_id"].as_str().unwrap();
    let mut create = refs(first);
    create["title"] = json!("Release qualification");
    create["body"] = json!("Original task body");
    create["attachments"] = task_file(root, TASK_FILE);
    let filed = invoke(root, client.agent, state, "create_task", &create).await;
    let task = filed["task"]["id"].as_str().unwrap().to_owned();
    assert_eq!(filed["task"]["secrets"][0]["secret_id"], first_id);

    let body = stage_existing(client, "body", &task).await;
    let mut append = refs(&body);
    append["task_id"] = json!(task);
    append["expected_secret_ids"] = json!([first_id]);
    let attached = invoke(root, client.agent, state, "attach_task_secrets", &append).await;
    assert_eq!(attached["secrets"][0]["secret_id"], first_id);
    assert_eq!(attached["secrets"][1]["secret_id"], body["secret_id"]);

    invoke(root, worker, state, "track_task", &json!({"task_id":task})).await;
    let comment = stage_existing(client, "comment", &task).await;
    let mut post = refs(&comment);
    post["task_id"] = json!(task);
    post["attachments"] = task_file(root, COMMENT_FILE);
    let posted = invoke(root, client.agent, state, "comment_task", &post).await;
    let comment_id = posted["comment"]["id"].as_str().unwrap().to_owned();
    assert_eq!(posted["comment"]["body"], "");
    assert_eq!(
        posted["comment"]["secrets"][0]["secret_id"],
        comment["secret_id"]
    );

    (
        task,
        comment_id,
        [first, &body, &comment].map(|secret| secret["secret_id"].as_str().unwrap().to_owned()),
    )
}

fn task_file(root: &Path, (name, contents): (&str, &str)) -> Value {
    let path = root.join(name);
    std::fs::write(&path, contents).unwrap();
    json!([{"path": path}])
}

async fn stage_existing(client: &StdinClient<'_>, target: &str, task: &str) -> Value {
    let (code, staged) = client
        .stage(&new_uuid(), &new_uuid(), target, Some(task), MARKER)
        .await
        .unwrap();
    assert_eq!(code, 0);
    assert_eq!(staged["status"], "staged");
    staged["secret"].clone()
}

fn refs(stage: &Value) -> Value {
    json!({
        "secret_ids": [stage["secret_id"]],
        "draft_id": stage["stage"]["draft_id"],
        "operation_id": new_uuid(),
    })
}

async fn invoke(
    root: &Path,
    agent: &str,
    state: &Arc<AppMutex>,
    name: &str,
    params: &Value,
) -> Value {
    let input = call(name, params);
    assert_clean(input.as_bytes());
    let protected = matches!(name, "create_task" | "attach_task_secrets" | "comment_task");
    let reply = stdio_request(root, DoneServer::for_owner(agent), state, input, protected).await;
    assert_clean(reply.to_string().as_bytes());
    reply
}

async fn verify_release(path: &Path, agent: &str, token: &str, id: &str, error: Option<&str>) {
    let mut client = BufReader::new(UnixStream::connect(path).await.unwrap());
    let response = send_header(
        &mut client,
        &json!({
            "agent_id": agent, "capability": token, "secret_id": id, "request_id": new_uuid()
        }),
    )
    .await;
    assert_clean(response.to_string().as_bytes());
    if let Some(error) = error {
        assert_eq!(response["error"], error);
        assert_eq!(client.read(&mut [0]).await.unwrap(), 0);
    } else {
        assert_eq!(response["length"], MARKER.len());
        let mut bytes = Zeroizing::new(vec![0; MARKER.len()]);
        client.read_exact(&mut bytes).await.unwrap();
        assert!(
            bytes.as_slice() == MARKER,
            "release carries the original staged bytes"
        );
    }
}

fn scan(bytes: &[u8]) -> bool {
    [MARKER, RETRY]
        .iter()
        .any(|marker| bytes.windows(marker.len()).any(|window| window == *marker))
}

fn assert_clean(bytes: &[u8]) {
    assert!(
        !scan(bytes),
        "synthetic stage marker reached an incidental sink"
    );
}

mod evidence;

/// The bus can hold the secrets change past a test's own flush: the realtime
/// window after the previous push holds it here, as the background flusher
/// does while it gathers. The drain waits for the push instead of racing it.
#[tokio::test]
async fn release_drain_waits_for_a_secrets_push_the_window_still_holds() {
    let changes = crate::changes::ChangeBus::new(std::time::Duration::from_millis(300));
    crate::changes::ChangeBus::spawn_flusher(changes.clone());
    let (browser, mut pushes, key) = SessionSender::observable("held-secrets-push");
    changes.subscribe(
        &browser,
        crate::changes::SubscriptionSpec {
            id: "held-secrets-push".into(),
            scope: crate::changes::Scope::All,
            kinds: crate::changes::Kind::ALL.into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    let secret_change = |revision: u64| {
        json!({"type":"secrets.changed","scope":"project","project_id":"project-a",
            "revision":revision,"secret_ids":["sec_synthetic"]})
    };
    changes.note_secret_change(secret_change(1));
    assert_eq!(changes.flush(), 1, "the first push opens the window");
    pushes.try_recv().unwrap();
    changes.note_secret_change(secret_change(2));

    let delivered = evidence::pushes_through_secrets(&changes, &mut pushes, &key).await;
    assert!(
        delivered.iter().any(|push| push["revision"] == 2),
        "the held secrets push was drained before it was sent"
    );
}

#[tokio::test]
async fn task_secret_release_stdin_to_mcp_to_scoped_read_release_and_revoke() {
    let mut f = Fixture::new();
    install_mcp(&mut f);
    let stage_path = f.root.path().join("qualified.stage");
    let stage_server = start_listener(&f, &stage_path).await;
    let release_path = f.root.path().join("qualified.secrets");
    let listener = bind_private_listener(&release_path).await.unwrap();
    let release_server = tokio::spawn(transport::serve(listener, f.release_plane.clone()));
    let repo = f.root.path().join("source");
    evidence::git(&repo, &["init", "--quiet", "--initial-branch=main"]);
    let worker = f
        .app
        .agent_add(&json!({"entity_id":f.owner,"project_role":"worker"}))
        .unwrap()["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    f.app.test_install_mcp_token(worker.clone(), MCP.into());
    let store = f.store().clone();
    let state = f.app.shared();
    let client = StdinClient {
        socket: stage_path,
        agent: &f.agent,
        token: &f.stage_token,
    };

    let (browser, mut pushes, key) = SessionSender::observable("task-secret-release-sweep");
    let changes = state.lock().unwrap().changes.clone();
    changes.subscribe(
        &browser,
        crate::changes::SubscriptionSpec {
            id: "task-secret-release-sweep".into(),
            scope: crate::changes::Scope::All,
            kinds: crate::changes::Kind::ALL.into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    let first = stage_before_filing(&client, f.root.path()).await;
    let (task, comment, ids) =
        register_task_attachments(f.root.path(), &state, &client, &worker, &first).await;
    evidence::scoped_reads(&repo, &f.agent, &state, &task, &comment, &ids).await;
    for id in &ids {
        verify_release(&release_path, &f.agent, &f.release_token, id, None).await;
        evidence::revoke(&state, &f.project, id);
        verify_release(
            &release_path,
            &f.agent,
            &f.release_token,
            id,
            Some("secret_revoked"),
        )
        .await;
    }
    let delivered = evidence::pushes_through_secrets(&changes, &mut pushes, &key).await;
    evidence::notice(&state, &f.owner, &worker, &comment, &ids[2]);
    evidence::sweep(&store, &repo, &delivered);

    stage_server.abort();
    release_server.abort();
}
