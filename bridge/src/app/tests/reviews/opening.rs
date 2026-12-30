use super::*;
use crate::api::v1::reviews::{ReviewBaseSelection, ReviewOpenParams, ReviewReviewer};
use crate::app::AppMutex;
use crate::tracker::Actor;

pub(super) fn open_direct(state: &mut AppState, params: ReviewOpenParams, actor: Actor) -> Value {
    let reply = state.review_open(params, actor).unwrap();
    let done = state.claim_returned(reply).run();
    state
        .apply_deferred("tasks.review.open", &Value::Null, done)
        .unwrap()
}

pub(super) fn params(workspace_id: &str) -> ReviewOpenParams {
    ReviewOpenParams {
        workspace_id: workspace_id.into(),
        request_id: "open-1".into(),
        title: "Review this change".into(),
        description: "The proposed change".into(),
        reviewer: None,
        for_task_id: None,
        bases: vec![],
        excluded_git_directory_ids: vec![],
    }
}

#[test]
fn mcp_open_review_refuses_a_workspace_only_base_without_leaving_a_claim() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace_id = workspace(&mut app, &project, "workspace only base");
    let (owner, agent) = project_agent(&mut app, &project);
    let checkout = app.workspaces.get(&workspace_id).unwrap().directories[0].clone();
    let path = checkout.path.to_str().unwrap();
    let source = &checkout.source_path;
    git_in(source, &["worktree", "remove", path]);
    git_in(
        source,
        &["clone", "--no-local", source.to_str().unwrap(), path],
    );
    git_in(&checkout.path, &["switch", "-c", "workspace-only"]);
    let branch = "refs/heads/workspace-only";
    assert!(git2::Repository::open(source)
        .unwrap()
        .find_reference(branch)
        .is_err());
    assert!(git2::Repository::open(&checkout.path)
        .unwrap()
        .find_reference(branch)
        .is_ok());

    let mut asked = params(&workspace_id);
    asked.bases = vec![ReviewBaseSelection {
        directory_id: checkout.id,
        branch: "workspace-only".into(),
    }];
    let server = crate::mcp::DoneServer::for_owner(&agent);
    let open_review = |app: &mut AppState, arguments: ReviewOpenParams| {
        let action = server
            .handle_message(
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
                    "params":{"name":"open_review","arguments":arguments}})
                .to_string(),
            )
            .action
            .expect("open_review parses");
        app.agent_action(&owner, &agent, action)
    };
    let error = crate::api::ApiError::classify(open_review(&mut app, asked).unwrap_err());
    assert_eq!(error.details().unwrap()["reason"], "missing_base");
    let pending = app
        .tracker_store()
        .unwrap()
        .load_unfinished_review_openings()
        .unwrap();
    let mut corrected = params(&workspace_id);
    corrected.request_id = "corrected-opening".into();
    let corrected = open_review(&mut app, corrected);
    assert!(
        pending.is_empty() && corrected.is_ok(),
        "refusal: {error:?}\nunfinished openings: {pending:?}\ncorrected opening: {corrected:?}"
    );
    assert_eq!(corrected.unwrap()["opening_state"], "published");
    assert!(
        error.message().contains("Omit the base override"),
        "{error:?}"
    );
}

#[test]
fn review_open_publishes_while_the_read_pool_is_full() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace_id = workspace(&mut app, &project, "busy readers opening");
    let pool = app.tracker_store().unwrap().read_pool();
    let readers: Vec<_> = std::iter::from_fn(|| pool.try_acquire()).collect();
    assert!(!readers.is_empty());
    assert!(pool.try_acquire().is_none());

    let opened = open_direct(&mut app, params(&workspace_id), Actor::User);
    assert_eq!(opened["opening_state"], "published", "{opened}");
    assert_eq!(opened["task"]["status"], "in_review");
    drop(readers);
}

