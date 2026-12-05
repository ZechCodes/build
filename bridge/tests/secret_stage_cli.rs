//! Exercise both runtime facades with synthetic stdin and purpose-specific sockets.
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::unix::fs::symlink;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

const ID: &str = "sec_00000000-0000-4000-8000-000000000001";
const REQUEST_ID: &str = "00000000-0000-4000-8000-000000000002";
const DRAFT_ID: &str = "00000000-0000-4000-8000-000000000003";
const OTHER_REQUEST: &str = "00000000-0000-4000-8000-000000000004";
const NAME: &str = "fixture label";
const TOKEN: &str = "synthetic-private-stage-marker";
const RELEASE_TOKEN: &str = "synthetic-private-release-marker";
const VALUE: &[u8] = b" \n synthetic-stdin-marker \t ";
const VALUE_MARKER: &[u8] = b"synthetic-stdin-marker";
const OTHER_VALUE: &[u8] = b"synthetic-retry-with-different-bytes";
const READY: &[u8] = b"{\"ok\":true,\"status\":\"ready\"}\n";

#[derive(Clone, Copy)]
enum Facade {
    Installed,
    Repository,
}

const FACADES: [Facade; 2] = [Facade::Installed, Facade::Repository];

struct Fixture {
    root: tempfile::TempDir,
    facade: Facade,
}

impl Fixture {
    fn new(facade: Facade) -> Self {
        let root = tempfile::tempdir().unwrap();
        let binary = root.path().join("build-bridge");
        symlink(env!("CARGO_BIN_EXE_build-bridge"), &binary).unwrap();
        build_bridge::runtime_launcher::install_sibling(&binary).unwrap();
        if matches!(facade, Facade::Repository) {
            // Cargo's fixture needs no uv installation or network. The actual
            // repository script still parses and forwards through its normal
            // Python entry point.
            let uv = root.path().join("uv");
            std::fs::write(
                &uv,
                concat!(
                    "#!/bin/sh\nset -eu\n",
                    "[ \"$1 $2 $3\" = 'run --frozen --project' ]\n",
                    "[ \"$4\" -ef \"$PYTHONPATH\" ]\n",
                    "[ \"$5\" = buildctl ]\nshift 5\nexec /usr/bin/python3 -m buildctl \"$@\"\n",
                ),
            )
            .unwrap();
            std::fs::set_permissions(&uv, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        Self { root, facade }
    }

    fn socket(&self) -> std::path::PathBuf {
        self.root.path().join("stage.sock")
    }

    fn command(&self, channel: Option<&str>) -> Command {
        let mut cmd = Command::new(match self.facade {
            Facade::Installed => self.root.path().join(".build-runtime/buildctl"),
            Facade::Repository => Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/buildctl"),
        });
        cmd.env_clear()
            .current_dir(self.root.path())
            .env(
                "PATH",
                std::env::join_paths([self.root.path(), Path::new("/usr/bin"), Path::new("/bin")])
                    .unwrap(),
            )
            .env(
                "PYTHONPATH",
                concat!(env!("CARGO_MANIFEST_DIR"), "/../tools/buildctl"),
            )
            .env("HOME", self.root.path())
            .env("TMPDIR", self.root.path())
            .env("HISTFILE", self.root.path().join("history"))
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .env("TOKIO_WORKER_THREADS", "2")
            .env(
                "BRIDGE_SECRET_BRIDGE",
                self.root.path().join("build-bridge"),
            )
            .env("BRIDGE_SECRET_STAGE_SOCKET", self.socket())
            .env("BRIDGE_SECRET_STAGE_TOKEN", TOKEN)
            .env(
                "BRIDGE_SECRET_SOCKET",
                self.root.path().join("release.sock"),
            )
            .env("BRIDGE_SECRET_TOKEN", RELEASE_TOKEN)
            .env("BRIDGE_SECRET_CHANNEL", "dev")
            .env("BRIDGE_SECRET_OWNER", "owner-fixture")
            .env("BRIDGE_SECRET_AGENT", "agent-fixture");
        if let Some(channel) = channel {
            cmd.args(["--env", channel]);
        }
        cmd.arg("secrets");
        cmd
    }

    fn listen(&self) -> UnixListener {
        let path = self.socket();
        if path.exists() {
            std::fs::remove_file(&path).unwrap();
        }
        let listener = UnixListener::bind(path).unwrap();
        listener.set_nonblocking(true).unwrap();
        listener
    }

    fn sinks_are_clean(&self) {
        let mut entries: Vec<_> = std::fs::read_dir(self.root.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        entries.sort();
        let mut expected = vec![".build-runtime", "build-bridge", "stage.sock"];
        if matches!(self.facade, Facade::Repository) {
            expected.push("uv");
            assert_markers_absent(&std::fs::read(self.root.path().join("uv")).unwrap());
        }
        assert_eq!(entries, expected);
        let runtime = self.root.path().join(".build-runtime");
        assert_eq!(std::fs::read_dir(&runtime).unwrap().count(), 1);
        assert_markers_absent(&std::fs::read(runtime.join("buildctl")).unwrap());
    }
}

fn stage_task(command: &mut Command) -> &mut Command {
    stage_task_for(command, REQUEST_ID)
}

fn stage_task_for<'a>(command: &'a mut Command, request_id: &str) -> &'a mut Command {
    command.args([
        "stage-task",
        "--stdin",
        "--target",
        "new_body",
        "--draft-id",
        DRAFT_ID,
        "--request-id",
        request_id,
        "--name",
        NAME,
    ])
}

fn stage_status(command: &mut Command) -> &mut Command {
    command.args(["stage-status", "--request-id", REQUEST_ID])
}

fn child(command: &mut Command, value: &[u8]) -> Child {
    let mut child = start(command);
    // The client bounds stdin before connecting, so even the maximum frame can
    // arrive through a pipe smaller than the frame.
    let write = child.stdin.take().unwrap().write_all(value);
    match write {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::BrokenPipe => {}
        Err(error) => panic!("fixture stdin failed: {error}"),
    }
    child
}

fn start(command: &mut Command) -> Child {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

fn request(listener: &UnixListener, child: &mut Child) -> BufReader<UnixStream> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                assert!(
                    child.try_wait().unwrap().is_none() && Instant::now() < deadline,
                    "launcher did not connect to the synthetic stage socket"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("fixture socket accept failed: {error}"),
        }
    };
    stream
        .set_read_timeout(Some(Duration::from_secs(8)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(8)))
        .unwrap();
    #[cfg(target_os = "linux")]
    assert_markers_absent(&std::fs::read(format!("/proc/{}/cmdline", child.id())).unwrap());
    BufReader::new(stream)
}

