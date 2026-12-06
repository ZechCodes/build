use super::*;
use crate::models::AgentProvider;
use crate::secrets::MAX_VALUE_BYTES;
use std::process::Command;

#[test]
fn e5_runtime_audited_release_can_finish_after_move_with_frozen_delivery() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let b = f.worker(&a.caller.owner_id);
    let (grant, source) = a.scope();
    let mut original = vec![b'a'; MAX_VALUE_BYTES];
    original[..ORIGINAL.len()].copy_from_slice(ORIGINAL);
    let id = f.stage(&a, grant, &original);
    let operation = f.post(&a, &id);
    let before = frozen_payload(&f, &operation);

    let (mut stalled, writer) = stall_release(&f, &a, &id);
    hooks::assert_last_audit(&f, &a, &id, "released");
    let successor = f.move_grant(&id, &source, &b.scope().1);
    assert!(
        !writer.is_finished(),
        "move committed while the client was stalled"
    );
    let mut delivered = Vec::new();
    stalled.read_to_end(&mut delivered).unwrap();
    f.runtime.block_on(writer).unwrap();
    assert_eq!(delivered, original);

    assert_cli_denied(&a, &id, "secret_revoked");
    b.denied(&id, "secret_unavailable");
    assert_cli_value(&b, &successor);
    hooks::assert_last_audit(&f, &b, &successor, "released");
    assert_frozen_delivery(&f, &operation, &before, &id, &successor, &a);
}

fn stall_release(
    f: &Fixture,
    a: &Session,
    id: &str,
) -> (BufReader<UnixStream>, tokio::task::JoinHandle<()>) {
    let _runtime = f.runtime.enter();
    let (server, mut client) = UnixStream::pair().unwrap();
    socket2::SockRef::from(&server)
        .set_send_buffer_size(1024)
        .unwrap();
    server.set_nonblocking(true).unwrap();
    client.set_read_timeout(Some(WAIT)).unwrap();
    let server = tokio::net::UnixStream::from_std(server).unwrap();
    let running = f.app.lock().unwrap().serve_secret_release_for_test(server);
    writeln!(client, "{}", a.get_request(id)).unwrap();

    // Read only the header. A single reader buffer plus the constrained
    // socket queue cannot hold the 16 KiB value.
    let mut stalled = BufReader::with_capacity(128, client);
    assert_eq!(
        read_header(&mut stalled),
        json!({"ok":true,"length":MAX_VALUE_BYTES})
    );
    assert!(
        !running.is_finished(),
        "the old transfer must still be in flight"
    );
    (stalled, running)
}

fn read_header(stream: &mut BufReader<UnixStream>) -> Value {
    let mut line = String::new();
    stream.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

fn frozen_payload(f: &Fixture, operation: &str) -> crate::operation::OperationPayload {
    f.app
        .lock()
        .unwrap()
        .operation_receipt(operation)
        .unwrap()
        .unwrap()
        .delivery
        .unwrap()
        .payload
        .unwrap()
}

fn assert_frozen_delivery(
    f: &Fixture,
    operation: &str,
    before: &crate::operation::OperationPayload,
    id: &str,
    successor: &str,
    a: &Session,
) {
    let payload = frozen_payload(f, operation);
    let serialized = serde_json::to_string(&payload).unwrap();
    assert_eq!(serialized, serde_json::to_string(before).unwrap());
    let descriptor = serde_json::to_string(&before.messages[0].secrets[0]).unwrap();
    for provider in AgentProvider::ALL {
        for cold in [false, true] {
            let prompt = payload.delivery_prompt(operation, cold, provider);
            assert!(prompt.contains(&descriptor) && prompt.contains(id));
            assert!(prompt.contains("secrets get --id"));
            for hidden in [
                successor.as_bytes(),
                ORIGINAL,
                b"synthetic e5 edited",
                a.env["BRIDGE_SECRET_TOKEN"].as_bytes(),
            ] {
                assert!(!prompt
                    .as_bytes()
                    .windows(hidden.len())
                    .any(|part| part == hidden));
                assert!(!serialized
                    .as_bytes()
                    .windows(hidden.len())
                    .any(|part| part == hidden));
            }
        }
    }
}

#[test]
fn e5_runtime_edit_wins_after_decrypt_and_audit_failure_withholds_bytes() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let b = f.worker(&a.caller.owner_id);
    let (grant, scope) = f.project_scope();
    let id = f.attach(&a, grant);
    let release = f
        .service()
        .release_after_candidate_for_test(&a.caller, &id, || {
            f.rotate(&id, &scope);
        });
    assert!(
        matches!(release, Err(SecretError::Unavailable)),
        "stale decrypted value must fail"
    );
    hooks::assert_last_audit(&f, &a, &id, "secret_unavailable");
    assert_cli_value(&b, &id);
    hooks::assert_last_audit(&f, &b, &id, "released");
    assert_failed_audit_refuses_get(&f, &b, &id);
    let fresh = f.issue(&f.project, &a.caller.owner_id, &a.caller.agent_id);
    assert_cli_denied(&a, &id, "unauthorized");
    assert_cli_value(&fresh, &id);
}