#[test]
fn review_open_publishes_once_and_preserves_creator_and_push_contract() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "opening");
    let params = params(&workspace_id);
    let first = open_direct(&mut state, params.clone(), Actor::User);
    assert_eq!(first["opening_state"], "published");
    assert_eq!(first["task"]["status"], "in_review");
    assert_eq!(first["task"]["created_by"]["kind"], "user");
    assert_eq!(first["task"]["watched"], true);
    assert_eq!(first["reviewer_dispatch"]["state"], "not_requested");
    assert_eq!(first["review"]["snapshots"][0]["author"]["kind"], "user");
    assert!(first["review"]["pull_request"]["author"].is_null());
    let instruction = &first["push_instructions"][0];
    assert!(instruction["remote"]
        .as_str()
        .unwrap()
        .starts_with("build-review"));
    assert!(instruction["branch"]
        .as_str()
        .unwrap()
        .starts_with("review/"));
    assert_eq!(
        instruction["refspec"],
        format!(
            "HEAD:refs/heads/{}",
            instruction["branch"].as_str().unwrap()
        )
    );
    let repeated = open_direct(&mut state, params, Actor::User);
    assert_eq!(repeated, first);
}

#[test]
fn reviewer_dispatch_uses_one_stable_operation_and_tracks_the_receiver() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "reviewer");
    let (owner, agent) = project_agent(&mut state, &project);
    let mut asked = params(&workspace_id);
    asked.reviewer = Some(ReviewReviewer::ProjectAgent);
    let first = open_direct(&mut state, asked.clone(), Actor::User);
    assert_eq!(first["reviewer_dispatch"]["state"], "delivered", "{first}");
    assert_eq!(first["task"]["status"], "in_review");
    assert_eq!(first["task"]["trackers"], json!([agent]));
    let operation_id = format!("review-open-{}", first["task"]["id"].as_str().unwrap());
    assert!(state
        .store
        .as_ref()
        .unwrap()
        .operation(&operation_id)
        .unwrap()
        .is_some());
    let repeated = open_direct(&mut state, asked, Actor::User);
    assert_eq!(repeated, first);
    let messages = state.handle(req(
        "thread.page",
        json!({"entity_id":owner, "agent_id":agent, "limit":50}),
    ));
    let items = messages["result"]["items"].as_array().unwrap();
    let deliveries: Vec<_> = items
        .iter()
        .filter(|item| item["type"] == "message" && item["data"]["operation_id"] == operation_id)
        .collect();
    assert_eq!(deliveries.len(), 1, "{messages}");
    let body = deliveries[0]["data"]["body"].as_str().unwrap();
    assert!(
        body.contains(first["review"]["snapshots"][0]["id"].as_str().unwrap()),
        "{body}"
    );
    assert!(body.contains("get_review/read_review"), "{body}");
}

#[test]
fn foreign_reviewer_is_refused_before_reserving_a_task_or_mutating_git() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "foreign reviewer");
    let (_other_home, other_source) = init_repo();
    let other = added_project(&mut state, &other_source);
    let (_, agent) = project_agent(&mut state, &other);
    let mut asked = params(&workspace_id);
    asked.reviewer = Some(ReviewReviewer::Agent { agent_id: agent });
    let error = crate::api::ApiError::classify(state.review_open(asked, Actor::User).unwrap_err());
    assert_eq!(error.code(), "not_found");
    assert_eq!(error.message(), "unknown reviewer agent_id");
    assert_eq!(error.details().unwrap()["reason"], "reviewer_scope");
    assert!(!error.message().contains(&other));
    let tasks = state.handle(req("tasks.list", json!({"project_id": project})));
    assert_eq!(tasks["result"]["tasks"], json!([]));
}

#[test]
fn excluded_directory_selection_must_name_an_included_git_directory() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "selection");
    let mut asked = params(&workspace_id);
    asked.excluded_git_directory_ids = vec!["unknown-directory".into()];
    let error = crate::api::ApiError::classify(state.review_open(asked, Actor::User).unwrap_err());
    assert_eq!(error.code(), "invalid_params");
}

