//! Current task detail and page decoration use the same authorized SQL snapshot.

use super::{
    read::{TaskReadContext, TaskReadFence},
    secret_detail, views,
};
use crate::api::v2::{tasks::TaskHistory, Error};
use crate::store::ReadTransaction;
use serde_json::{json, Value};

impl TaskReadContext {
    pub(in crate::app) fn v2_detail(
        &self,
        read: &ReadTransaction<'_>,
        task_id: &str,
    ) -> Result<(Value, TaskReadFence), Error> {
        let fence = self.v2_member_scope(read, task_id)?;
        let task = read
            .load_tracker_task_bounded(task_id)
            .map_err(Error::store)?
            .ok_or(Error::NotFound)?;
        let task = self
            .identities
            .read_task_bounded(read, task, &[])
            .map_err(Error::projection)?;
        let last_reviewed = read.last_reviewed_snapshot(task_id).map_err(Error::store)?;
        let row = self
            .bounded_task_row(read, fence.project_id(), &task, last_reviewed.as_deref())
            .map_err(Error::projection)?;
        Ok((row, fence))
    }

    pub(in crate::app) fn v2_history(
        &self,
        read: &ReadTransaction<'_>,
        request: &TaskHistory,
        principal: &str,
    ) -> Result<(Value, TaskReadFence), Error> {
        let fence = self.v2_member_scope(read, &request.task)?;
        let task = read
            .load_tracker_task_bounded(&request.task)
            .map_err(Error::store)?
            .ok_or(Error::NotFound)?;
        let page = read.v2_task_history(request, fence.project_id(), principal)?;
        let task = self
            .identities
            .read_task_bounded(read, task, &page.timeline)
            .map_err(Error::projection)?;
        let mut timeline = views::timeline_json(&page.timeline, &page.alerts, &page.readers);
        let mut row = request
            .view
            .include_task
            .then(|| {
                self.bounded_task_row(
                    read,
                    fence.project_id(),
                    &task,
                    page.last_reviewed_snapshot_id.as_deref(),
                )
            })
            .transpose()
            .map_err(Error::projection)?;
        if let Some(secrets) = page.secrets {
            if let Some(row) = &mut row {
                row["secrets"] = json!(secrets.body);
            }
            secret_detail::project_comment_descriptors(
                timeline
                    .as_array_mut()
                    .expect("timeline is an array")
                    .iter_mut(),
                secrets.comments,
            );
        }
        let mut payload = json!({
            "items": timeline,
            "next_cursor": page.next_cursor,
            "timeline_incarnation": page.timeline_incarnation,
            "timeline_read_through": page.timeline_read_through,
        });
        if let Some(row) = row {
            payload["task"] = row;
        } else {
            payload["identities"] = json!(task.identities);
        }
        Ok((payload, fence))
    }
}
