use super::*;
use std::path::PathBuf;

pub(super) const CREATE_PROMPT: &str = "Create the two fixture workers through Build.";
const CREATED: &str = "Creation calls returned.";
const VARIANT: &str = "meditative";

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn project_coordinator_creates_open_code_workers_and_the_workers_reply_in_scope() {
    run_in_clean_home("mcp-creation");
}

pub(super) fn fixture(root: PathBuf, binary: PathBuf, channel: Channel) {
    let provider = Provider::start();
    let repo = init_repo(&root);
    configure(&root, &provider.address, true);
    let config_path = root.join(".config/opencode/opencode.json");
    let mut config: Value = serde_json::from_slice(&std::fs::read(&config_path).unwrap()).unwrap();
    config["providers"]["fixture"]["models"]["fast"]["variants"] =
        json!([{"id":VARIANT,"settings":{"reasoningEffort":"high"}}]);
    std::fs::write(config_path, config.to_string()).unwrap();
    let bridge = Bridge::boot_native_for_channel(&root, binary.clone(), channel);
    let offer = wait_for_offer(&bridge, "fixture/fast");
    assert!(advertises_picker(&bridge));
    let project = bridge.ok(
        "project.create",
        json!({
            "name":"MCP creation fixture","sources":[{"path":repo}]
        }),
    );
    let project = &project["project_id"];
    let workspace = bridge.ok(
        "workspace.create",
        json!({
            "project_id":project, "name":"MCP workspace", "isolation":"worktree"
        }),
    );
    let workspace = &workspace["workspace_id"];
    let owner = bridge.ok(
        "project.ensure_conversation",
        json!({
            "project_id":project,"provider":"opencode","model":"fixture/fast"
        }),
    );
    let owner = owner["run_id"].as_str().unwrap();
    let roster = bridge.roster(owner, true);
    let caller = roster["agents"][0]["id"].as_str().unwrap();
    assert_eq!(
        offered_model(&offer, "fixture/fast").unwrap()["efforts"],
        json!([VARIANT])
    );

    let workspace_args = json!({
        "workspace_id":workspace, "name":"Workspace fixture", "harness":"opencode"
    });
    let project_args = json!({
        "name":"Project fixture", "harness":"opencode", "model":"fixture/fast", "effort":VARIANT
    });
    *provider.creation_script.lock().unwrap() = Some(format!(
        r#"const listed = JSON.stringify(await tools.build.list_harnesses({{}})).includes("fixture/fast");
const workspace = await tools.build.add_workspace_agent({workspace_args});
const project = await tools.build.add_project_agent({project_args});
return await tools.build.post_thread_message({{status:"Working",body:"{CREATED} Listed " + listed + " " + JSON.stringify({{workspace, project}})}});"#
    ));
    bridge.ok("thread.post", json!({
        "entity_id":owner,"agent_id":caller,"operation_id":"op-mcp-create-workers","body":CREATE_PROMPT
    }));
    wait_for(&bridge, owner, caller, |page| {
        page.to_string().contains(&format!("{CREATED} Listed true"))
    });

    let workspace_owner = bridge.ok(
        "workspace.ensure_conversation",
        json!({
            "workspace_id":workspace
        }),
    );
    let workspace_owner = workspace_owner["run_id"].as_str().unwrap();
    for (entity, name, model, effort, operation) in [
        (
            workspace_owner,
            "Workspace fixture",
            "",
            "",
            "op-mcp-workspace-worker",
        ),
        (
            owner,
            "Project fixture",
            "fixture/fast",
            VARIANT,
            "op-mcp-project-worker",
        ),
    ] {
        let roster = bridge.roster(entity, true);
        let worker = roster["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent["name"] == name)
            .unwrap_or_else(|| panic!("{name} was not created: {roster}"));
        assert_eq!(worker["created_by"], caller);
        assert_eq!(worker["provider"], "opencode");
        assert_eq!(worker["model"], model);
        assert_eq!(worker["effort"], effort);
        let agent = worker["id"].as_str().unwrap();
        begin_chat(&bridge, entity, agent, operation);
        let caller_page = bridge.ok("thread.page", json!({"entity_id":owner,"agent_id":caller}));
        assert_eq!(count_replies(&caller_page), 0, "{caller_page}");
    }
    assert_eq!(
        provider.models.lock().unwrap().as_slice(),
        [
            ("fast".to_owned(), None),
            ("z-default".to_owned(), None),
            ("fast".to_owned(), Some("high".to_owned())),
        ]
    );
    if channel == Channel::Prod {
        let worker = bridge.roster(owner, true)["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["name"] == "Project fixture")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        stop_and_resume(bridge, &provider, &root, binary, owner, &worker);
    } else {
        bridge.shutdown();
    }
}

fn stop_and_resume(
    bridge: Bridge,
    provider: &Provider,
    root: &std::path::Path,
    binary: PathBuf,
    owner: &str,
    agent: &str,
) {
    wait_for_idle(&bridge, owner, agent, VARIANT);
    eprintln!("Production OpenCode discovered on /usr/bin:/bin, listed the harness, created workers and received {REPLY}");
    bridge.ok(
        "agent.choose",
        json!({
            "entity_id":owner,"agent_id":agent,"model":"fixture/z-default"
        }),
    );
    begin_chat(&bridge, owner, agent, "op-prod-switch");
    wait_for(&bridge, owner, agent, |page| count_replies(page) == 2);
    let state = wait_for_idle(&bridge, owner, agent, "");
    assert_eq!(state["active_model"], "fixture/z-default");
    assert_provider_choice(provider, 3, "z-default", None);

    let held = provider.observe_next_turn(true);
    bridge.ok("thread.post", json!({
        "entity_id":owner,"agent_id":agent,"operation_id":"op-prod-stop","body":"Hold this fixture turn."
    }));
    assert_eq!(held.recv_timeout(PATIENCE).unwrap()["model"], "z-default");
    let stopped = bridge.ok(
        "agent.interrupt",
        json!({
            "entity_id":owner,"agent_id":agent,"conversation_id":state["conversation_id"],
            "thread_id":state["thread_id"]
        }),
    );
    assert_eq!(stopped["interrupted"], true);
    wait_for_idle(&bridge, owner, agent, "");
    bridge.shutdown();
    eprintln!("Production OpenCode switched from fixture/fast to fixture/z-default and stopped a held turn");

    let bridge = Bridge::boot_native_for_channel(root, binary, Channel::Prod);
    wait_for_offer(&bridge, "fixture/z-default");
    let resumed = provider.observe_next_turn(false);
    begin_chat(&bridge, owner, agent, "op-prod-resume");
    wait_for(&bridge, owner, agent, |page| count_replies(page) == 3);
    let after = wait_for_idle(&bridge, owner, agent, "");
    assert_eq!(after["thread_id"], state["thread_id"]);
    let request = resumed.recv_timeout(PATIENCE).unwrap();
    assert_eq!(request["model"], "z-default");
    let prior_tools = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["role"] == "assistant" && row["tool_calls"].is_array())
        .count();
    assert_eq!(prior_tools, 2, "native history lost on restart");
    eprintln!("Production OpenCode resumed with both prior tool calls and fixture/z-default after restart");
    bridge.shutdown();
}