#[test]
fn opening_with_agent_creator_preserves_actor_and_device_watch_policy() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "agent creator");
    let (_, agent) = project_agent(&mut state, &project);
    state.watch_agent_filed_tasks = true;
    let actor = Actor::Agent {
        agent_id: agent.clone(),
    };
    let opened = open_direct(&mut state, params(&workspace_id), actor.clone());
    assert_eq!(opened["task"]["created_by"], json!(actor));
    assert_eq!(opened["review"]["snapshots"][0]["author"], json!(actor));
    assert_eq!(opened["task"]["watched"], true);
    assert_eq!(opened["review"]["pull_request"]["author"], agent);
    assert!(opened["task"]["trackers"]
        .as_array()
        .unwrap()
        .contains(&json!(agent)));
}

#[test]
fn shared_opening_rejects_reviewer_delivery_after_creator_reset() {
    reset_creator_before_reviewer_delivery(true);
}

#[test]
fn settled_opening_rejects_reviewer_delivery_after_creator_reset() {
    reset_creator_before_reviewer_delivery(false);
}

fn reset_creator_before_reviewer_delivery(shared_hooks: bool) {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace_id = workspace(&mut app, &project, "reset creator");
    let (owner, creator) = project_agent(&mut app, &project);
    let reviewer = app.handle(req("agent.add", json!({"entity_id": owner})))["result"]["agent"]
        ["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let old_thread = app
        .agent_conversation(&owner, Some(&creator))
        .unwrap()
        .id
        .clone();
    let mut asked = params(&workspace_id);
    asked.reviewer = Some(ReviewReviewer::Agent {
        agent_id: reviewer.clone(),
    });
    let shared = Arc::new(AppMutex::new(app));
    let job = {
        let mut app = shared.lock().unwrap();
        if shared_hooks {
            app.self_handle = Some(Arc::downgrade(&shared));
        }
        let (answer, job) = app.agent_action_deferring(
            &owner,
            &creator,
            crate::mcp::BridgeAction::TrackerOpenReview { params: asked },
        );
        answer.unwrap();
        let reset = app.handle(req(
            "conversation.reset",
            json!({
                "project_id": project, "entity_id": owner, "agent_id": creator,
                "conversation_id": creator, "expected_thread_id": old_thread,
            }),
        ));
        assert_eq!(reset["ok"], true, "{reset}");
        assert_ne!(
            app.agent_conversation(&owner, Some(&creator)).unwrap().id,
            old_thread,
        );
        job.unwrap()
    };
    let done = job.run();
    let mut app = shared.lock().unwrap();
    let opened = app
        .apply_deferred(crate::app::mcp::MCP_CONTROL_METHOD, &Value::Null, done)
        .unwrap();
    assert_eq!(opened["opening_state"], "published");
    assert_eq!(opened["task"]["status"], "in_review");
    // Reset changes the creator's thread generation, not its durable author
    // identity or tracking. The rejected reviewer hand-off adds no reviewer.
    assert_eq!(opened["task"]["trackers"], json!([creator]));
    assert_eq!(opened["review"]["pull_request"]["author"], creator);
    assert_eq!(opened["review"]["snapshots"].as_array().unwrap().len(), 1);
    assert_eq!(opened["reviewer_dispatch"]["state"], "failed", "{opened}");
    assert!(opened["reviewer_dispatch"]["error"]
        .as_str()
        .unwrap()
        .contains("stale thread_id"));
    let task_id = opened["task"]["id"].as_str().unwrap();
    let store = app.store.as_ref().unwrap();
    assert!(store.load_review(task_id).unwrap().is_some());
    assert!(store
        .operation(&format!("review-open-{task_id}"))
        .unwrap()
        .is_none());
    assert!(
        app.agent_conversation(&owner, Some(&reviewer))
            .unwrap()
            .items
            .is_empty(),
        "a stale creator cannot dispatch new reviewer work"
    );
    assert!(
        app.agent_conversation(&owner, Some(&creator))
            .unwrap()
            .items
            .is_empty(),
        "old work cannot repopulate the creator's replacement thread"
    );
}

#[test]
fn reviewer_dispatch_preserves_the_unchanged_creator_generation() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace_id = workspace(&mut app, &project, "creator generation");
    let (owner, creator) = project_agent(&mut app, &project);
    let conversation_id = app
        .resolve_conversation_address(&owner, Some(&creator))
        .unwrap()
        .conversation_id;
    let reviewer = app.handle(req("agent.add", json!({"entity_id": owner})))["result"]["agent"]
        ["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut asked = params(&workspace_id);
    asked.reviewer = Some(ReviewReviewer::Agent { agent_id: reviewer });
    let opened = open_direct(
        &mut app,
        asked,
        Actor::Agent {
            agent_id: creator.clone(),
        },
    );
    assert_eq!(
        opened["reviewer_dispatch"]["state"], "delivered",
        "{opened}"
    );
    let requester = app
        .store
        .as_ref()
        .unwrap()
        .operation(&format!(
            "review-open-{}",
            opened["task"]["id"].as_str().unwrap()
        ))
        .unwrap()
        .unwrap()
        .requested_by
        .unwrap();
    assert_eq!(requester.entity_id, owner);
    assert_eq!(requester.agent_id, creator);
    assert_eq!(requester.conversation_id, conversation_id);
}

#[test]
fn an_opening_claim_blocks_removal_and_checks_a_new_reclaim_reservation_off_lock() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace_id = workspace(&mut app, &project, "opening reservation");
    let shared = Arc::new(AppMutex::new(app));
    shared.lock().unwrap().self_handle = Some(Arc::downgrade(&shared));
    let asked = json!(params(&workspace_id));
    let job = {
        let mut app = shared.lock().unwrap();
        let (answer, job) = app.dispatch_deferring("tasks.review.open", &asked);
        assert!(answer.is_ok());
        let removal = app.handle(req(
            "workspace.delete",
            json!({"workspace_id":workspace_id}),
        ));
        assert_eq!(removal["error_code"], "busy", "{removal}");
        app.reserve_workspace_for_test(&workspace_id);
        job.unwrap()
    };
    let done = job.run();
    let error = shared
        .lock()
        .unwrap()
        .apply_deferred("tasks.review.open", &asked, done)
        .unwrap_err();
    assert_eq!(crate::api::ApiError::classify(error).code(), "busy");
    let mut app = shared.lock().unwrap();
    let tasks = app.handle(req("tasks.list", json!({"project_id":project})));
    assert_eq!(tasks["result"]["tasks"], json!([]));
    assert!(app.workspaces.get(&workspace_id).is_some());
}

