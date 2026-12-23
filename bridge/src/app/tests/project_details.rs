//! Project activity and disk usage through the app: what each handler takes
//! from it, and what it refuses.

use super::project_agent::workspace;
use super::*;
use crate::project_details::wire::{
    Activity, ActivityCommits, ActivityCommitsParams, ActivityParams, ActivityStatus, DiskKind,
    DiskState, ProjectDisk,
};
use std::time::{Duration, Instant};

fn all_of(project_id: &str) -> ActivityParams {
    let now = time::OffsetDateTime::now_utc();
    let at = |days| {
        (now + time::Duration::days(days))
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap()
    };
    ActivityParams {
        project_id: project_id.into(),
        from: at(-1),
        to: at(1),
    }
}

/// The project `qa_state` registers.
fn only_project(state: &AppState) -> String {
    state.projects.iter().next().unwrap().id.clone()
}

/// Run what a reply hands on, as the drain does with the app released.
fn settled<T: serde::de::DeserializeOwned>(reply: VerbReply) -> T {
    let (_, work) = reply.into_parts();
    let Some(DeferredWork::External(read)) = work else {
        panic!("the reply was not handed on");
    };
    serde_json::from_value(read().unwrap()).unwrap()
}

pub(super) fn disk(app: &AppState, project_id: &str) -> ProjectDisk {
    serde_json::from_value(app.project_disk(project_id).unwrap()).unwrap()
}

pub(super) fn measured(app: &AppState, project_id: &str) -> ProjectDisk {
    app.measure_project_disk(project_id).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let answer = disk(app, project_id);
        if answer.state == DiskState::Idle {
            return answer;
        }
        assert!(Instant::now() < deadline, "the walk never ended");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_projects_commits_are_counted_and_listed_off_the_app() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = only_project(&state);
    let range = all_of(&project_id);
    let counted: Activity = settled(state.defer_project_activity(range.clone()).unwrap());
    let source = &counted.sources[0];
    assert_eq!(source.status, ActivityStatus::Ok);
    assert!(counted.total > 0, "{counted:?}");
    assert_eq!(
        counted.buckets.iter().map(|it| it.commits).sum::<u64>(),
        counted.total
    );

    let listed: ActivityCommits = settled(
        state
            .defer_project_activity_commits(ActivityCommitsParams {
                project_id,
                from: range.from,
                to: range.to,
                limit: None,
                cursor: None,
            })
            .unwrap(),
    );
    assert_eq!(listed.revision, counted.revision);
    assert_eq!(listed.commits.len() as u64, counted.total);
    assert!(listed.commits.iter().all(|it| it.source_id == source.id));
}

#[test]
fn an_unknown_project_is_not_found_by_any_method() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let refusals = [
        state.defer_project_activity(all_of("nope")).err(),
        state.project_disk("nope").err(),
        state.measure_project_disk("nope").err(),
    ];
    for refusal in refusals {
        assert_eq!(refusal.unwrap().message(), "unknown project: nope");
    }
}

#[test]
fn reading_disk_usage_never_measures_it() {
    let (dir, repo) = init_repo();
    let state = qa_state(&repo, dir.path());
    let project_id = only_project(&state);
    for _ in 0..3 {
        let answer = disk(&state, &project_id);
        assert_eq!(answer.state, DiskState::Idle);
        assert_eq!(answer.measurement, None);
    }
}

#[test]
fn a_measurement_names_the_source_and_each_workspace_and_no_directory() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = only_project(&state);
    workspace(&mut state, &project_id, "Shelves");
    let answer = measured(&state, &project_id);
    let measurement = answer.measurement.as_ref().unwrap();
    assert!(!measurement.partial, "{measurement:?}");
    let named = |kind, name: &str| {
        measurement
            .items
            .iter()
            .any(|item| item.kind == kind && item.name == name && item.bytes > Some(0))
    };
    assert!(named(DiskKind::Source, "repo"), "{measurement:?}");
    assert!(named(DiskKind::Workspace, "Shelves"), "{measurement:?}");
    let reply = serde_json::to_string(&answer).unwrap();
    assert!(!reply.contains(dir.path().to_str().unwrap()), "{reply}");
}

/// What `method` answers while something else holds the app mutex.
fn answered_while_held(
    state: &std::sync::Arc<crate::app::AppMutex>,
    method: &str,
    params: Value,
) -> Value {
    let handler = AppState::handler(state.clone());
    let _app = state.lock().unwrap();
    handler.call(
        crate::carrier::SessionSender::detached("project-details"),
        req(method, params),
    )
}

