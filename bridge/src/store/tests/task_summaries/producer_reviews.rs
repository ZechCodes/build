use super::*;
use crate::reviews::model::*;
use crate::tracker::Actor;
use std::collections::BTreeMap;

const NOW: &str = "2026-10-08T00:00:00Z";

// Copied bounded Store-level PR fixtures; no git process or live receiver is used.
fn request(workspace: &str) -> ReviewOpeningRequest {
    ReviewOpeningRequest {
        author: None,
        for_task_id: None,
        workspace_id: workspace.into(),
        title: "Review feature".into(),
        description: "Committed work".into(),
        creator: Actor::User,
        reviewer: None,
        directories: vec![ReviewMembership {
            directory_id: "dir-1".into(),
            source_id: "source-1".into(),
            kind: ReviewMembershipKind::Git,
            reason: None,
        }],
        base_branches: BTreeMap::from([("dir-1".into(), "refs/heads/main".into())]),
    }
}

fn binding() -> ReviewBranchBinding {
    ReviewBranchBinding {
        directory_id: "dir-1".into(),
        source_id: "source-1".into(),
        repository_id: "repo-1".into(),
        working_repository: "/work/Build".into(),
        source_repository: "/source/Build".into(),
        original_branch_ref: Some("refs/heads/build/feature".into()),
        initial_head: "abc123".into(),
        dedicated_branch_ref: "refs/heads/review/1-feature".into(),
        base_branch_ref: "refs/heads/main".into(),
        receiving_repository: "/receivers/repo-1.git".into(),
        receiving_ref: "refs/heads/review/1-feature".into(),
        remote_name: "build-review".into(),
        last_received_head: Some("abc123".into()),
        preparation: ReviewPreparationState::Ready,
        publication: ReviewPublicationState::Published,
        recovery: None,
    }
}

fn snapshot() -> ReviewSnapshot {
    ReviewSnapshot {
        publication: None,
        id: "snapshot-1".into(),
        number: 0,
        author: Actor::User,
        created_at: NOW.into(),
        directories: vec![ReviewDirectory {
            id: "dir-1".into(),
            source_id: "source-1".into(),
            name: "Build".into(),
            path: "/work/Build".into(),
            source_path: "/source/Build".into(),
            is_git: true,
            status: ReviewDirectoryStatus::Git,
            reason: None,
            common_git_dir: Some("/receivers/repo-1.git".into()),
            branch: Some("review/1-feature".into()),
            base: Some(ReviewBase {
                kind: ReviewBaseKind::Configured,
                name: Some("main".into()),
                oid: "base123".into(),
            }),
            head: Some("abc123".into()),
            uncommitted_files: None,
        }],
    }
}

fn prepare(store: &Store, workspace: &str, request_id: &str) -> ReviewOpening {
    let mut opening = store
        .reserve_review_opening("/repo", request_id, request(workspace))
        .unwrap();
    opening.bindings.push(binding());
    store
        .save_review_opening(&opening, opening.version)
        .unwrap()
}

fn publish(store: &Store) -> crate::reviews::records::Review {
    let opening = prepare(store, "ws-1", "open-1");
    store
        .publish_review_opening("/repo", "open-1", opening.version, snapshot(), &[])
        .unwrap()
}

