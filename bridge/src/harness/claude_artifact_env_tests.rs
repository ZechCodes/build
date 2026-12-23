//! Claude Code offers its artifact tools to a headless session only when the
//! launch turns them on. Every Claude agent Build starts does; every other
//! provider and the user's own terminal are left exactly as they were.

use std::path::Path;
use std::time::{Duration, Instant};

use crate::harness::{harness_for, AgentSession, HarnessContext, SpawnOptions};
use crate::models::{AgentProvider, ModelChoice};
use crate::pty::HarnessSpec;

const ARTIFACT_ENV: &str = "CLAUDE_CODE_ARTIFACT";
const CLAUDE_PROVIDERS: [AgentProvider; 2] = [AgentProvider::Claude, AgentProvider::ClaudeAdk];

fn choice(provider: AgentProvider) -> ModelChoice {
    ModelChoice {
        provider,
        ..ModelChoice::default()
    }
}

/// The launch `provider` really builds for `owner_id`, with `resume` applied.
fn launch(
    provider: AgentProvider,
    owner_id: &str,
    resume: impl FnOnce(&mut SpawnOptions),
) -> HarnessSpec {
    let worktree = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let mut options = SpawnOptions {
        owner_id: owner_id.to_string(),
        mcp_session_token: "token".to_string(),
        cwd: worktree.path().to_path_buf(),
        ..SpawnOptions::default()
    };
    resume(&mut options);
    let context = HarnessContext {
        channel: crate::config::Channel::Prod,
        bridge_exe: "/usr/local/bin/build-bridge".into(),
        mcp_socket: state.path().join("build-mcp.sock"),
        state_root: state.path().to_path_buf(),
    };
    harness_for(provider)
        .spec(&choice(provider), &options, &context)
        .unwrap_or_else(|error| panic!("{provider:?}: {error}"))
}

fn artifact_values(spec: &HarnessSpec) -> Vec<&str> {
    spec.env
        .iter()
        .filter(|(key, _)| key == ARTIFACT_ENV)
        .map(|(_, value)| value.as_str())
        .collect()
}

#[test]
fn every_claude_launch_turns_artifacts_on_new_or_resumed_in_every_scope() {
    for provider in CLAUDE_PROVIDERS {
        for owner in ["agent-01WORKSPACE", "project-01PROJECT", "run-01RUN"] {
            let launches = [
                launch(provider, owner, |_| {}),
                launch(provider, owner, |options| options.continue_session = true),
                launch(provider, owner, |options| {
                    options.resume_session_id = Some("0b5f".to_string());
                }),
            ];
            for spec in &launches {
                assert_eq!(
                    artifact_values(spec),
                    ["1"],
                    "{provider:?} {owner} {:?}",
                    spec.args
                );
            }
        }
    }
}

/// The negative control: the switch is Claude's alone.
#[test]
fn no_other_provider_or_terminal_mentions_artifacts() {
    let mut others = 0;
    for provider in AgentProvider::ALL {
        if CLAUDE_PROVIDERS.contains(&provider) {
            continue;
        }
        others += 1;
        assert_untouched(&launch(provider, "agent-01OTHER", |_| {}));
    }
    assert!(others > 0, "the control compared nothing");
    assert_untouched(&crate::app::shell_harness_spec_for_test("/bin/sh"));
}

fn assert_untouched(spec: &HarnessSpec) {
    assert!(artifact_values(spec).is_empty(), "{}", spec.binary);
    assert!(
        !spec.unset.iter().any(|key| key == ARTIFACT_ENV),
        "{}",
        spec.binary
    );
    assert!(
        !spec.args.iter().any(|arg| arg.contains(ARTIFACT_ENV)),
        "{}",
        spec.binary
    );
}

/// `provider`'s own launch, run by a stand-in CLI that reports the switch.
fn reporting_launch(provider: AgentProvider, dir: &Path, out: &Path) -> HarnessSpec {
    let cli = dir.join("claude");
    crate::isolation::test_fixture::write_executable(
        &cli,
        &format!(
            "#!/bin/sh\nprintf '%s' \"${{{ARTIFACT_ENV}-unset}}\" > '{0}.tmp' && mv '{0}.tmp' '{0}'\nexec cat >/dev/null\n",
            out.display()
        ),
    );
    let mut spec = launch(provider, "agent-01CHILD", |_| {});
    spec.binary = cli.to_string_lossy().into_owned();
    spec
}

fn reported(out: &Path) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(text) = std::fs::read_to_string(out) {
            return text;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("the child never reported its environment");
}

#[tokio::test]
async fn an_interactive_claude_child_receives_the_switch() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("interactive");
    let mut spec = reporting_launch(AgentProvider::Claude, dir.path(), &out);
    // The launch's own sidecar sat in a state root that is already gone.
    spec.compaction_sidecar = None;
    let size = portable_pty::PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    };
    let session = crate::pty::PtySession::spawn(&spec, None, size).unwrap();
    assert_eq!(reported(&out), "1");
    session.end();
}

#[test]
fn a_headless_claude_child_receives_the_switch() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("headless");
    let spec = reporting_launch(AgentProvider::ClaudeAdk, dir.path(), &out);
    let (session, _activity) =
        super::adk::AdkSession::spawn(&spec, None, &choice(AgentProvider::ClaudeAdk)).unwrap();
    assert_eq!(reported(&out), "1");
    session.end();
}