fn read_header(stream: &mut BufReader<UnixStream>, expected: Value) {
    let mut line = String::new();
    stream.read_line(&mut line).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), expected);
}

fn header(length: Option<usize>) -> Value {
    let mut header = json!({
        "agent_id": "agent-fixture",
        "capability": TOKEN,
        "op": "stage_status",
        "request_id": REQUEST_ID,
    });
    if let Some(length) = length {
        header["op"] = json!("stage_task");
        header["destination"] = json!({"target": "new_body", "draft_id": DRAFT_ID});
        header["name"] = json!(NAME);
        header["length"] = json!(length);
    }
    header
}

fn reply(status: &str) -> Value {
    json!({
        "ok": true,
        "status": status,
        "secret": {
            "secret_id": ID,
            "request_id": REQUEST_ID,
            "name": NAME,
            "scope": "project",
            "stage": {"kind": "task", "target": "new_body", "project_id": "proj-fixture", "draft_id": DRAFT_ID},
            "ttl_seconds": null,
            "created_at": 100,
            "staged_until": 86500,
            "expires_at": null,
        },
    })
}

fn send_reply(stream: &mut BufReader<UnixStream>, reply: &Value) {
    let bytes = format!("{reply}\n");
    for chunk in bytes.as_bytes().chunks(7) {
        stream.get_mut().write_all(chunk).unwrap();
    }
}

fn accept_value(stream: &mut BufReader<UnixStream>, expected: &[u8]) {
    // A premature body cannot hide in the fixture's buffered reader.
    assert!(stream.buffer().is_empty());
    stream.get_mut().write_all(READY).unwrap();
    let mut actual = Vec::new();
    stream.read_to_end(&mut actual).unwrap();
    assert_eq!(actual, expected);
}

