//! Shared fixture for the webhook handler tests: a private store, a project
//! directory whose scripts get pinned, and a request builder.

use super::*;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

mod containment;
mod credentials;
mod pinning;
mod requests;
mod running;

struct Fixture {
    dir: tempfile::TempDir,
    store: ScriptStore,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("project")).unwrap();
        let store = ScriptStore::open(&dir.path().join("handlers")).unwrap();
        Self { dir, store }
    }

    fn root(&self) -> &Path {
        self.dir.path()
    }

    /// A shell script in the project, as an agent would leave it there.
    fn write_script(&self, name: &str, body: &str) -> PathBuf {
        let path = self.root().join("project").join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        path
    }

    fn pin(&self, name: &str, body: &str) -> ScriptRevision {
        self.store.pin(&self.write_script(name, body)).unwrap()
    }

    fn run(
        &self,
        revision: &ScriptRevision,
        request: &WebhookRequest,
    ) -> Result<AgentInput, HandlerFailure> {
        self.store.run(revision, request, &HandlerLimits::default())
    }

    fn run_with(
        &self,
        revision: &ScriptRevision,
        request: &WebhookRequest,
        limits: HandlerLimits,
    ) -> Result<AgentInput, HandlerFailure> {
        self.store.run(revision, request, &limits)
    }

    /// Pin `body` and run it on an empty request, answering its text.
    fn output_of(&self, body: &str) -> Result<String, HandlerFailure> {
        let revision = self.pin("handler.sh", body);
        self.run(&revision, &request(b""))
            .map(|input| input.text().to_owned())
    }

    fn runs_dir_is_empty(&self) -> bool {
        let runs = self.root().join("handlers").join("runs");
        !runs.exists() || fs::read_dir(runs).unwrap().next().is_none()
    }
}

fn received_at() -> jiff::Timestamp {
    "2026-12-13T03:00:00Z".parse().unwrap()
}

fn request(body: &[u8]) -> WebhookRequest {
    WebhookRequest::new(
        DeliveryId::new("dlv_1").unwrap(),
        body.to_vec(),
        received_at(),
        Vec::new(),
    )
    .unwrap()
}

fn limits(deadline: Duration, max_output_bytes: usize) -> HandlerLimits {
    HandlerLimits::new(deadline, max_output_bytes).unwrap()
}

/// Whether `pid` has ended: gone from /proc, or a zombie nobody of ours holds.
fn ended(pid: u32) -> bool {
    match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Err(_) => true,
        Ok(stat) => stat
            .rsplit_once(')')
            .is_some_and(|(_, rest)| rest.trim_start().starts_with('Z')),
    }
}

/// Wait up to five seconds for `pid` to end.
fn ends_soon(pid: u32) -> bool {
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        if ended(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn recorded_pid(path: &Path) -> u32 {
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(text) = fs::read_to_string(path) {
            if let Ok(pid) = text.trim().parse() {
                return pid;
            }
        }
        assert!(Instant::now() < until, "no pid recorded at {path:?}");
        std::thread::sleep(Duration::from_millis(10));
    }
}
