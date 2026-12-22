//! Read the Agent SDK initialization catalog without sending a user turn.

use std::io::{self, Write};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;

use super::{child, read_version_answer, version_in, CliProbe, ProbeChild, PROBE_DEADLINE};
use crate::harness::installed::{executable, CliReading, ListedModel};

const REQUEST: &str = concat!(
    r#"{"type":"control_request","request_id":"build-models","request":{"subtype":"initialize"}}"#,
    "\n",
);
const INITIALIZE: &[&str] = &[
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--tools",
    "",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--mcp-config",
    r#"{"mcpServers":{}}"#,
    "--setting-sources",
    "",
    "--settings",
    r#"{"disableAllHooks":true}"#,
];

pub struct ClaudeModels;
pub static CLAUDE_MODELS: ClaudeModels = ClaudeModels;

impl CliProbe for ClaudeModels {
    fn read(&self, binary: &str) -> CliReading {
        read_isolated(
            binary,
            crate::harness::installed::claude_account::current().is_some(),
        )
    }

    fn read_for_refusal(&self, binary: &str) -> CliReading {
        // The spawn gate only needs the curated minimum. An already-running
        // background initialization remains the sole model-list probe.
        read_isolated(binary, false)
    }

    fn needs_retry(&self, reading: &CliReading) -> bool {
        reading.listed.as_ref().is_none_or(Vec::is_empty)
    }
}

fn read_isolated(binary: &str, discover: bool) -> CliReading {
    if !cfg!(target_os = "linux") {
        return CliReading::default();
    }
    let Some(cli) = executable::identify(binary) else {
        return CliReading::default();
    };
    let Some(binary) = cli.path().to_str() else {
        return CliReading::default();
    };
    let sandbox = executable::identify("/usr/bin/bwrap");
    read(
        binary,
        sandbox.as_ref().and_then(|sandbox| sandbox.path().to_str()),
        discover,
    )
}

fn read(binary: &str, sandbox: Option<&str>, discover: bool) -> CliReading {
    let Some(sandbox) = sandbox else {
        return CliReading::default();
    };
    let deadline = Instant::now() + PROBE_DEADLINE;
    let mut reading = CliReading::default();
    if discover {
        reading = start(sandbox, binary, INITIALIZE, true, PROBE_DEADLINE)
            .and_then(|mut child| initialize(&mut child))
            .unwrap_or_default();
    }
    if reading.version.is_none() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if !remaining.is_zero() {
            reading.version = start(sandbox, binary, &["--version"], false, remaining)
                .and_then(|mut child| read_version_answer(&mut child))
                .ok()
                .and_then(|said| version_in(&said));
        }
    }
    reading
}

fn start(
    sandbox: &str,
    binary: &str,
    args: &[&str],
    talks: bool,
    deadline: Duration,
) -> io::Result<ProbeChild> {
    // Keep the existing launcher, account and credential paths. The read-only
    // mount also protects writes by the launcher itself. Startup state has a
    // private /tmp and cannot get back to the real profile.
    let mut command = child::command(sandbox, &[], talks);
    command
        .args([
            "--die-with-parent",
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            "--size",
            "16777216",
            "--tmpfs",
            "/tmp",
            "--chdir",
            "/tmp",
            "--",
        ])
        .arg(binary)
        .args(args)
        .env("TMPDIR", "/tmp")
        .env("DISABLE_AUTOUPDATER", "1")
        .env("DISABLE_TELEMETRY", "1")
        .env("DISABLE_ERROR_REPORTING", "1");
    ProbeChild::spawn(command, deadline)
}

fn initialize(child: &mut ProbeChild) -> io::Result<CliReading> {
    child.stdin()?.write_all(REQUEST.as_bytes())?;
    child.close_stdin();
    while let Some(line) = child.next_line()? {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let response = &message["response"];
        if message["type"] == "control_response" && response["request_id"] == "build-models" {
            return (response["subtype"] == "success")
                .then(|| catalog(&response["response"]))
                .ok_or_else(|| io::Error::other("Claude refused model initialization"));
        }
    }
    Err(io::Error::other("no Claude model initialization reply"))
}

