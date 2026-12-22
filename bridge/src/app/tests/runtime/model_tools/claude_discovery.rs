use super::*;

use crate::harness::installed::READING_TTL;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

const PIN: &str = "claude-opus-5-6";
const PREVIOUS: &str = "claude-opus-5-5";

struct ClaudeRollout {
    enabled: AtomicBool,
    next: &'static str,
}

impl CliProbe for ClaudeRollout {
    fn read(&self, binary: &str) -> CliReading {
        if binary != "claude" {
            return CliReading::default();
        }
        let id = if self.enabled.load(Ordering::Relaxed) {
            self.next
        } else {
            PREVIOUS
        };
        CliReading {
            version: Some(semver::Version::parse("2.1.354").unwrap()),
            listed: Some(vec![
                ListedModel {
                    id: "opus".into(),
                    resolved_id: Some(id.into()),
                    label: format!("Latest Opus ({id})"),
                    hidden: false,
                    efforts: vec!["high".into()],
                    audio_input: false,
                },
                ListedModel {
                    id: id.into(),
                    resolved_id: None,
                    label: id.into(),
                    hidden: false,
                    efforts: vec!["high".into()],
                    audio_input: false,
                },
            ]),
        }
    }
}

#[tokio::test]
async fn discovered_claude_offer_pushes_and_a_pin_survives_alias_rollback_through_launch() {
    for provider in [AgentProvider::Claude, AgentProvider::ClaudeAdk] {
        let fixture = ModelTool::new(choice(provider, PIN, Some("high")));
        let rollout = Box::leak(Box::new(ClaudeRollout {
            enabled: AtomicBool::new(false),
            next: PIN,
        }));
        let clock = Arc::new(Mutex::new(Instant::now()));
        let source = Arc::clone(&clock);
        let readings =
            Readings::answering_inline_at(rollout, Arc::new(move || *source.lock().unwrap()));
        let launches = Arc::new(Mutex::new(Vec::new()));
        setup_launch(&fixture, &readings, &launches);

        let handler = AppState::handler(Arc::clone(&fixture.app));
        let (session, mut rx, key) = SessionSender::observable("discovery");
        assert_eq!(
            handler.call(session.clone(), req("session.hello", json!({})))["ok"],
            true
        );
        assert_eq!(
            catalog_alias(&fixture, provider),
            ("2.1.354".to_owned(), format!("Latest Opus ({PREVIOUS})"))
        );
        assert!(!catalog_has_pin(&fixture, provider));

        let before = *readings.changes().borrow();
        *clock.lock().unwrap() += READING_TTL;
        readings.warm();
        assert_eq!(*readings.changes().borrow(), before);

        rollout.enabled.store(true, Ordering::Relaxed);
        *clock.lock().unwrap() += READING_TTL;
        readings.warm();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let outbound = rx.recv().await.unwrap();
                if SessionSender::decrypt_push(&key, &outbound)["type"] == "models.changed" {
                    break;
                }
            }
        })
        .await
        .expect("a greeted session saw the same-version catalog change");
        assert_eq!(
            catalog_alias(&fixture, provider),
            ("2.1.354".to_owned(), format!("Latest Opus ({PIN})"))
        );
        assert!(catalog_has_pin(&fixture, provider));

        rollout.enabled.store(false, Ordering::Relaxed);
        *clock.lock().unwrap() += READING_TTL;
        readings.warm();
        assert!(!catalog_has_pin(&fixture, provider));
        assert_eq!(
            fixture.choice_digest(&fixture.app.lock().unwrap())["model"],
            PIN
        );
        fixture.queue_next_turn();
        fixture.drain();
        wait_for_deliveries(&fixture.app).await;
        let launches = launches.lock().unwrap();
        assert_eq!(launches.len(), 1);
        assert!(launches[0].windows(2).any(|pair| pair == ["--model", PIN]));
        assert!(launches[0]
            .windows(2)
            .any(|pair| pair == ["--effort", "high"]));
    }
}

#[test]
fn discovered_claude_model_is_selectable_from_the_agent_tool() {
    let provider = AgentProvider::ClaudeAdk;
    let future = "claude-opus-99-7";
    let fixture = ModelTool::new(choice(provider, PREVIOUS, Some("high")));
    fixture.open(
        DictatedSession::reporting(AgentStatus::Waiting).natively_accepting(choice(
            provider,
            future,
            Some("high"),
        )),
    );
    let rollout = Box::leak(Box::new(ClaudeRollout {
        enabled: AtomicBool::new(false),
        next: future,
    }));
    let clock = Arc::new(Mutex::new(Instant::now()));
    let now = Arc::clone(&clock);
    let readings = Readings::answering_inline_at(rollout, Arc::new(move || *now.lock().unwrap()));
    fixture.app.lock().unwrap().cli_readings = Arc::clone(&readings);
    readings.warm();

    let rejected = fixture.set(future, None).unwrap_err();
    assert!(rejected.contains("does not offer model"), "{rejected}");
    rollout.enabled.store(true, Ordering::Relaxed);
    *clock.lock().unwrap() += READING_TTL;
    readings.warm();

    assert!(fixture.set(future, None).is_ok());
    assert_eq!(
        fixture.choice_digest(&fixture.app.lock().unwrap())["model"],
        future
    );
}

