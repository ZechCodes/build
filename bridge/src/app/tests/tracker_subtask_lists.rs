//! Sub-task counts, the parent digest and the list selectors (#1220 S2).
use super::project_agent::added_project;
use super::tracker::{filed, tracked};
use super::*;

fn id_of(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

fn create(state: &mut AppState, params: Value) -> String {
    let created = state.handle(req("tasks.create", params));
    assert_eq!(created["ok"], true, "{created:?}");
    id_of(&created["result"]["task"])
}

fn list(state: &mut AppState, params: Value) -> Value {
    let listed = state.handle(req("tasks.list", params));
    assert_eq!(listed["ok"], true, "{listed:?}");
    listed["result"].clone()
}

fn ids(page: &Value) -> Vec<String> {
    page["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(id_of)
        .collect()
}

#[test]
fn summary_lists_select_board_children_and_later_with_paging() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    let pieces: Vec<String> = (0..3)
        .map(|n| {
            create(
                &mut state,
                json!({"project_id":project,"title":format!("piece {n}"),"parent_task_id":parent}),
            )
        })
        .collect();
    let backlog = create(
        &mut state,
        json!({"project_id":project,"title":"someday","later":true}),
    );

    let board = list(
        &mut state,
        json!({"project_id":project,"summary":true,"top_level":true}),
    );
    assert_eq!(ids(&board), vec![parent.clone()]);
    assert_eq!(
        board["tasks"][0]["subtasks"],
        json!({"required":3,"required_done":0,"later_open":0,"reviews_open":0,"asks_open":0})
    );

    let mut seen = Vec::new();
    let mut cursor = Value::Null;
    loop {
        let mut params =
            json!({"project_id":project,"summary":true,"parent_task_id":parent,"limit":1});
        if !cursor.is_null() {
            params["cursor"] = cursor.clone();
        }
        let page = list(&mut state, params);
        seen.extend(ids(&page));
        cursor = page["next_cursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    let mut expected = pieces.clone();
    expected.reverse();
    assert_eq!(seen, expected, "newest first, one per page");

    let later = list(
        &mut state,
        json!({"project_id":project,"summary":true,"later":true}),
    );
    assert_eq!(ids(&later), vec![backlog.clone()]);
    assert_eq!(later["tasks"][0]["later"], true);

    let refused = state.handle(req(
        "tasks.list",
        json!({"project_id":project,"top_level":true}),
    ));
    assert_eq!(
        refused["ok"], false,
        "selectors need summary:true: {refused:?}"
    );
}

#[test]
fn another_projects_parent_lists_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    create(
        &mut state,
        json!({"project_id":project,"title":"piece","parent_task_id":parent}),
    );
    let elsewhere = tempfile::tempdir().unwrap();
    let other_repo = std::fs::canonicalize(init_repo_named(elsewhere.path(), "other")).unwrap();
    let other = added_project(&mut state, &other_repo);
    let page = list(
        &mut state,
        json!({"project_id":other,"summary":true,"parent_task_id":parent}),
    );
    assert_eq!(ids(&page), Vec::<String>::new());
}

#[test]
fn task_detail_names_its_parent_and_counts_its_children() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let parent_task = filed(&mut state, &project, "the ask");
    let parent = id_of(&parent_task);
    let piece = create(
        &mut state,
        json!({"project_id":project,"title":"piece","parent_task_id":parent}),
    );
    let got = state.handle(req("tasks.get", json!({"task_id":piece})));
    assert_eq!(got["ok"], true, "{got:?}");
    assert_eq!(
        got["result"]["task"]["parent"],
        json!({"id":parent,"number":parent_task["number"],"title":"the ask","status":parent_task["status"]})
    );
    assert!(got["result"]["task"].get("subtasks").is_none());
    let got = state.handle(req("tasks.get", json!({"task_id":parent})));
    assert_eq!(got["result"]["task"]["subtasks"]["required"], 1);
    assert!(got["result"]["task"].get("parent").is_none());
}

/// The parent digest is a detail field: the breadcrumb paints from the task's
/// own cached detail, so full list rows do not carry it (S2 review m3).
#[test]
fn full_list_rows_leave_the_parent_digest_to_task_detail() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    let piece = create(
        &mut state,
        json!({"project_id":project,"title":"piece","parent_task_id":parent}),
    );
    let page = list(&mut state, json!({"project_id":project}));
    let row = page["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == json!(piece))
        .cloned()
        .expect("the child is listed");
    assert!(row.get("parent").is_none(), "{row:?}");
    assert_eq!(row["links"]["parent_task_id"], json!(parent));
    let detail = state.handle(req(
        "tasks.get",
        json!({"task_id":piece,"timeline_paged":true,"limit":20}),
    ));
    assert_eq!(detail["ok"], true, "{detail:?}");
    assert_eq!(detail["result"]["task"]["parent"]["id"], json!(parent));
}