#[test]
fn a_lost_response_retry_keeps_an_explicit_user_unwatch() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace_id = workspace(&mut app, &project, "retry policy");
    let asked = params(&workspace_id);
    let opened = open_direct(&mut app, asked.clone(), Actor::User);
    let unwatched = app.handle(req(
        "tasks.unwatch",
        json!({"task_id":opened["task"]["id"]}),
    ));
    assert_eq!(unwatched["ok"], true, "{unwatched}");
    let repeated = open_direct(&mut app, asked, Actor::User);
    assert!(!repeated["task"]["watched"].as_bool().unwrap_or(false));
    assert_eq!(repeated["task"]["id"], opened["task"]["id"]);
}

#[test]
fn explicitly_excluded_git_and_live_sources_remain_members_when_their_sources_disappear() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let extra = init_repo_named(home.path(), "unavailable-git");
    let source = app.handle(req(
        "project.add_source",
        json!({"project_id":project,"path":extra,"name":"unavailable"}),
    ));
    assert_eq!(source["ok"], true, "{source}");
    let live = home.path().join("live-source");
    std::fs::create_dir(&live).unwrap();
    let source = app.handle(req(
        "project.add_source",
        json!({"project_id":project,"path":live,"name":"live"}),
    ));
    assert_eq!(source["ok"], true, "{source}");
    let workspace_id = workspace(&mut app, &project, "fixed membership");
    let excluded_id = app
        .workspaces
        .get(&workspace_id)
        .unwrap()
        .directories
        .iter()
        .find(|directory| directory.source_path == extra)
        .unwrap()
        .id
        .clone();
    std::fs::remove_dir_all(&extra).unwrap();
    std::fs::remove_dir_all(&live).unwrap();
    let mut asked = params(&workspace_id);
    asked.excluded_git_directory_ids.push(excluded_id.clone());
    let opened = open_direct(&mut app, asked, Actor::User);
    let memberships = opened["review"]["pull_request"]["directories"]
        .as_array()
        .unwrap();
    assert_eq!(memberships.len(), 3);
    assert!(memberships
        .iter()
        .any(|member| member["directory_id"] == excluded_id && member["kind"] == "excluded"));
    assert!(memberships.iter().any(|member| member["kind"] == "live"));
    assert_eq!(opened["review"]["bindings"].as_array().unwrap().len(), 1);
}