fn assert_review_card(store: &Store, id: &str) {
    let canonical = store.load_review_summary(id).unwrap().unwrap();
    let mode: String = store
        .connection()
        .query_row(
            "SELECT review_mode FROM tracker_task_query_facts WHERE task_id=?1",
            [id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(mode, "pull_request");
    let card = summary(store, "/repo");
    let mut expected = serde_json::to_value(canonical).unwrap();
    expected["mode"] = serde_json::json!("pull_request");
    assert_eq!(card["review_summary"], expected);
    assert_eq!(
        card["status"],
        store.load_tracker_task(id).unwrap().unwrap().status
    );
    assert_matches_history(store, id);
}

#[test]
fn native_pr_publication_opinion_and_projection_failure_are_atomic() {
    use crate::tracker::{ReviewOpinion, ReviewVerdict};
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let review = publish(&store);
    let mut watched = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    watched.watched = true;
    store
        .save_tracker_task_activity(&watched, &[], &[])
        .unwrap();
    assert_review_card(&store, &review.task_id);
    let task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let mut opinion = said(&task, "tc-00000000000000000000000990", NOW);
    opinion.author = Actor::User;
    opinion.opinion = Some(Box::new(ReviewOpinion {
        snapshot_id: "snapshot-1".into(),
        verdict: ReviewVerdict::Approve,
    }));
    let before = summary(&store, "/repo");
    let history_before = store.load_tracker_timeline(&task.id).unwrap();
    store.connection().execute_batch("CREATE TRIGGER reject_pr_metadata BEFORE UPDATE ON tracker_task_summaries BEGIN SELECT RAISE(ABORT,'PR metadata failed'); END;").unwrap();
    assert!(store
        .record_review_opinion(&task.id, review.version, &opinion)
        .is_err());
    assert_eq!(store.load_review(&task.id).unwrap().unwrap(), review);
    assert_eq!(summary(&store, "/repo"), before);
    assert_eq!(
        store.load_tracker_timeline(&task.id).unwrap().len(),
        history_before.len()
    );
    store
        .connection()
        .execute_batch("DROP TRIGGER reject_pr_metadata")
        .unwrap();
    store
        .record_review_opinion(&task.id, review.version, &opinion)
        .unwrap();
    assert_review_card(&store, &task.id);
    assert_eq!(
        summary(&store, "/repo")["review_summary"]["status"],
        "approved"
    );
}

#[test]
fn deciding_user_assignment_yields_to_author_until_the_next_revision() {
    use crate::tracker::{Assignee, ReviewOpinion, ReviewVerdict};
    for verdict in [ReviewVerdict::RequestChanges, ReviewVerdict::Approve] {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let review = publish(&store);
        let mut task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
        task.assignee = Some(Assignee::User);
        task.watched = true;
        store.save_tracker_task_activity(&task, &[], &[]).unwrap();
        let task_id = task.id.clone();
        let asked = || {
            store
                .task_query_matches(
                    &task_id,
                    &crate::store::TaskQueryFilter {
                        attention_rule: Some("asked".into()),
                        ..Default::default()
                    },
                )
                .unwrap()
        };
        assert!(asked(), "an open user-assigned review awaits the reviewer");
        let mut opinion = said(&task, "tc-00000000000000000000000990", NOW);
        opinion.author = Actor::User;
        opinion.opinion = Some(Box::new(ReviewOpinion {
            snapshot_id: "snapshot-1".into(),
            verdict,
        }));
        let current = store.load_review(&task.id).unwrap().unwrap();
        store
            .record_review_opinion(&task.id, current.version, &opinion)
            .unwrap();
        assert!(!asked(), "{verdict:?} hands the next action to the author");
        let mut explicit = said(&task, "tc-00000000000000000000000999", NOW);
        explicit.mentions_user = true;
        store
            .save_tracker_task_activity(
                &store.load_tracker_task(&task.id).unwrap().unwrap(),
                &[explicit.clone()],
                &[],
            )
            .unwrap();
        assert!(asked(), "an explicit ask still needs the user");
        task = store.load_tracker_task(&task.id).unwrap().unwrap();
        task.read_through = Some(explicit.id.clone());
        store.save_tracker_task_activity(&task, &[], &[]).unwrap();
        assert!(asked(), "reading leaves the ask pending");
        store
            .dismiss_task_ask(
                &task.project_path,
                &task.id,
                &explicit.id,
                &crate::store::now_rfc3339(),
            )
            .unwrap();
        assert!(!asked(), "dismissing the ask leaves the author in charge");
        let current = store.load_review(&task.id).unwrap().unwrap();
        let mut next = snapshot();
        next.id = "snapshot-2".into();
        store
            .save_review_received_snapshot(&task.id, current.version, next, &[binding()])
            .unwrap();
        let timeline = store.load_tracker_timeline(&task.id).unwrap();
        let last_id = timeline
            .iter()
            .map(crate::tracker::summary::entry_id)
            .max_by_key(|id| crate::tracker::summary::when(id))
            .unwrap()
            .to_string();
        task = store.load_tracker_task(&task.id).unwrap().unwrap();
        task.read_through = Some(last_id);
        store.save_tracker_task_activity(&task, &[], &[]).unwrap();
        assert!(
            asked(),
            "Open revision restores the user assignment even after the reminder is read"
        );
        assert_review_card(&store, &task.id);
    }
}

#[test]
fn legacy_review_marker_survives_cold_reads_and_removes_stale_mode_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = store
        .create_tracker_task(
            crate::tracker::Task::drafted("/repo", "Legacy review", Actor::User, NOW),
            &[],
        )
        .unwrap();
    assert!(summary(&store, "/repo").get("legacy_review").is_none());
    store
        .save_review_snapshot(&task.id, "ws-legacy", 0, snapshot())
        .unwrap();
    let card = summary(&store, "/repo");
    assert_eq!(card["legacy_review"], true);
    assert!(card.get("review_summary").is_none());
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(summary(&store, "/repo")["legacy_review"], true);
    let conn = store.connection();
    conn.execute("UPDATE reviews SET record=json_set(record,'$.mode','pull_request','$.pull_request',json(?1)) WHERE task_id=?2",
        rusqlite::params![r#"{"originating_workspace_id":"ws-legacy","status":"open"}"#, task.id]).unwrap();
    projection::metadata_refresh(&conn, &task.id).unwrap();
    drop(conn);
    let card = summary(&store, "/repo");
    assert!(card.get("legacy_review").is_none());
    assert_eq!(card["review_summary"]["status"], "open");
    let conn = store.connection();
    conn.execute("DELETE FROM reviews WHERE task_id=?1", [&task.id])
        .unwrap();
    projection::metadata_refresh(&conn, &task.id).unwrap();
    drop(conn);
    let card = summary(&store, "/repo");
    assert!(card.get("legacy_review").is_none());
    assert!(card.get("review_summary").is_none());
}
