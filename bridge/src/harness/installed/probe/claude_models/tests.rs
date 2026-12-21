use super::*;

use serde_json::json;

#[test]
fn old_clients_offer_concrete_values_without_inventing_aliases_or_efforts() {
    let reply = catalog(&json!({
        "claude_code_version": "2.1.101",
        "account": { "apiProvider": "firstParty", "subscriptionType": "test" },
        "models": [
            { "value": "opus", "displayName": "Opus" },
            { "value": "claude-opus-4-6" },
            { "value": "claude-sonnet-4-6[1m]" },
            { "value": "claude-opus-latest" }
        ],
    }));
    let models = reply.listed.unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "claude-opus-4-6");
    assert!(models[0].efforts.is_empty());
}

#[test]
fn initialization_writes_one_control_frame_and_closes_the_prompt_stream() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = dir.path().join("claude");
    let response = json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": "build-models",
            "response": {
                "claude_code_version": "2.1.354",
                "account": { "apiProvider": "firstParty", "subscriptionType": "test" },
                "models": [
                    { "value": "default", "resolvedModel": "claude-opus-99-1" },
                    { "value": "opus", "resolvedModel": "claude-opus-99-1",
                        "supportedEffortLevels": ["high", "max"] },
                ],
            },
        },
    });
    crate::isolation::test_fixture::write_executable(&fixture, &format!(
        "#!/bin/sh\nread -r line || exit 1\n[ \"$line\" = '{}' ] || exit 2\nread -r another && exit 3\nprintf '%s\\n' '{}'\n",
        REQUEST.trim_end(),
        response,
    ));
    let mut child = ProbeChild::start(fixture.to_str().unwrap(), &[], true).unwrap();
    let reading = initialize(&mut child).unwrap();
    let models = reading.listed.unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].label, "Latest Opus (Claude Opus 99.1)");
    assert_eq!(models[1].id, "claude-opus-99-1");
    assert_eq!(models[1].efforts, ["high", "max"]);
}

#[test]
fn a_concrete_advertisement_controls_pin_capabilities_and_cannot_report_a_fallback() {
    let reply = catalog(&json!({
        "claude_code_version": "2.1.354",
        "account": { "apiProvider": "firstParty", "subscriptionType": "test" },
        "models": [
            { "value": "opus", "resolvedModel": "claude-opus-99-1", "supportedEffortLevels": ["high"] },
            { "value": "claude-opus-99-1", "supportsEffort": false },
            { "value": "claude-opus-99-2", "resolvedModel": "claude-opus-99-1" },
        ],
    }));
    let models = reply.listed.unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "opus");
    assert_eq!(models[0].efforts, ["high"]);
    assert_eq!(models[1].id, "claude-opus-99-1");
    assert!(models[1].efforts.is_empty());
}

#[test]
fn missing_or_denied_sandbox_never_launches_claude() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = dir.path().join("claude");
    let started = dir.path().join("started");
    crate::isolation::test_fixture::write_executable(
        &fixture,
        &format!("#!/bin/sh\ntouch '{}'\n", started.display()),
    );
    let binary = fixture.to_str().unwrap();
    let cold = read(binary, None, false);
    assert_eq!(cold, CliReading::default());

    let denied = dir.path().join("bwrap");
    crate::isolation::test_fixture::write_executable(&denied, "#!/bin/sh\nexit 1\n");
    assert_eq!(read(binary, denied.to_str(), true), CliReading::default());
    assert!(!started.exists());
    for provider in [
        crate::models::AgentProvider::Claude,
        crate::models::AgentProvider::ClaudeAdk,
    ] {
        let offer = crate::harness::harness_for(provider).offer(Some(&cold));
        assert!(offer.cli_version.is_none());
        assert!(!offer.models.iter().any(|model| model.id == "opus"));
        assert!(offer.refusal("claude-opus-5-6", "Claude").is_none());
    }
}

#[test]
fn another_backend_cannot_contribute_first_party_aliases() {
    let reply = catalog(&json!({
        "claude_code_version": "2.1.354",
        "account": { "apiProvider": "bedrock" },
        "models": [{ "value": "opus", "resolvedModel": "claude-opus-5-6" }],
    }));
    assert!(reply.version.is_some());
    assert_eq!(reply.listed, Some(vec![]));
}

#[test]
fn unauthenticated_initialization_does_not_publish_the_builtin_menu() {
    let reply = catalog(&json!({
        "claude_code_version": "2.1.354",
        "account": { "apiProvider": "firstParty", "tokenSource": "none" },
        "models": [{ "value": "opus", "resolvedModel": "claude-opus-5-6" }],
    }));
    assert!(reply.version.is_some());
    assert_eq!(reply.listed, Some(vec![]));
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires working Bubblewrap namespaces on the host"]
fn claude_sandbox_reads_a_fake_profile_and_can_only_write_disposable_state() {
    let dir = tempfile::tempdir_in("/var/tmp").unwrap();
    let profile = dir.path().join("profile");
    std::fs::write(&profile, "fake-account").unwrap();
    let fixture = dir.path().join("claude");
    let script = format!(
        "#!/bin/sh\nset -eu\n[ \"$(cat '{}')\" = fake-account ]\nif (echo changed > '{}') 2>/dev/null; then exit 4; fi\nprintf scratch > \"$TMPDIR/build-claude-probe-fixture\"\n[ \"$(cat \"$TMPDIR/build-claude-probe-fixture\")\" = scratch ]\nprintf '2.1.354 (Claude Code)\\n'\n",
        profile.display(),
        profile.display()
    );
    crate::isolation::test_fixture::write_executable(&fixture, &script);
    let result = read(fixture.to_str().unwrap(), Some("/usr/bin/bwrap"), false);
    assert_eq!(
        result.version,
        Some(semver::Version::parse("2.1.354").unwrap())
    );
    assert_eq!(std::fs::read_to_string(&profile).unwrap(), "fake-account");
    assert!(!std::path::Path::new("/tmp/build-claude-probe-fixture").exists());
}