#[test]
fn user_reviewer_is_assigned_without_agent_dispatch_and_keeps_the_work_task_link() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "user reviewer");
    let work = filed(&mut state, &project, "Implement the feature");
    let mut value = serde_json::to_value(params(&workspace_id)).unwrap();
    value["for_task_id"] = work["id"].clone();
    value["reviewer"] = json!({"kind":"user"});
    let asked = serde_json::from_value(value).unwrap();
    let before = review_call(&mut state, "tasks.get", json!({"task_id":work["id"]}));
    assert!(before["task"].get("linked_reviews").is_none());
    let first = open_direct(&mut state, asked, Actor::User);
    let linked = review_call(&mut state, "tasks.get", json!({"task_id":work["id"]}));
    assert_eq!(
        linked["task"]["linked_reviews"][0]["task_id"],
        first["task"]["id"]
    );
    assert_eq!(
        linked["task"]["linked_reviews"][0]["number"],
        first["task"]["number"]
    );
    assert_eq!(linked["task"]["linked_reviews"][0]["status"], "open");
    assert_eq!(first["task"]["assignee"], json!({"kind":"user"}));
    assert_eq!(first["task"]["links"]["parent_task_id"], work["id"]);
    assert_eq!(first["reviewer_dispatch"]["state"], "delivered");
    let operation = format!("review-open-{}", first["task"]["id"].as_str().unwrap());
    assert!(state
        .store
        .as_ref()
        .unwrap()
        .operation(&operation)
        .unwrap()
        .is_none());
    let ws = review_call(
        &mut state,
        "workspace.get",
        json!({"workspace_id":workspace_id}),
    );
    assert_eq!(ws["active_review"]["parent_task_id"], work["id"]);
    let task = review_call(
        &mut state,
        "tasks.get",
        json!({"task_id":first["task"]["id"]}),
    );
    assert_eq!(task["task"]["review_summary"]["parent_task_id"], work["id"]);
}

#[test]
fn a_named_project_agent_can_review_with_one_journaled_delivery() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "named reviewer");
    let (owner, _) = project_agent(&mut state, &project);
    let added = state.handle(req("agent.add", json!({"entity_id":owner})));
    let agent = added["result"]["agent"]["id"].as_str().unwrap().to_owned();
    let mut asked = params(&workspace_id);
    asked.reviewer = Some(ReviewReviewer::Agent {
        agent_id: agent.clone(),
    });
    let first = open_direct(&mut state, asked.clone(), Actor::User);
    assert_eq!(
        first["task"]["assignee"],
        json!({"kind":"agent","agent_id":agent})
    );
    assert_eq!(first["reviewer_dispatch"]["state"], "delivered");
    assert_eq!(open_direct(&mut state, asked, Actor::User), first);
}