fn assert_markers_absent(bytes: &[u8]) {
    for marker in [
        VALUE_MARKER,
        OTHER_VALUE,
        TOKEN.as_bytes(),
        RELEASE_TOKEN.as_bytes(),
    ] {
        assert!(!bytes.windows(marker.len()).any(|window| window == marker));
    }
}

fn assert_reply(output: Output, code: i32, expected: Value) {
    assert_eq!(output.status.code(), Some(code));
    assert!(output.stderr.is_empty());
    assert_markers_absent(&output.stdout);
    assert_eq!(output.stdout.last(), Some(&b'\n'));
    assert_eq!(
        output.stdout.iter().filter(|&&byte| byte == b'\n').count(),
        1
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        expected
    );
}

fn assert_error(output: Output, code: i32, diagnostic: &str) {
    assert_eq!(output.status.code(), Some(code));
    assert!(output.stdout.is_empty());
    assert_eq!(output.stderr, format!("{diagnostic}\n").as_bytes());
}

#[test]
fn both_launchers_stage_a_complete_value_and_reconcile_without_more_bytes() {
    for facade in FACADES {
        let fixture = Fixture::new(facade);
        let mut value = VALUE.to_vec();
        value.resize(16 * 1024, b'x');
        let listener = fixture.listen();
        let mut fresh = child(
            stage_task_for(&mut fixture.command(Some("dev")), OTHER_REQUEST),
            &value,
        );
        let mut stream = request(&listener, &mut fresh);
        let mut fresh_header = header(Some(value.len()));
        fresh_header["request_id"] = json!(OTHER_REQUEST);
        read_header(&mut stream, fresh_header);
        accept_value(&mut stream, &value);
        let mut accepted = reply("staged");
        accepted["secret"]["request_id"] = json!(OTHER_REQUEST);
        send_reply(&mut stream, &accepted);
        drop(stream);
        assert_reply(fresh.wait_with_output().unwrap(), 0, accepted);

        let mut lost = child(stage_task(&mut fixture.command(Some("dev"))), VALUE);
        let mut stream = request(&listener, &mut lost);
        read_header(&mut stream, header(Some(VALUE.len())));
        accept_value(&mut stream, VALUE);
        let original = reply("staged");
        drop(stream);
        assert_error(lost.wait_with_output().unwrap(), 1, "secret_unavailable");

        let mut replay = child(stage_task(&mut fixture.command(Some("dev"))), OTHER_VALUE);
        let mut stream = request(&listener, &mut replay);
        read_header(&mut stream, header(Some(OTHER_VALUE.len())));
        let mut repeat = original.clone();
        repeat["status"] = json!("already_staged");
        send_reply(&mut stream, &repeat);
        let mut sent = Vec::new();
        stream.read_to_end(&mut sent).unwrap();
        assert!(sent.is_empty());
        assert_reply(replay.wait_with_output().unwrap(), 3, repeat);

        let mut lookup = start(stage_status(&mut fixture.command(Some("dev"))));
        // Retain stdin's writer across the lookup to prove status never waits
        // for input or EOF.
        let _producer = lookup.stdin.take().unwrap();
        let mut stream = request(&listener, &mut lookup);
        read_header(&mut stream, header(None));
        let mut status = original;
        status["status"] = json!("stage_status");
        status["state"] = json!("staged");
        send_reply(&mut stream, &status);
        assert_reply(lookup.wait_with_output().unwrap(), 0, status);
        fixture.sinks_are_clean();
    }
}

#[test]
fn invalid_launch_or_input_fails_without_contacting_the_peer() {
    for facade in FACADES {
        let fixture = Fixture::new(facade);
        let listener = fixture.listen();
        for (channel, code, diagnostic) in [
            (None, 2, "invalid_arguments"),
            (Some("prod"), 1, "unauthorized"),
        ] {
            let output = child(stage_task(&mut fixture.command(channel)), VALUE)
                .wait_with_output()
                .unwrap();
            assert_error(output, code, diagnostic);
        }
        for key in ["BRIDGE_SECRET_STAGE_SOCKET", "BRIDGE_SECRET_STAGE_TOKEN"] {
            let mut command = fixture.command(Some("dev"));
            command.env_remove(key);
            let output = child(stage_task(&mut command), VALUE)
                .wait_with_output()
                .unwrap();
            assert_error(output, 1, "unauthorized");
        }
        let oversized = vec![b'x'; 16 * 1024 + 1];
        for value in [b"".as_slice(), b"nul\0byte", b"\xff", &oversized] {
            let output = child(stage_task(&mut fixture.command(Some("dev"))), value)
                .wait_with_output()
                .unwrap();
            assert_error(output, 1, "secret_invalid");
        }
        assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        std::fs::remove_file(fixture.socket()).unwrap();
        let output = child(stage_task(&mut fixture.command(Some("dev"))), VALUE)
            .wait_with_output()
            .unwrap();
        assert_error(output, 1, "unauthorized");
    }
}

