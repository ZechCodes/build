//! SQLite approval facts shared by dependency reads and receipt admission.

/// An exact review takes precedence. Active linked PRs are authoritative for
/// work that has live reviews. Otherwise the newest linked PR can carry an
/// observed merge forward while the underlying work stays open.
pub(super) fn review_id(task: &str) -> String {
    let linked = format!(
        "FROM tracker_tasks child INDEXED BY tracker_tasks_by_parent
         JOIN reviews r ON r.task_id=child.id
         WHERE child.project_key={task}.project_key
           AND CASE WHEN json_valid(child.record) THEN json_extract(child.record,'$.links.parent_task_id') END={task}.id
           AND json_extract(r.record,'$.mode')='pull_request'"
    );
    format!(
        "COALESCE((SELECT task_id FROM reviews WHERE task_id={task}.id),
         (SELECT CASE COUNT(*) WHEN 1 THEN MIN(id) WHEN 2 THEN '' END FROM (
            SELECT child.id {linked}
              AND child.state='open' AND child.status<>'done'
              AND json_extract(r.record,'$.state')='open'
            LIMIT 2)),
         (SELECT CASE WHEN json_extract(r.record,'$.pull_request.status')='merged' THEN child.id END
            {linked} ORDER BY child.number DESC LIMIT 1))"
    )
}

pub(super) fn state(review_id: &str) -> String {
    let verdict = current_verdict();
    format!(
        "CASE {review_id} WHEN '' THEN 'ambiguous' ELSE COALESCE((
           SELECT CASE
             WHEN json_extract(r.record,'$.pull_request.status')='merged' THEN 'merged'
             WHEN json_extract(r.record,'$.pull_request.status')='rejected' THEN 'rejected'
             WHEN review_task.state<>'open' THEN 'pending'
             WHEN json_extract(r.record,'$.mode')='pull_request' THEN
               CASE WHEN EXISTS(SELECT 1 FROM review_snapshots s WHERE s.task_id=r.task_id
                      AND s.id=json_extract(r.record,'$.pull_request.latest_published_snapshot_id'))
                 THEN CASE json_extract(r.record,'$.pull_request.status')
                   WHEN 'approved' THEN 'approved' WHEN 'changes_requested' THEN 'changes_requested'
                   ELSE 'pending' END
                 ELSE 'pending' END
             ELSE {verdict}
           END FROM reviews r JOIN tracker_tasks review_task ON review_task.id=r.task_id
           WHERE r.task_id={review_id}
        ), 'no_review') END"
    )
}

fn current_verdict() -> &'static str {
    // The user and the currently assigned agent each contribute their latest
    // opinion on the authoritative snapshot. Requests for changes take
    // precedence over approvals, as in reviews::lifecycle::opinion_status.
    "(SELECT CASE MAX(CASE verdict WHEN 'reject' THEN 3 WHEN 'request_changes' THEN 2 WHEN 'approve' THEN 1 ELSE 0 END)
       WHEN 3 THEN 'rejected' WHEN 2 THEN 'changes_requested' WHEN 1 THEN 'approved' ELSE 'pending' END
       FROM (
         SELECT json_extract(c.record,'$.opinion.verdict') verdict,
           row_number() OVER (
             PARTITION BY json_extract(c.record,'$.author.kind')
             ORDER BY c.created_at DESC,c.id DESC) latest
         FROM tracker_comments c
         WHERE c.task_id=r.task_id
           AND CASE WHEN json_valid(c.record) THEN
                json_extract(c.record,'$.opinion.snapshot_id') = (
                  SELECT s.id FROM review_snapshots s WHERE s.task_id=r.task_id ORDER BY s.number DESC LIMIT 1)
                AND (json_extract(c.record,'$.author.kind')='user' OR
                     (json_extract(c.record,'$.author.kind')='agent' AND
                      json_extract(review_task.record,'$.assignee.kind')='agent' AND
                      json_extract(c.record,'$.author.agent_id')=json_extract(review_task.record,'$.assignee.agent_id')))
                ELSE 0 END
       ) WHERE latest=1)"
}

pub(super) fn resolution_sql(condition: &str, task: &str, approval: &str) -> String {
    format!(
        "CASE WHEN {condition}='review_approved' AND EXISTS(
                  SELECT 1 FROM reviews exact_review WHERE exact_review.task_id={task}.id
                  AND json_extract(exact_review.record,'$.pull_request.status') IN ('closed','rejected')
              ) THEN 'close'
              WHEN {task}.status='done' THEN 'done'
              WHEN {task}.state='closed' THEN 'close'
              WHEN {condition}='review_approved' AND ({approval}) IN ('approved','merged') THEN 'review_approved'
         END"
    )
}

pub(crate) fn unresolved_sql(edge: &str, task: &str) -> String {
    let approval = state(&review_id(task));
    format!(
        "({}) IS NULL",
        resolution_sql(&format!("{edge}.condition"), task, &approval)
    )
}