#[tokio::test]
#[ignore = "reads this device's authenticated Claude catalog inside the read-only sandbox"]
async fn installed_claude_discovery_offers_and_launches_the_concrete_opus_pin() {
    use crate::harness::installed::CLAUDE_MODELS;

    struct InstalledCatalog(CliReading);
    impl CliProbe for InstalledCatalog {
        fn read(&self, binary: &str) -> CliReading {
            if binary == "claude" {
                self.0.clone()
            } else {
                CliReading::default()
            }
        }
    }

    let observed = CLAUDE_MODELS.read("claude");
    assert!(
        observed.listed.as_ref().is_some_and(|models| {
            models
                .iter()
                .any(|model| model.id == PIN && model.resolved_id.is_none())
        }),
        "authenticated initialization did not advertise the concrete {PIN} pin"
    );
    let probe = Box::leak(Box::new(InstalledCatalog(observed)));
    let readings = Readings::answering_inline(probe);

    for provider in [AgentProvider::Claude, AgentProvider::ClaudeAdk] {
        let mut fixture = ModelTool::new(choice(provider, PREVIOUS, None));
        let launches = Arc::new(Mutex::new(Vec::new()));
        setup_launch(&fixture, &readings, &launches);
        let row = catalog_row(&fixture, provider);
        let models = row["models"].as_array().unwrap();
        assert!(
            models.iter().any(|model| model["id"] == "opus"),
            "the RPC used fallback instead of an authenticated catalog"
        );
        let picked = models.iter().find(|model| model["id"] == PIN).unwrap();
        assert!(picked["efforts"]
            .as_array()
            .unwrap()
            .contains(&json!("high")));
        fixture.worker = add_pinned_chat(&fixture, provider, picked["id"].as_str().unwrap());
        fixture.queue_next_turn();
        fixture.drain();
        wait_for_deliveries(&fixture.app).await;
        let launches = launches.lock().unwrap();
        assert_eq!(launches.len(), 1);
        assert!(launches[0].windows(2).any(|pair| pair == ["--model", PIN]));
        assert!(launches[0]
            .windows(2)
            .any(|pair| pair == ["--effort", "high"]));
        println!(
            "{} {} models.list offered {PIN}; simulated launch --model {PIN} --effort high",
            provider.wire_id(),
            row["cli_version"].as_str().unwrap()
        );
    }
}

fn add_pinned_chat(fixture: &ModelTool, provider: AgentProvider, model: &str) -> String {
    let added = fixture.app.lock().unwrap().handle(req(
        "agent.add",
        json!({ "entity_id": fixture.owner, "provider": provider, "model": model, "effort": "high" }),
    ));
    assert_eq!(added["ok"], true, "{added}");
    added["result"]["agent"]["id"].as_str().unwrap().into()
}

fn catalog_row(fixture: &ModelTool, provider: AgentProvider) -> Value {
    let reply = fixture
        .app
        .lock()
        .unwrap()
        .handle(req("models.list", json!({})));
    reply["result"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == provider.wire_id())
        .unwrap()
        .clone()
}

fn catalog_alias(fixture: &ModelTool, provider: AgentProvider) -> (String, String) {
    let row = catalog_row(fixture, provider);
    let models = row["models"].as_array().unwrap();
    let alias = models.iter().find(|entry| entry["id"] == "opus").unwrap();
    (
        row["cli_version"].as_str().unwrap().into(),
        alias["label"].as_str().unwrap().into(),
    )
}

fn catalog_has_pin(fixture: &ModelTool, provider: AgentProvider) -> bool {
    catalog_row(fixture, provider)["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["id"] == PIN)
}

fn setup_launch(
    fixture: &ModelTool,
    readings: &Arc<Readings>,
    launches: &Arc<Mutex<Vec<Vec<String>>>>,
) {
    let mut app = fixture.app.lock().unwrap();
    app.cli_readings = Arc::clone(readings);
    app.cli_readings.warm();
    let context = crate::harness::HarnessContext {
        state_root: fixture.state_root.path().to_path_buf(),
        mcp_socket: fixture.state_root.path().join("mcp.sock"),
        bridge_exe: test_bridge_exe(),
        channel: crate::config::Channel::Dev,
    };
    let recorded = Arc::clone(launches);
    let repo = app.project_base(&fixture.project_id).unwrap();
    let worktrees = app.worktrees_root.clone();
    app.project_at_mut(0).orch = Orchestrator::new(
        repo,
        worktrees,
        Agent::WarmBuilder(Arc::new(move |_prompt, choice, options| {
            let spec =
                crate::harness::harness_for(choice.provider).spec(choice, options, &context)?;
            recorded.lock().unwrap().push(spec.args);
            Ok(HarnessSpec::new("/nonexistent/claude-discovery-fixture"))
        })),
        Templates::default(),
        test_bridge_exe(),
    );
}
