//! The parent aggregate is a seek down `tracker_tasks_by_parent`: its work
//! follows the parent's children, never the project's size (#681 reads stay
//! cheap; Task Security Checklist row 12 scopes it by project_key).
use super::*;
use crate::store::Store;
use rusqlite::StatementStatus;

fn fixture() -> (tempfile::TempDir, Store, String) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let draft = |title: &str| {
        crate::tracker::Task::drafted(
            "/subtask-cost",
            title,
            crate::tracker::Actor::User,
            "2026-10-01T00:00:00Z",
        )
    };
    let parent = store.create_tracker_task(draft("parent"), &[]).unwrap();
    for title in ["a", "b", "c"] {
        let mut child = draft(title);
        child.links.parent_task_id = Some(parent.id.clone());
        store.create_tracker_task(child, &[]).unwrap();
    }
    (dir, store, parent.id)
}

/// Unrelated rows in the parent's project, half of them some other task's
/// children, plus rows of another project naming this parent.
fn populate(conn: &Connection, parent: &str, n: usize) {
    conn.execute("DELETE FROM tracker_tasks WHERE id LIKE 'cost-%'", [])
        .unwrap();
    conn.execute(
        "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?1)
         INSERT INTO tracker_tasks(id,project_key,number,state,status,created_at,updated_at,record)
         SELECT printf('cost-%06d',x),CASE WHEN x%10=0 THEN '/elsewhere' ELSE '/subtask-cost' END,1000+x,'open','todo',
           '2026-10-01T00:00:00Z','2026-10-01T00:00:00Z',
           json_object('links',json_object('parent_task_id',CASE WHEN x%10=0 THEN ?2 WHEN x%2=0 THEN 'other' END))
         FROM n",
        params![n as i64, parent],
    )
    .unwrap();
}

fn refresh_steps(conn: &Connection, parent: &str) -> (u64, std::time::Duration) {
    let mut statement = conn.prepare_cached(&statements().subtasks).unwrap();
    statement.reset_status(StatementStatus::VmStep);
    let started = std::time::Instant::now();
    statement.execute([parent]).unwrap();
    let elapsed = started.elapsed();
    (
        statement.get_status(StatementStatus::VmStep) as u64,
        elapsed,
    )
}

#[test]
fn parent_aggregate_refresh_is_a_child_index_seek_with_bounded_vm_steps() {
    let (_dir, store, parent) = fixture();
    let conn = store.connection();
    let plan: Vec<String> = conn
        .prepare(&format!("EXPLAIN QUERY PLAN {}", statements().subtasks))
        .unwrap()
        .query_map([&parent], |row| row.get::<_, String>(3))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(
        plan.iter()
            .any(|step| step.contains("tracker_tasks_by_parent")),
        "{plan:?}"
    );
    assert!(
        !plan.iter().any(|step| step.starts_with("SCAN c")),
        "{plan:?}"
    );
    let mut observed = Vec::new();
    for n in [10, 20_000] {
        populate(&conn, &parent, n);
        let (steps, elapsed) = refresh_steps(&conn, &parent);
        eprintln!("parent_aggregate project_rows={n} vm_steps={steps} elapsed={elapsed:?}");
        assert!(
            elapsed < std::time::Duration::from_millis(100),
            "{elapsed:?}"
        );
        observed.push(steps);
    }
    assert_eq!(
        observed[0], observed[1],
        "the aggregate's work must not grow with the project: {observed:?}"
    );
    let required: i64 = conn
        .query_row(
            "SELECT json_extract(record,'$.subtasks.required') FROM tracker_task_summaries WHERE task_id=?1",
            [&parent],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        required, 3,
        "other projects' rows naming this parent never count"
    );
}