#[test]
fn work_task_refusals_have_structured_details_before_scheduling_git_work() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "work target refusal");
    let mut value = serde_json::to_value(params(&workspace_id)).unwrap();
    value["for_task_id"] = json!("missing-task");
    let error = crate::api::ApiError::classify(
        state
            .review_open(serde_json::from_value(value).unwrap(), Actor::User)
            .unwrap_err(),
    );
    assert_eq!(error.code(), "invalid_params");
    assert_eq!(error.details().unwrap()["for_task_id"], "missing-task");
    assert_eq!(error.details().unwrap()["reason"], "for_task_scope");
    assert!(error.details().unwrap()["recovery"].as_str().is_some());
}

#[test]
fn rpc_opening_records_workspace_agent_and_tracks_author_at_publication() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "workspace author");
    let owner = state.handle(req(
        "workspace.ensure_conversation",
        json!({"workspace_id": workspace_id}),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let agent = state.handle(req("agent.add", json!({"entity_id": owner})))["result"]["agent"]
        ["id"]
        .as_str()
        .unwrap()
        .to_string();
    let opened = open_direct(&mut state, params(&workspace_id), Actor::User);
    assert_eq!(opened["review"]["pull_request"]["author"], agent);
    assert_eq!(opened["task"]["trackers"], json!([agent]));
    let saved = state
        .store
        .as_ref()
        .unwrap()
        .load_tracker_task(opened["task"]["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(saved.trackers, vec![agent]);
}

#[test]
fn author_tracks_from_publication_even_when_user_auto_watch_is_disabled() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "author tracker");
    let (_, agent) = project_agent(&mut state, &project);
    state.watch_agent_filed_tasks = false;
    let opened = open_direct(
        &mut state,
        params(&workspace_id),
        Actor::Agent {
            agent_id: agent.clone(),
        },
    );
    assert!(!opened["task"]["watched"].as_bool().unwrap_or(false));
    assert!(
        !state
            .store
            .as_ref()
            .unwrap()
            .load_tracker_task(opened["task"]["id"].as_str().unwrap())
            .unwrap()
            .unwrap()
            .watched
    );
    assert_eq!(opened["task"]["trackers"], json!([agent]));
    assert_eq!(opened["review"]["pull_request"]["author"], agent);
}

#[test]
fn project_agent_reviewers_decide_after_opening_and_generic_assignment() {
    for opening_reviewer in [true, false] {
        let home = tempfile::tempdir().unwrap();
        let (_repository, mut state, project) = tracked(home.path());
        let workspace_id = workspace(&mut state, &project, "coordinator-reviewer");
        let (owner, agent) = project_agent(&mut state, &project);
        let mut asked = params(&workspace_id);
        asked.reviewer = Some(if opening_reviewer {
            ReviewReviewer::ProjectAgent
        } else {
            ReviewReviewer::User
        });
        let opened = open_direct(&mut state, asked, Actor::User);
        let task_id = opened["task"]["id"].as_str().unwrap();
        let task = if opening_reviewer {
            opened["task"].clone()
        } else {
            review_call(
                &mut state,
                "tasks.assign",
                json!({"task_id":task_id,"assignee":{"kind":"project_agent"}}),
            )["task"]
                .clone()
        };
        assert_eq!(
            task["assignee"],
            json!({"kind":"agent","agent_id":agent}),
            "{task}"
        );
        let watched = task["watched"].clone();
        for (verdict, expected) in [("approve", "approved"), ("reject", "rejected")] {
            let finishing = verdict == "reject";
            let mut frame = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name":"comment_task","arguments":{"task_id":task_id,"body":"Deciding coordinator reason",
                    "opinion":{"snapshot_id":opened["review"]["snapshots"][0]["id"],"verdict":verdict},
                    "track":finishing}
            }});
            if finishing {
                frame["params"]["arguments"]["alert"] = json!({"kind":"ask"});
            }
            let action = crate::mcp::DoneServer::new(&agent)
                .handle_message(&frame.to_string())
                .action
                .unwrap();
            state.agent_action(&owner, &agent, action).unwrap();
            let current = review_call(&mut state, "tasks.review.get", json!({"task_id":task_id}));
            assert_eq!(
                current["review"]["pull_request"]["status"], expected,
                "{current}"
            );
        }
        let task = review_call(&mut state, "tasks.get", json!({"task_id":task_id}));
        assert_eq!(task["task"]["status"], "closed");
        assert_eq!(task["task"]["watched"], watched);
        assert_eq!(task["task"]["trackers"], json!([]));
        assert_eq!(task["task"]["has_pending_asks"], false);
    }
}