fn assert_failed_audit_refuses_get(f: &Fixture, session: &Session, id: &str) {
    let store = f.store();
    store
        .writer_for_test()
        .execute_batch(
            "CREATE TEMP TRIGGER refuse_e5_release BEFORE INSERT ON secret_audit
         WHEN NEW.outcome='released'
         BEGIN SELECT RAISE(ABORT,'synthetic release audit failure'); END;",
        )
        .unwrap();
    assert_cli_denied(session, id, "secret_unavailable");
    f.audit(id, "released");
    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER refuse_e5_release")
        .unwrap();
}

#[test]
fn e5_runtime_stage_clients_are_bounded_and_leave_a_release_slot() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let b = f.worker(&a.caller.owner_id);
    let (grant, scope) = f.project_scope();
    let id = f.attach(&a, grant);
    let stages = [&a, &b, &a].map(begin_stage);
    assert_stage_socket_full(&b);
    f.rotate(&id, &scope);
    assert_eq!(b.get(&id).unwrap(), EDITED);
    hooks::assert_last_audit(&f, &b, &id, "released");

    for mut stage in stages {
        // End input and wait for the handler to give back its slot.
        let _ = stage.get_mut().shutdown(std::net::Shutdown::Write);
        std::io::copy(&mut stage, &mut std::io::sink()).unwrap();
    }
    let mut stage = begin_stage(&a);
    stage.get_mut().write_all(ORIGINAL).unwrap();
    stage.get_mut().shutdown(std::net::Shutdown::Write).unwrap();
    let reply = read_header(&mut stage);
    assert_eq!(reply["status"], "staged");
    let staged_id = reply["secret"]["secret_id"].as_str().unwrap();
    assert!(!reply
        .to_string()
        .contains(std::str::from_utf8(ORIGINAL).unwrap()));
    a.denied(staged_id, "secret_unavailable");
}

fn begin_stage(session: &Session) -> BufReader<UnixStream> {
    let mut stream = UnixStream::connect(&session.env["BRIDGE_SECRET_STAGE_SOCKET"]).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    let frame = json!({
        "op":"stage_task", "agent_id":session.caller.agent_id,
        "capability":session.env["BRIDGE_SECRET_STAGE_TOKEN"],
        "request_id":Uuid::new_v4().to_string(), "name":"SYNTHETIC_E5_STAGE", "length":ORIGINAL.len(),
        "destination":{"target":"new_body","draft_id":Uuid::new_v4().to_string()},
    });
    writeln!(stream, "{frame}").unwrap();
    let mut stage = BufReader::new(stream);
    assert_eq!(read_header(&mut stage), json!({"ok":true,"status":"ready"}));
    stage
}

fn assert_stage_socket_full(session: &Session) {
    let mut rejected = UnixStream::connect(&session.env["BRIDGE_SECRET_STAGE_SOCKET"]).unwrap();
    rejected.set_read_timeout(Some(WAIT)).unwrap();
    let mut output = Vec::new();
    let closed = rejected.read_to_end(&mut output);
    assert!(
        matches!(closed, Ok(0))
            || closed.is_err_and(|e| e.kind() == std::io::ErrorKind::ConnectionReset)
    );
    assert!(output.is_empty());
}

fn assert_cli_value(session: &Session, id: &str) {
    let (code, stdout, stderr) = cli(session, id);
    assert_eq!(code, Some(0));
    assert_eq!(stdout, EDITED);
    assert!(stderr.is_empty());
}

fn assert_cli_denied(session: &Session, id: &str, error: &str) {
    let (code, stdout, stderr) = cli(session, id);
    assert_eq!(code, Some(1));
    assert!(stdout.is_empty());
    assert_eq!(stderr, format!("{error}\n").as_bytes());
}

const CLI_TEST: &str = "app::tests::secret_lifecycle_e5::runtime::e5_cli_child";

fn cli(session: &Session, id: &str) -> (Option<i32>, Vec<u8>, Vec<u8>) {
    let files = tempfile::tempdir().unwrap();
    let stdout = files.path().join("stdout");
    let stderr = files.path().join("stderr");
    let child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", CLI_TEST, "--nocapture"])
        .env_clear()
        .envs(&session.env)
        .env("BUILD_E5_CLI_ID", id)
        .env("BUILD_E5_CLI_STDOUT", &stdout)
        .env("BUILD_E5_CLI_STDERR", &stderr)
        .current_dir(files.path())
        .output()
        .unwrap();
    assert!(
        child.stderr.is_empty(),
        "CLI test child failed before invoking the command"
    );
    (
        child.status.code(),
        std::fs::read(stdout).unwrap(),
        std::fs::read(stderr).unwrap(),
    )
}

#[test]
fn e5_cli_child() {
    use std::os::fd::AsRawFd;
    let Ok(id) = std::env::var("BUILD_E5_CLI_ID") else {
        return;
    };
    for (key, fd) in [
        ("BUILD_E5_CLI_STDOUT", libc::STDOUT_FILENO),
        ("BUILD_E5_CLI_STDERR", libc::STDERR_FILENO),
    ] {
        let path = std::env::var_os(key).unwrap();
        let file = std::fs::File::create_new(path).unwrap();
        // SAFETY: the child owns both descriptors. Keep libtest's output on
        // its original pipes and send only the CLI's output to these files.
        assert_eq!(unsafe { libc::dup2(file.as_raw_fd(), fd) }, fd);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let channel = std::env::var("BRIDGE_SECRET_CHANNEL").unwrap();
    let code = runtime.block_on(crate::secret_cli::run(&[
        "get".into(),
        "--id".into(),
        id,
        "--env".into(),
        channel,
    ]));
    std::process::exit(code);
}
