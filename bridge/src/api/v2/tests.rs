use super::*;

#[test]
fn task_list_matches_literal_targets_and_decodes_once() {
    let matched = match_request(
        "GET",
        "/v2/projects/Case%252F/tasks?status=ready&status=done&label=c%2B%2B&limit=1",
    )
    .unwrap();
    assert_eq!(matched.operation.id, "v2.tasks.list");
    let Input::ListTasks(input) = matched.input else {
        panic!("expected task list")
    };
    assert_eq!(input.project, "Case%2F");
    assert_eq!(input.filters.status, ["done", "ready"]);
    assert_eq!(input.filters.label, ["c++"]);
    assert_eq!(input.limit, 1);
}

#[test]
fn matcher_reports_typed_errors() {
    for (method, target, code) in [
        ("POST", "/v2/projects/p/tasks", "method_not_allowed"),
        ("GET", "/v2/projects/p/other", "not_found"),
        ("GET", "/%76%32/projects/p/tasks", "not_found"),
        ("GET", "https://host/v2/projects/p/tasks", "invalid_target"),
        ("GET", "/v2/projects/%2f/tasks", "invalid_target"),
        ("GET", "/v2/projects/%FF/tasks", "invalid_target"),
        ("GET", "/v2/projects/p/tasks?watched=no", "invalid_query"),
        (
            "GET",
            "/v2/projects/p/tasks?limit=1&l%69mit=2",
            "invalid_query",
        ),
        ("GET", "/v2/projects/p/tasks?extra=1", "invalid_query"),
        ("GET", "/v2/projects/p/tasks?label=%AG", "invalid_query"),
    ] {
        let failure = match_request(method, target).err().unwrap();
        let response = failure.respond(&RequestId::new(Some("r3")).unwrap());
        assert_eq!(response.body["code"], code, "{target}");
        assert_eq!(response.body["request_id"], "r3");
        assert_eq!(response.body["status"], response.status.as_u16());
        assert_eq!(response.headers["x-build-request-id"], "r3");
        assert_eq!(response.headers["cache-control"], "private, no-store");
    }
}

#[test]
fn task_list_declares_the_contract_and_normalizes_the_query() {
    let matched = match_request(
        "GET",
        "/v2/projects/p/tasks?label=Tools&label=tools&assignee=agent%3AA&number=42&sort=anchor",
    )
    .unwrap();
    let Input::ListTasks(input) = matched.input else {
        panic!("expected task list")
    };
    assert_eq!(input.filters.label, ["tools"]);
    assert_eq!(input.filters.number, [42]);
    assert_eq!(input.sort, tasks::Sort::Anchor);
    assert_eq!(matched.operation.path, "/v2/projects/{project}/tasks");
    assert_eq!(matched.operation.scope, "bridge:read");
    assert_eq!(matched.operation.execution, Execution::SqlRead);
}

#[test]
fn expired_history_has_its_own_status_and_code() {
    let response = Error::CursorExpired.respond(&RequestId::new(Some("r4")).unwrap());
    assert_eq!(response.status.as_u16(), 410);
    assert_eq!(response.body["status"], 410);
    assert_eq!(response.body["code"], "cursor_expired");
}
