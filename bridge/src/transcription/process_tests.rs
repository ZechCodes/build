use super::*;
use crate::isolation::test_fixture::write_executable;
use std::path::PathBuf;
use tokio::time::{sleep, timeout};

const MAX_OUTPUT: usize = 1000;

struct Fixture {
    dir: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn script(&self, body: &str) -> PathBuf {
        let path = self.dir.path().join("program");
        // A second script takes the first one's place.
        let _ = std::fs::remove_file(&path);
        write_executable(&path, &format!("#!/bin/sh\n{body}\n"));
        path
    }

    async fn run(&self, path: &Path, args: &[&str]) -> Result<Vec<u8>, TranscribeError> {
        run(Program {
            path,
            args: args.iter().map(OsString::from).collect(),
            env: environment(self.dir.path()),
            directory: self.dir.path(),
            max_output: MAX_OUTPUT,
        })
        .await
    }

    async fn pid(&self, name: &str) -> Pid {
        let path = self.dir.path().join(name);
        for _ in 0..500 {
            if let Some(pid) = std::fs::read_to_string(&path)
                .ok()
                .filter(|text| text.ends_with('\n'))
                .and_then(|text| Pid::from_raw(text.trim().parse().ok()?))
            {
                return pid;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("{name} was never written");
    }
}

async fn assert_gone(pid: Pid) {
    for _ in 0..500 {
        if rustix::process::test_kill_process(pid).is_err() {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("process {pid:?} is still running");
}

#[tokio::test]
async fn answers_what_the_program_printed_for_arguments_no_shell_read() {
    let fixture = Fixture::new();
    let program = fixture.script("printf '%s|' \"$@\"; echo noise >&2");
    let output = fixture.run(&program, &["$HOME; id", "two words"]).await;
    assert_eq!(output.unwrap(), b"$HOME; id|two words|");
}

#[tokio::test]
async fn gives_the_program_none_of_the_bridges_other_variables() {
    let fixture = Fixture::new();
    // Cargo always sets this for a test run.
    assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());
    let program = fixture.script("echo \"[$CARGO_MANIFEST_DIR][$TMPDIR]\"");
    let output = fixture.run(&program, &[]).await.unwrap();
    let expected = format!("[][{}]\n", fixture.dir.path().display());
    assert_eq!(String::from_utf8(output).unwrap(), expected);
}

#[tokio::test]
async fn says_why_a_program_gave_no_text() {
    let fixture = Fixture::new();
    let missing = fixture.dir.path().join("missing");
    assert_eq!(
        fixture.run(&missing, &[]).await,
        Err(TranscribeError::CommandNotFound)
    );
    assert_eq!(
        fixture.run(fixture.dir.path(), &[]).await,
        Err(TranscribeError::CommandNotFound)
    );
    let failing = fixture.script("echo half; exit 3");
    assert_eq!(
        fixture.run(&failing, &[]).await,
        Err(TranscribeError::CommandFailed(Exit::Code(3)))
    );
    let killed = fixture.script("kill -9 $$");
    assert_eq!(
        fixture.run(&killed, &[]).await,
        Err(TranscribeError::CommandFailed(Exit::Signal(9)))
    );
}

#[tokio::test]
async fn stops_a_program_that_prints_without_end() {
    let fixture = Fixture::new();
    let program = fixture.script("echo $$ > leader; while :; do echo words; done");
    assert_eq!(
        fixture.run(&program, &[]).await,
        Err(TranscribeError::AnswerTooLarge)
    );
    assert_gone(fixture.pid("leader").await).await;
}

/// A helper left behind holds stdout open, so without the group kill this
/// would wait for it.
#[tokio::test]
async fn ends_with_the_program_and_kills_what_it_left_running() {
    let fixture = Fixture::new();
    let program = fixture.script("sleep 600 & echo $! > helper; echo done");
    let output = timeout(Duration::from_secs(20), fixture.run(&program, &[])).await;
    assert_eq!(output.unwrap().unwrap(), b"done\n");
    assert_gone(fixture.pid("helper").await).await;
}

#[tokio::test]
async fn dropping_the_run_kills_the_whole_group() {
    let fixture = Fixture::new();
    let program =
        fixture.script("sleep 600 & echo $! > helper; echo $$ > leader; wait; echo never");
    let (leader, helper) = tokio::select! {
        _ = fixture.run(&program, &[]) => panic!("the program ended by itself"),
        pids = async { (fixture.pid("leader").await, fixture.pid("helper").await) } => pids,
    };
    assert_gone(helper).await;
    assert_gone(leader).await;
}
