//! A suspended workspace leaves reviews of other workspaces on its source alone.

use super::wire_actions::merge_params;
use super::*;
use crate::app::workspaces::suspension::Action;
use crate::workspace::suspension::branch_protected;

const SUSPENDED: &str = "Workspace is suspended. Resume it";
const PARTWAY: &str = "partway through suspending or resuming";

struct Fixture {
    _state_home: tempfile::TempDir,
    _source_home: tempfile::TempDir,
    app: AppState,
    active: String,
    sibling: String,
}

impl Fixture {
    fn new() -> Self {
        let state_home = tempfile::tempdir().unwrap();
        let (source_home, mut app, project) = tracked(state_home.path());
        let active = workspace(&mut app, &project, "active");
        let sibling = workspace(&mut app, &project, "sleeping-sibling");
        Self {
            _state_home: state_home,
            _source_home: source_home,
            app,
            active,
            sibling,
        }
    }

    fn checkout(&self, workspace_id: &str) -> crate::workspace::WorkspaceDirectory {
        self.app.workspaces.get(workspace_id).unwrap().directories[0].clone()
    }

    fn commit(&self, workspace_id: &str, file: &str) -> String {
        let checkout = self.checkout(workspace_id).path;
        std::fs::write(checkout.join(file), "committed work\n").unwrap();
        git_in(&checkout, &["add", file]);
        git_in(&checkout, &["commit", "-m", file]);
        answer(&checkout, &["rev-parse", "HEAD"])
    }

    fn suspend(&mut self, workspace_id: &str) {
        self.lifecycle("workspace.suspend", workspace_id);
    }

    fn resume(&mut self, workspace_id: &str) {
        self.lifecycle("workspace.resume", workspace_id);
    }

    fn lifecycle(&mut self, method: &str, workspace_id: &str) {
        review_call(
            &mut self.app,
            method,
            json!({ "workspace_id": workspace_id }),
        );
    }

    fn open_params(&self, request_id: &str) -> Value {
        json!({
            "workspace_id":self.active,"request_id":request_id,
            "title":"Active work","description":"Review beside a sleeping workspace",
        })
    }

    fn open(&mut self) -> Value {
        let params = self.open_params("active-review");
        review_call(&mut self.app, "tasks.review.open", params)
    }

    fn open_into(&mut self, branch: &str) -> Value {
        let mut params = self.open_params("active-review");
        params["bases"] = json!([{
            "directory_id":self.checkout(&self.active).id, "branch":branch
        }]);
        review_call(&mut self.app, "tasks.review.open", params)
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        self.app.handle(req(method, params))
    }

    fn versioned(&mut self, method: &str, review: &Value) -> Value {
        review_call(
            &mut self.app,
            method,
            json!({"task_id":review["task"]["id"],"expected_version":review["review"]["version"]}),
        )
    }

    /// Every review write this workspace can ask for, refused with `expected`.
    fn assert_review_writes_refused(&mut self, review: &Value, expected: &str) {
        let asked = self.open_params("second-review");
        let opened = self.call("tasks.review.open", asked);
        assert_refused(&opened, expected);
        // Read from the review: a suspended workspace has no checkout to ask.
        let head = review["review"]["bindings"][0]["last_received_head"]
            .as_str()
            .unwrap();
        let pushed = self.call("tasks.review.push", push_params(review, head));
        assert_refused(&pushed, expected);
        let merged = self.call("tasks.review.merge", merge_params(review));
        assert!(merged.to_string().contains(expected), "{merged}");
        assert_ne!(
            merged["result"]["review"]["pull_request"]["status"], "merged",
            "{merged}"
        );
    }

    /// The sibling comes back on its own branch at the commit it left.
    fn assert_sibling_resumes_at(&mut self, branch: &str, head: &str) {
        let sibling = self.sibling.clone();
        self.resume(&sibling);
        let checkout = self.checkout(&sibling).path;
        assert_eq!(answer(&checkout, &["branch", "--show-current"]), branch);
        assert_eq!(answer(&checkout, &["rev-parse", "HEAD"]), head);
    }
}