#[test]
fn refusing_or_old_peers_get_no_value_and_diagnostics_are_fixed() {
    for facade in FACADES {
        let fixture = Fixture::new(facade);
        let listener = fixture.listen();
        for (response, diagnostic) in [
            (
                b"{\"ok\":false,\"error\":\"unauthorized\"}\n".as_slice(),
                "unauthorized",
            ),
            (
                b"{\"ok\":false,\"error\":\"unsupported_feature\"}\n",
                "unsupported_feature",
            ),
            (b"{\"ok\":true,\"length\":4}\n", "secret_unavailable"),
            (
                b"{\"ok\":false,\"error\":\"synthetic-private-stage-marker\"}\n",
                "secret_unavailable",
            ),
            (b"{\"ok\":true,\"status\":\"ready\"", "secret_unavailable"),
        ] {
            let mut client = child(stage_task(&mut fixture.command(Some("dev"))), VALUE);
            let mut stream = request(&listener, &mut client);
            read_header(&mut stream, header(Some(VALUE.len())));
            stream.get_mut().write_all(response).unwrap();
            stream
                .get_mut()
                .shutdown(std::net::Shutdown::Write)
                .unwrap();
            let mut sent = Vec::new();
            stream.read_to_end(&mut sent).unwrap();
            assert!(sent.is_empty());
            assert_error(client.wait_with_output().unwrap(), 1, diagnostic);
        }
        fixture.sinks_are_clean();
    }
}

