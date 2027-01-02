// The exact counters use indexed relation scans. Only the first 50 related
// tasks need state projection or prerequisite checks.
const STATE_LIMIT: usize = 50;

/// Unfinished first, so the cap cuts done tasks, which `done` still counts.
pub(super) fn subtasks(source: &str) -> String {
    row(source, "c.status='done',c.number", "'status',state")
}

/// Apply each relationship update and omit the container once its last row clears.
pub(super) fn patch_record(patch: &str) -> String {
    format!(
        "(SELECT CASE WHEN updated='{{}}' THEN json_remove(record,'$.progress')
                      ELSE json_set(record,'$.progress',json(updated)) END
          FROM (SELECT json_patch(COALESCE(json_extract(record,'$.progress'),'{{}}'),{patch}) updated))"
    )
}

pub(super) fn dependents(id: &str) -> String {
    let source = format!(
        "FROM tracker_task_dependencies edge INDEXED BY tracker_dependencies_reverse
         JOIN tracker_tasks c ON c.id=edge.task_id
         WHERE edge.waiting_on_task_id={id} AND c.project_key={}",
        project(id),
    );
    let other_unresolved = crate::store::waiting_on::unresolved_sql("other", "b");
    let own_unresolved = crate::store::waiting_on::unresolved_sql("own", "b");
    let blocked = format!(
        "CASE WHEN state='done' OR NOT open THEN NULL
         WHEN EXISTS(SELECT 1 FROM tracker_task_dependencies other
             JOIN tracker_tasks b ON b.id=other.waiting_on_task_id
             WHERE other.task_id=related.id AND b.id<>{id} AND b.project_key=related.project_key
                 AND {other_unresolved}) THEN 'other'
         WHEN EXISTS(SELECT 1 FROM tracker_tasks b
             JOIN tracker_task_dependencies own ON own.waiting_on_task_id=b.id
             WHERE b.id={id} AND b.project_key=related.project_key AND own.task_id=related.id
                 AND {own_unresolved}) THEN 'this'
         END",
    );
    let fields = format!("'status',state,'blocked',{blocked}");
    row(&source, "edge.task_number", &fields)
}

pub(super) fn blockers(id: &str) -> String {
    let source = format!(
        "FROM tracker_task_dependencies edge
         JOIN tracker_tasks c ON c.id=edge.waiting_on_task_id
         WHERE edge.task_id={id} AND c.project_key={}",
        project(id),
    );
    row(&source, "c.number", "'status',state")
}

fn project(id: &str) -> String {
    format!("(SELECT project_key FROM tracker_task_summaries WHERE task_id={id})")
}

fn row(source: &str, order: &str, fields: &str) -> String {
    format!(
        "(SELECT CASE WHEN total>0 THEN json_object('done',done,'total',total,'states',
             json((SELECT json_group_array(json_patch('{{}}',json_object({fields})))
                   FROM (SELECT c.id,c.project_key,c.state='open' open,
                            CASE WHEN c.status='done' THEN 'done'
                                 WHEN c.state='open' AND c.status IN ('in_progress','in_review') THEN 'in_progress'
                                 ELSE 'open' END state
                         {source} ORDER BY {order} LIMIT {STATE_LIMIT}) related)))
         END FROM (SELECT COUNT(*) total,COALESCE(SUM(c.status='done'),0) done {source}))",
    )
}