fn answer(path: &Path, args: &[&str]) -> String {
    crate::git_process::run_git(path, args)
        .unwrap()
        .trim()
        .to_owned()
}

fn assert_refused(reply: &Value, expected: &str) {
    assert_eq!(reply["ok"], false, "{reply}");
    assert!(
        reply["error"].as_str().unwrap().contains(expected),
        "{reply}"
    );
}

fn push_params(review: &Value, head: &str) -> Value {
    let binding = &review["review"]["bindings"][0];
    json!({
        "task_id":review["task"]["id"],"expected_version":review["review"]["version"],
        "sources":[{"directory_id":binding["directory_id"],"expected_head":head,
            "expected_received_head":binding["last_received_head"]}]
    })
}

#[test]
fn active_workspace_reviews_work_beside_a_suspended_sibling() {
    let mut fixture = Fixture::new();
    let (active, sibling) = (fixture.active.clone(), fixture.sibling.clone());
    let sleeping = fixture.checkout(&sibling);
    let branch = answer(&sleeping.path, &["branch", "--show-current"]);
    let sleeping_head = fixture.commit(&sibling, "sleeping.txt");
    fixture.commit(&active, "first.txt");
    fixture.suspend(&sibling);

    let opened = fixture.open();
    assert_eq!(opened["opening_state"], "published", "{opened}");
    let head = fixture.commit(&active, "second.txt");
    let pushed = review_call(
        &mut fixture.app,
        "tasks.review.push",
        push_params(&opened, &head),
    );
    assert_eq!(pushed["sources"][0]["status"], "published", "{pushed}");

    let task = json!({"task_id":opened["task"]["id"]});
    let current = review_call(&mut fixture.app, "tasks.review.get", task);
    let mut review = json!({"task":opened["task"],"review":current["review"]});
    review["review"] = fixture.versioned("tasks.review.refresh", &review)["review"].clone();
    let closed = review_call(
        &mut fixture.app,
        "tasks.review.close",
        json!({"task_id":review["task"]["id"],"expected_version":review["review"]["version"],
            "description":"Later"}),
    );
    review["review"] = closed["review"].clone();
    review["review"] = fixture.versioned("tasks.review.reopen", &review)["review"].clone();
    assert_eq!(review["review"]["pull_request"]["status"], "open");

    let merged = review_call(
        &mut fixture.app,
        "tasks.review.merge",
        merge_params(&review),
    );
    assert_eq!(
        merged["review"]["pull_request"]["status"], "merged",
        "{merged}"
    );
    assert_eq!(
        answer(&sleeping.source_path, &["rev-parse", &branch]),
        sleeping_head
    );
    fixture.assert_sibling_resumes_at(&branch, &sleeping_head);
}

#[test]
fn a_review_opened_before_its_sibling_slept_still_pushes() {
    let mut fixture = Fixture::new();
    let (active, sibling) = (fixture.active.clone(), fixture.sibling.clone());
    fixture.commit(&active, "first.txt");
    let opened = fixture.open();
    fixture.suspend(&sibling);
    let head = fixture.commit(&active, "second.txt");
    let pushed = review_call(
        &mut fixture.app,
        "tasks.review.push",
        push_params(&opened, &head),
    );
    assert_eq!(pushed["sources"][0]["status"], "published", "{pushed}");
}

#[test]
fn a_sibling_being_reclaimed_still_blocks_reviews() {
    let mut fixture = Fixture::new();
    fixture.commit(&fixture.active, "work.txt");
    let review = fixture.open();
    let sibling = fixture.sibling.clone();
    fixture.app.reserve_workspace_for_test(&sibling);
    fixture.assert_review_writes_refused(&review, crate::reclaim::RESERVED);
    fixture.app.release_workspace_reservation_for_test(&sibling);
}

#[test]
fn a_sibling_being_suspended_or_resumed_still_blocks_reviews() {
    let mut fixture = Fixture::new();
    fixture.commit(&fixture.active, "work.txt");
    let review = fixture.open();
    let sibling = fixture.sibling.clone();
    for action in [Action::Suspend, Action::Resume] {
        if matches!(action, Action::Resume) {
            fixture.suspend(&sibling);
        }
        let held = fixture.app.workspace_suspension(&sibling, action).unwrap();
        fixture.assert_review_writes_refused(&review, crate::reclaim::RESERVED);
        drop(held);
        fixture.app.release_workspace_reservation_for_test(&sibling);
    }
}

