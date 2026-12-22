//! `device.metrics` through the app: which directories it asks about, and that
//! nothing it answers names one of them.

use super::*;
use crate::app::observation_reads::scopes::ScopeReadContext;
use crate::device_metrics::Holds;

#[test]
fn storage_roots_are_the_bridge_directories_and_each_project_once() {
    let (dir, repo) = init_repo();
    let state = qa_state(&repo, dir.path());
    let roots = ScopeReadContext::capture(&state).storage_roots();

    let projects: Vec<_> = roots
        .iter()
        .filter(|root| root.holds == Holds::Projects)
        .collect();
    assert_eq!(projects.len(), 1, "{projects:?}");
    assert_eq!(
        std::fs::canonicalize(&projects[0].path).unwrap(),
        std::fs::canonicalize(&repo).unwrap()
    );
    assert!(!projects[0].may_be_absent);
    for (path, may_be_absent) in [(&state.state_root, false), (&state.worktrees_root, true)] {
        assert!(
            roots.iter().any(|root| root.path == *path
                && root.holds == Holds::BuildData
                && root.may_be_absent == may_be_absent),
            "{path:?} in {roots:?}"
        );
    }
}

#[test]
fn a_reply_names_no_directory_and_is_announced_by_name() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let reply = state
        .dispatch_api("device.metrics", &json!({}))
        .unwrap()
        .to_string();
    for path in [dir.path(), repo.as_path()] {
        assert!(!reply.contains(path.to_str().unwrap()), "{reply}");
    }
    assert!(crate::api::capabilities(false).contains(&"device.metrics"));
}
