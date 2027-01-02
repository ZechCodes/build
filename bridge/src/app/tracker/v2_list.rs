//! V2 task cards, assembled from the same read snapshot as their SQL membership.
use super::bounded_pages::{BoundedPage, MAX_RESPONSE_BYTES, MAX_ROW_BYTES, RESPONSE_OVERHEAD};
use super::read::{TaskReadContext, TaskReadFence};
use crate::api::v2::{
    tasks::{ListTasks, Sort},
    Error,
};
use crate::store::{ReadTransaction, TaskQueryOrder, V2TaskPosition};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

const PATH_SEGMENT: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'\\');

#[derive(Serialize)]
pub(in crate::app) struct Page {
    items: Vec<Value>,
    next_cursor: Option<String>,
    project_id: String,
    basis: String,
    identities: BTreeMap<String, Value>,
}

impl TaskReadContext {
    pub(in crate::app) fn v2_list(
        &self,
        read: &ReadTransaction<'_>,
        list: &ListTasks,
        principal: &str,
    ) -> Result<(Page, TaskReadFence), Error> {
        let (project, fence) = self.v2_project_scope(read, &list.project)?;
        let order = match list.sort {
            Sort::Updated | Sort::UpdatedDescending => TaskQueryOrder::Updated,
            Sort::Anchor | Sort::AnchorDescending => TaskQueryOrder::Anchor,
            _ => TaskQueryOrder::Number,
        };
        if read
            .task_query_unsupported_domain(project, order, list.filters.done_since.is_some())
            .map_err(Error::store)?
            .is_some()
            || list.filters.attention_rule.is_some()
                && read
                    .task_query_markers_unsupported(project)
                    .map_err(Error::store)?
        {
            return Err(Error::UnsupportedData);
        }
        let key = read.tracker_list_key().map_err(Error::store)?;
        let basis = read.task_query_basis().map_err(Error::store)?;
        let binding = json!([
            "v2.tasks.list",
            principal,
            &list.project,
            list.sort,
            &list.filters
        ]);
        let mut params = json!({"limit": list.limit});
        if let Some(cursor) = &list.cursor {
            params["cursor"] = json!(cursor);
        }
        let (paging, after) = BoundedPage::parse(&params, &key, project, binding)
            .map_err(|_| Error::InvalidCursor)?;
        let after: Option<V2TaskPosition> = after
            .map(|raw| serde_json::from_str(&raw).map_err(|_| Error::InvalidCursor))
            .transpose()?;
        let page = Page {
            items: Vec::new(),
            next_cursor: None,
            project_id: list.project.clone(),
            basis,
            identities: BTreeMap::new(),
        };
        Ok((
            self.v2_list_rows(read, project, list, page, &paging, after.as_ref())?,
            fence,
        ))
    }

    fn v2_list_rows(
        &self,
        read: &ReadTransaction<'_>,
        project: &str,
        list: &ListTasks,
        mut page: Page,
        paging: &BoundedPage<'_>,
        after: Option<&V2TaskPosition>,
    ) -> Result<Page, Error> {
        let positions = read
            .v2_task_positions(project, &list.filters, list.sort, after, list.limit + 1)
            .map_err(Error::store)?;
        let mut last = None;
        let mut bytes = 0;
        for (number, position) in positions {
            if page.items.len() == list.limit {
                page.next_cursor = last.as_deref().map(|p| paging.cursor(p));
                break;
            }
            let mut candidate = read
                .task_summary_by_number(project, number)
                .map_err(Error::store)?
                .ok_or(Error::Internal)?;
            if candidate.row["id"].as_str() != Some(position.id.as_str()) {
                return Err(Error::Internal);
            }
            self.prepare_summary(read, &list.project, &mut candidate, &page.identities)
                .map_err(Error::projection)?;
            if matches!(list.sort, Sort::Anchor | Sort::AnchorDescending) {
                candidate.row["order_anchor_ms"] = if position.value == i64::MAX {
                    Value::Null
                } else {
                    json!(position.value)
                };
            }
            candidate.row["matched_memberships"] = json!({
                "linked_workspace_id": list.filters.workspace.first().filter(|_| list.filters.workspace.len() == 1),
                "tracker_agent_id": list.filters.tracker.first().filter(|_| list.filters.tracker.len() == 1),
            });
            let href = format!(
                "/v2/tasks/{}",
                percent_encoding::utf8_percent_encode(&position.id, PATH_SEGMENT)
            );
            candidate.row["href"] = json!(href);
            candidate.row["updated"] = candidate.row["updated_at"].clone();
            let mut size = encoded_size(&candidate.row)? + encoded_size(&candidate.identities)? + 2;
            if size > MAX_ROW_BYTES {
                candidate.row = json!({
                    "id":position.id,"number":number,"status":candidate.row["status"],
                    "project_id":list.project,"href":href,"summary_truncated":true,
                });
                candidate.identities.clear();
                size = encoded_size(&candidate.row)? + 2;
            }
            if bytes + size > MAX_RESPONSE_BYTES - RESPONSE_OVERHEAD {
                page.next_cursor = last.as_deref().map(|p| paging.cursor(p));
                break;
            }
            bytes += size;
            last = Some(serde_json::to_string(&position).map_err(|_| Error::Internal)?);
            page.items.push(candidate.row);
            page.identities.extend(candidate.identities);
        }
        Ok(page)
    }
}

fn encoded_size(value: &impl Serialize) -> Result<usize, Error> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|_| Error::Internal)
}