#[test]
fn a_sibling_left_partway_by_an_interrupted_change_still_blocks_reviews() {
    let mut fixture = Fixture::new();
    fixture.commit(&fixture.active, "work.txt");
    let review = fixture.open();
    let sibling = fixture.sibling.clone();
    fixture.suspend(&sibling);
    for status in ["suspending", "resuming"] {
        let mut row = fixture.app.workspaces.get(&sibling).unwrap().clone();
        row.suspension.as_mut().unwrap().interrupt_for_test(status);
        std::fs::write(
            row.root.join(crate::workspace::MANIFEST_FILE),
            serde_json::to_vec(&row).unwrap(),
        )
        .unwrap();
        fixture.app.workspaces.install_suspension_manifest(&row);
        fixture.assert_review_writes_refused(&review, PARTWAY);
        fixture.assert_review_writes_refused(&review, "sleeping-sibling");
    }
}

#[test]
fn a_suspended_workspaces_own_review_is_refused_clearly() {
    let mut fixture = Fixture::new();
    let active = fixture.active.clone();
    let head = fixture.commit(&active, "work.txt");
    let review = fixture.open();
    fixture.suspend(&active);

    fixture.assert_review_writes_refused(&review, SUSPENDED);
    let pushed = fixture.call("tasks.review.push", push_params(&review, &head));
    assert_eq!(pushed["error_code"], "conflict", "{pushed}");
    let closed = review_call(
        &mut fixture.app,
        "tasks.review.close",
        json!({"task_id":review["task"]["id"],"expected_version":1,"description":"Later"}),
    );
    let reopened = fixture.call(
        "tasks.review.reopen",
        json!({"task_id":review["task"]["id"],"expected_version":closed["review"]["version"]}),
    );
    assert_refused(&reopened, SUSPENDED);
}

#[test]
fn a_merge_cannot_move_a_suspended_worktrees_branch() {
    let mut fixture = Fixture::new();
    let sibling = fixture.sibling.clone();
    let branch = answer(
        &fixture.checkout(&sibling).path,
        &["branch", "--show-current"],
    );
    let head = fixture.commit(&sibling, "sleeping.txt");
    assert_merge_leaves_branch(&mut fixture, &branch, &head);
}

#[test]
fn a_merge_cannot_move_a_suspended_clones_branch() {
    let mut fixture = Fixture::new();
    let sibling = fixture.sibling.clone();
    let directory = fixture.checkout(&sibling);
    let (source, checkout) = (&directory.source_path, &directory.path);
    let path = checkout.to_str().unwrap();
    git_in(source, &["worktree", "remove", path]);
    git_in(source, &["clone", source.to_str().unwrap(), path]);
    git_in(checkout, &["checkout", "-b", "private-topic"]);
    let head = fixture.commit(&sibling, "private.txt");
    assert_merge_leaves_branch(&mut fixture, "private-topic", &head);
}

fn assert_merge_leaves_branch(fixture: &mut Fixture, branch: &str, head: &str) {
    let (active, sibling) = (fixture.active.clone(), fixture.sibling.clone());
    let source = fixture.checkout(&sibling).source_path;
    fixture.commit(&active, "work.txt");
    fixture.suspend(&sibling);
    assert!(branch_protected(&source, branch));
    let review = fixture.open_into(branch);

    let refused = fixture.call("tasks.review.merge", merge_params(&review));
    let expected = format!("A suspended workspace needs branch {branch}.");
    assert!(refused.to_string().contains(&expected), "{refused}");
    assert_eq!(answer(&source, &["rev-parse", branch]), head);
    fixture.assert_sibling_resumes_at(branch, head);

    // The same saved plan goes through once the workspace is awake.
    let merged = review_call(
        &mut fixture.app,
        "tasks.review.merge",
        merge_params(&review),
    );
    assert_eq!(
        merged["review"]["pull_request"]["status"], "merged",
        "{merged}"
    );
}