#[test]
fn wrong_purpose_token_is_sent_only_to_the_stage_socket() {
    let fixture = Fixture::new(Facade::Installed);
    let listener = fixture.listen();
    let release = UnixListener::bind(fixture.root.path().join("release.sock")).unwrap();
    release.set_nonblocking(true).unwrap();
    let mut command = fixture.command(Some("dev"));
    command.env("BRIDGE_SECRET_STAGE_TOKEN", RELEASE_TOKEN);
    let mut client = child(stage_task(&mut command), VALUE);
    let mut stream = request(&listener, &mut client);
    let mut expected = header(Some(VALUE.len()));
    expected["capability"] = json!(RELEASE_TOKEN);
    read_header(&mut stream, expected);
    send_reply(&mut stream, &json!({"ok": false, "error": "unauthorized"}));
    let mut sent = Vec::new();
    stream.read_to_end(&mut sent).unwrap();
    assert!(sent.is_empty());
    assert_error(client.wait_with_output().unwrap(), 1, "unauthorized");
    assert_eq!(release.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
}

#[test]
fn existing_targets_forward_only_their_task_id_and_optional_ttl() {
    for (facade, target) in FACADES.into_iter().zip(["body", "comment"]) {
        let fixture = Fixture::new(facade);
        let listener = fixture.listen();
        let mut command = fixture.command(Some("dev"));
        command.args([
            "stage-task",
            "--stdin",
            "--target",
            target,
            "--draft-id",
            DRAFT_ID,
            "--request-id",
            REQUEST_ID,
            "--name",
            NAME,
            "--task-id",
            "task-fixture",
            "--ttl-seconds",
            "60",
        ]);
        let mut client = child(&mut command, VALUE);
        let mut stream = request(&listener, &mut client);
        let destination = json!({"target":target,"draft_id":DRAFT_ID,"task_id":"task-fixture"});
        let mut expected = header(Some(VALUE.len()));
        expected["destination"] = destination.clone();
        expected["ttl_seconds"] = json!(60);
        read_header(&mut stream, expected);
        accept_value(&mut stream, VALUE);
        let mut accepted = reply("staged");
        accepted["secret"]["stage"] = destination;
        accepted["secret"]["stage"]["kind"] = json!("task");
        accepted["secret"]["stage"]["project_id"] = json!("proj-fixture");
        accepted["secret"]["ttl_seconds"] = json!(60);
        send_reply(&mut stream, &accepted);
        assert_reply(client.wait_with_output().unwrap(), 0, accepted);
    }
}

#[test]
fn final_reply_must_be_complete_and_match_the_requested_stage() {
    let fixture = Fixture::new(Facade::Installed);
    let listener = fixture.listen();
    let mut extra = reply("staged");
    extra["secret"]["value"] = json!(TOKEN);
    let mut other_name = reply("staged");
    other_name["secret"]["name"] = json!(TOKEN);
    let mut other_request = reply("staged");
    other_request["secret"]["request_id"] = json!(DRAFT_ID);
    for response in [extra, other_name, other_request] {
        let mut client = child(stage_task(&mut fixture.command(Some("dev"))), VALUE);
        let mut stream = request(&listener, &mut client);
        read_header(&mut stream, header(Some(VALUE.len())));
        accept_value(&mut stream, VALUE);
        send_reply(&mut stream, &response);
        assert_error(client.wait_with_output().unwrap(), 1, "secret_unavailable");
    }
    let mut client = child(stage_task(&mut fixture.command(Some("dev"))), VALUE);
    let mut stream = request(&listener, &mut client);
    read_header(&mut stream, header(Some(VALUE.len())));
    accept_value(&mut stream, VALUE);
    stream.get_mut().write_all(&vec![b'x'; 2049]).unwrap();
    assert_error(client.wait_with_output().unwrap(), 1, "secret_unavailable");
}

#[test]
fn partial_peer_reply_obeys_the_socket_deadline() {
    let fixture = Fixture::new(Facade::Installed);
    let listener = fixture.listen();
    let mut client = child(stage_task(&mut fixture.command(Some("dev"))), VALUE);
    let mut stream = request(&listener, &mut client);
    read_header(&mut stream, header(Some(VALUE.len())));
    stream.get_mut().write_all(b"{\"ok\":true").unwrap();
    let mut sent = Vec::new();
    stream.read_to_end(&mut sent).unwrap();
    assert!(sent.is_empty());
    assert_error(client.wait_with_output().unwrap(), 1, "secret_unavailable");
}

#[test]
fn stage_requires_stdin_eof_before_contacting_the_peer() {
    let fixture = Fixture::new(Facade::Installed);
    let listener = fixture.listen();
    let mut client = start(stage_task(&mut fixture.command(Some("dev"))));
    let mut producer = client.stdin.take().unwrap();
    producer.write_all(VALUE).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while client.try_wait().unwrap().is_none() {
        assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        if Instant::now() >= deadline {
            client.kill().unwrap();
            let _ = client.wait();
            panic!("stage continued to wait for stdin EOF after its deadline");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_error(client.wait_with_output().unwrap(), 1, "secret_invalid");
    fixture.sinks_are_clean();
}

#[test]
fn stage_and_status_require_the_matching_reply_sequence() {
    let fixture = Fixture::new(Facade::Installed);
    let listener = fixture.listen();
    let mut client = child(stage_task(&mut fixture.command(Some("dev"))), VALUE);
    let mut stream = request(&listener, &mut client);
    read_header(&mut stream, header(Some(VALUE.len())));
    send_reply(&mut stream, &reply("staged"));
    let mut sent = Vec::new();
    stream.read_to_end(&mut sent).unwrap();
    assert!(sent.is_empty());
    assert_error(client.wait_with_output().unwrap(), 1, "secret_unavailable");

    let mut lookup = start(stage_status(&mut fixture.command(Some("dev"))));
    let _producer = lookup.stdin.take().unwrap();
    let mut stream = request(&listener, &mut lookup);
    read_header(&mut stream, header(None));
    stream.get_mut().write_all(READY).unwrap();
    assert_error(lookup.wait_with_output().unwrap(), 1, "secret_unavailable");
}

#[test]
fn missing_draft_id_uses_the_same_fixed_argument_error_in_both_facades() {
    for facade in FACADES {
        let fixture = Fixture::new(facade);
        let output = fixture
            .command(Some("dev"))
            .args([
                "stage-task",
                "--stdin",
                "--target",
                "new_body",
                "--request-id",
                REQUEST_ID,
                "--name",
                NAME,
            ])
            .output()
            .unwrap();
        assert_error(output, 2, "invalid_arguments");
    }
}