fn catalog(reply: &Value) -> CliReading {
    let version = reply["claude_code_version"].as_str().and_then(version_in);
    let account = &reply["account"];
    let listed = match (
        account["apiProvider"].as_str(),
        authenticated_first_party(account),
    ) {
        (_, true) => reply["models"]
            .as_array()
            .and_then(|models| listed_models(models)),
        // A successful reply can explicitly identify a signed-out context
        // or a different backend. That revokes previous first-party results.
        (Some(_), false) => Some(Vec::new()),
        (None, false) => None,
    };
    CliReading { version, listed }
}

fn authenticated_first_party(account: &Value) -> bool {
    account["apiProvider"] == "firstParty"
        && ["subscriptionType", "tokenSource", "apiKeySource"]
            .iter()
            .any(|key| {
                account[key].as_str().is_some_and(|source| {
                    !source.is_empty() && !source.eq_ignore_ascii_case("none")
                })
            })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelInfo<'a> {
    value: &'a str,
    resolved_model: Option<&'a str>,
    supports_effort: Option<bool>,
    supported_effort_levels: Option<Vec<String>>,
}

impl ModelInfo<'_> {
    fn efforts(&self) -> &[String] {
        if self.supports_effort == Some(false) {
            &[]
        } else {
            self.supported_effort_levels.as_deref().unwrap_or_default()
        }
    }
}

fn listed_models(models: &[Value]) -> Option<Vec<ListedModel>> {
    let advertised: Vec<_> = models
        .iter()
        .take(200)
        .filter_map(|model| ModelInfo::deserialize(model).ok())
        .collect();
    let mut listed = Vec::new();
    for info in &advertised {
        let Some(id) = concrete_model(info.value, info.resolved_model) else {
            continue;
        };
        let label = concrete_label(id);
        if info.value == "opus" && id.starts_with("claude-opus-") {
            add_model(
                &mut listed,
                "opus",
                Some(id),
                format!("Latest Opus ({label})"),
                info.efforts(),
            );
        }
        // When the CLI also advertises the concrete ID, the capabilities of
        // that entry govern the pin. The alias keeps its own capabilities.
        let pinned = advertised
            .iter()
            .find(|entry| entry.value == id)
            .unwrap_or(info);
        if concrete_model(pinned.value, pinned.resolved_model) == Some(id) {
            add_model(&mut listed, id, None, label, pinned.efforts());
        }
    }
    (!listed.is_empty()).then_some(listed)
}

fn add_model(
    listed: &mut Vec<ListedModel>,
    id: &str,
    resolved_id: Option<&str>,
    label: String,
    efforts: &[String],
) {
    if listed.iter().any(|model| model.id == id) {
        return;
    }
    listed.push(ListedModel {
        id: id.into(),
        resolved_id: resolved_id.map(str::to_owned),
        label,
        hidden: false,
        efforts: efforts.to_vec(),
        audio_input: false,
    });
}

fn concrete_model<'a>(value: &'a str, resolved: Option<&'a str>) -> Option<&'a str> {
    if is_concrete(value) {
        return resolved.is_none_or(|id| id == value).then_some(value);
    }
    // Other aliases (including [1m] and provider-specific variants) can
    // have different launch semantics from the plain resolved model.
    if !matches!(value, "opus" | "sonnet" | "haiku" | "fable") {
        return None;
    }
    resolved.filter(|id| {
        is_concrete(id)
            && id
                .strip_prefix("claude-")
                .and_then(|id| id.strip_prefix(value))
                .is_some_and(|version| version.starts_with('-'))
    })
}

fn is_concrete(id: &str) -> bool {
    let Some((family, version)) = id.strip_prefix("claude-").and_then(|id| id.split_once('-'))
    else {
        return false;
    };
    id.len() <= 80
        && family.bytes().all(|byte| byte.is_ascii_lowercase())
        && !family.is_empty()
        && version
            .split('-')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn concrete_label(id: &str) -> String {
    let (family, version) = id["claude-".len()..].split_once('-').unwrap();
    let (initial, tail) = family.split_at(1);
    format!(
        "Claude {}{tail} {}",
        initial.to_ascii_uppercase(),
        version.replace('-', ".")
    )
}

#[cfg(test)]
mod tests;