#[test]
fn reads_answer_and_keep_their_refusal_codes_while_the_app_is_held() {
    let (dir, repo) = init_repo();
    let commit = |message: &str| {
        crate::git_fixture::git_in(&repo, &["commit", "--allow-empty", "-m", message]);
    };
    commit("One more, so a page of one has a next");
    let app = qa_state(&repo, dir.path());
    let project_id = only_project(&app);
    let state = app.shared();
    let range = serde_json::to_value(all_of(&project_id)).unwrap();

    let counted = answered_while_held(&state, "project.activity", range.clone());
    assert!(counted["result"]["total"].as_u64() >= Some(2), "{counted}");
    let unmeasured =
        answered_while_held(&state, "project.disk", json!({ "project_id": project_id }));
    assert_eq!(unmeasured["result"]["state"], "idle", "{unmeasured}");

    let mut backwards = range.clone();
    backwards["to"] = range["from"].clone();
    let refused = answered_while_held(&state, "project.activity", backwards);
    assert_eq!(refused["error_code"], "invalid_params", "{refused}");

    let mut page = range;
    page["limit"] = json!(1);
    let first = answered_while_held(&state, "project.activity_commits", page.clone());
    page["cursor"] = first["result"]["next_cursor"].clone();
    assert!(page["cursor"].is_string(), "{first}");
    commit("The history moves on");
    let refused = answered_while_held(&state, "project.activity_commits", page);
    assert_eq!(refused["error_code"], "conflict", "{refused}");
}

/// `method` through the handler every carrier uses, with the app free.
fn called(state: &std::sync::Arc<crate::app::AppMutex>, method: &str, params: Value) -> Value {
    AppState::handler(state.clone()).call(
        crate::carrier::SessionSender::detached("project-details"),
        req(method, params),
    )
}

/// Ask for a measurement by name, and read `project.disk` until it is in.
fn measured_by_name(state: &std::sync::Arc<crate::app::AppMutex>, project: &Value) -> Value {
    let asked = called(state, "project.measure_disk", project.clone());
    assert!(
        ["queued", "measuring"].contains(&asked["result"]["state"].as_str().unwrap_or_default()),
        "{asked}"
    );
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let answer = called(state, "project.disk", project.clone());
        if answer["result"]["state"] == "idle" {
            return answer["result"]["measurement"].clone();
        }
        assert!(Instant::now() < deadline, "the walk never ended: {answer}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_measurement_asked_for_by_name_is_what_the_next_read_answers() {
    let (dir, repo) = init_repo();
    let app = qa_state(&repo, dir.path());
    let project = json!({ "project_id": only_project(&app) });
    let state = app.shared();
    let before = called(&state, "project.disk", project.clone());
    assert_eq!(before["result"]["measurement"], Value::Null, "{before}");

    let first = measured_by_name(&state, &project);
    assert_eq!(first["partial"], false, "{first}");
    assert!(first["total_bytes"].as_u64() > Some(0), "{first}");

    std::fs::write(repo.join("grown.bin"), vec![1u8; 1 << 20]).unwrap();
    let second = measured_by_name(&state, &project);
    assert!(
        second["total_bytes"].as_u64()
            >= first["total_bytes"].as_u64().map(|bytes| bytes + (1 << 20)),
        "{first} then {second}"
    );
}

#[test]
fn deleting_a_project_keeps_the_reads_and_starts_no_measurement() {
    let (dir, repo) = init_repo();
    let app = qa_state(&repo, dir.path());
    let project_id = only_project(&app);
    let project = json!({ "project_id": project_id });
    let state = app.shared();
    let last = measured_by_name(&state, &project);
    // A walk from here on would answer a larger size.
    std::fs::write(repo.join("grown.bin"), vec![1u8; 1 << 20]).unwrap();
    {
        let mut app = state.lock().unwrap();
        app.project_deletion_in_progress = true;
        app.publish_read_metadata();
    }

    // A read the deletion does refuse, so the reads below pass a live fence.
    let task = crate::api::v1::testing::fixture("tasks.review.get")["params"].clone();
    let fenced = answered_while_held(&state, "tasks.review.get", task);
    assert_eq!(fenced["error_code"], "unavailable", "{fenced}");

    let refused = called(&state, "project.measure_disk", project.clone());
    assert_eq!(refused["error_code"], "unavailable", "{refused}");
    assert_eq!(
        refused["error"],
        crate::app::rpc::PROJECT_DELETION_IN_PROGRESS
    );

    let range = serde_json::to_value(all_of(&project_id)).unwrap();
    for (method, params) in [
        ("project.activity", range.clone()),
        ("project.activity_commits", range),
    ] {
        let answer = answered_while_held(&state, method, params);
        assert_eq!(answer["ok"], true, "{method}: {answer}");
    }
    let disk = answered_while_held(&state, "project.disk", project);
    assert_eq!(disk["result"]["state"], "idle", "{disk}");
    assert_eq!(disk["result"]["measurement"], last, "{disk}");
}
