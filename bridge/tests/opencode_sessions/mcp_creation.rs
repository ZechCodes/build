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

pub(super) fn fixture(root: PathBuf, binary: PathBuf) {
    let provider = Provider::start();
    let repo = init_repo(&root);
    configure(&root, &provider.address, true);
    let config_path = root.join(".config/opencode/opencode.json");
    let mut config: Value = serde_json::from_slice(&std::fs::read(&config_path).unwrap()).unwrap();
    config["providers"]["fixture"]["models"]["fast"]["variants"] =
        json!([{"id":VARIANT,"settings":{"reasoningEffort":"high"}}]);
    std::fs::write(config_path, config.to_string()).unwrap();
    let bridge = Bridge::boot_native(&root, binary);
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
    let offer = wait_for_offer(&bridge, "fixture/fast");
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
        r#"const workspace = await tools.build.add_workspace_agent({workspace_args});
const project = await tools.build.add_project_agent({project_args});
return await tools.build.post_thread_message({{status:"Working",body:"{CREATED} " + JSON.stringify({{workspace, project}})}});"#
    ));
    bridge.ok("thread.post", json!({
        "entity_id":owner,"agent_id":caller,"operation_id":"op-mcp-create-workers","body":CREATE_PROMPT
    }));
    wait_for(&bridge, owner, caller, |page| {
        page.to_string().contains(CREATED)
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
    bridge.shutdown();
}