#[test]
fn workspace_review_rpc_supersedes_linked_legacy_review_and_preserves_read_history() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "legacy replacement");
    let work = filed(&mut state, &project, "Legacy work review");
    let legacy = legacy_review(
        &mut state,
        json!({"task_id":work["id"],"workspace_id":workspace_id,"expected_version":0}),
    );
    let mut requested = params(&workspace_id);
    requested.for_task_id = Some(work["id"].as_str().unwrap().into());
    let requested = serde_json::to_value(requested).unwrap();
    let opened = review_call(&mut state, "tasks.review.open", requested.clone());
    let retained = review_call(
        &mut state,
        "tasks.review.get",
        json!({"task_id":work["id"]}),
    );
    assert_eq!(retained["review"]["state"], "completed");
    assert_eq!(
        retained["review"]["completion"]["description"],
        format!("Superseded by #{}", opened["task"]["number"])
    );
    assert_eq!(
        retained["review"]["snapshots"],
        legacy["review"]["snapshots"]
    );
    let snapshot = &retained["review"]["snapshots"][0];
    let bytes = review_call(
        &mut state,
        "tasks.review.diff",
        json!({"task_id":work["id"],"snapshot_id":snapshot["id"],"directory_id":snapshot["directories"][0]["id"],"mode":"blob","path":"README.md"}),
    );
    assert_eq!(
        bytes["content_b64"],
        crate::encoding::b64encode(b"# project\n")
    );
    assert_eq!(
        review_call(&mut state, "tasks.review.open", requested)["review"],
        opened["review"]
    );
}

/// m5 (#1219): `for_task_id` places the review through the one placement
/// path: its timeline says it was placed under the work task, as a sub-task
/// filed there would.
#[test]
fn a_review_opened_for_a_task_says_it_was_placed_under_it() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "placed review");
    let work = filed(&mut state, &project, "Implement the feature");
    let mut value = serde_json::to_value(params(&workspace_id)).unwrap();
    value["for_task_id"] = work["id"].clone();
    let opened = open_direct(
        &mut state,
        serde_json::from_value(value).unwrap(),
        Actor::User,
    );
    let detail = review_call(
        &mut state,
        "tasks.get",
        json!({"task_id":opened["task"]["id"]}),
    );
    let kinds: Vec<&str> = detail["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|entry| entry["kind"].as_str())
        .collect();
    assert_eq!(kinds[..2], ["created", "placed"], "{kinds:?}");
    let placed = detail["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["kind"] == "placed")
        .unwrap();
    assert_eq!(placed["payload"], json!({"parent_task_id":work["id"]}));
    assert_eq!(placed["actor"], json!({"kind":"user"}));
}

/// m5: and gets the same parent-chain depth check, before any task is
/// reserved or git touched.
#[test]
fn a_review_under_a_too_deep_chain_is_refused_before_reserving() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut state, project) = tracked(home.path());
    let workspace_id = workspace(&mut state, &project, "deep review");
    let mut parent = filed(&mut state, &project, "root")["id"].clone();
    for depth in 1..=crate::tracker::MAX_LINKS_PER_KIND {
        let created = state.handle(req(
            "tasks.create",
            json!({"project_id":project,"title":format!("level {depth}"),"parent_task_id":parent}),
        ));
        assert_eq!(created["ok"], true, "{depth}: {created:?}");
        parent = created["result"]["task"]["id"].clone();
    }
    let mut value = serde_json::to_value(params(&workspace_id)).unwrap();
    value["for_task_id"] = parent;
    let error = state
        .review_open(serde_json::from_value(value).unwrap(), Actor::User)
        .unwrap_err();
    assert!(error.contains("too deep"), "{error}");
}
