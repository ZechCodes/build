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
