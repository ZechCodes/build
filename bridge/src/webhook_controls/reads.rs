//! Settings reads (#1546): the hosted page is the history and the only
//! source; a failed read is an error, never a local-only list. This bridge's
//! progress overlays the calls it holds, by delivery id.

use std::collections::HashMap;

use super::{ControlError, HookControls};
use crate::http::hosted::webhook_device::{HostedHook, WebhookDeviceApi};
use crate::webhook_settings::{
    call_view, hook_view, CallView, HookContext, HookView, LocalProgress,
};

/// One page of hooks for settings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookList {
    pub hooks: Vec<HookView>,
    pub next_cursor: Option<String>,
}

/// One page of a hook's calls for settings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallList {
    pub calls: Vec<CallView>,
    pub next_cursor: Option<String>,
}

impl<A: WebhookDeviceApi> HookControls<A> {
    /// Hooks in `project_id` (or every project), named from `agent_names`.
    pub async fn list(
        &self,
        project_id: Option<&str>,
        cursor: Option<&str>,
        limit: u32,
        agent_names: &HashMap<String, String>,
    ) -> Result<HookList, ControlError> {
        let page = self.api.list_hooks(project_id, cursor, limit).await?;
        let mut hooks = Vec::with_capacity(page.hooks.len());
        for hosted in &page.hooks {
            hooks.push(hook_view(
                hosted,
                &self.hook_context(hosted, agent_names).await?,
            ));
        }
        Ok(HookList {
            hooks,
            next_cursor: page.next_cursor,
        })
    }

    /// A hook's calls, newest first as the hosted page orders them.
    pub async fn calls(
        &self,
        hook_id: &str,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<CallList, ControlError> {
        let page = self.api.list_calls(hook_id, cursor, limit).await?;
        let ids: Vec<String> = page.calls.iter().map(|c| c.delivery_id.clone()).collect();
        let progress = self.local_progress(hook_id, &ids).await?;
        let calls = page
            .calls
            .iter()
            .map(|call| call_view(call, progress.get(&call.delivery_id)))
            .collect();
        Ok(CallList {
            calls,
            next_cursor: page.next_cursor,
        })
    }

    async fn hook_context(
        &self,
        hosted: &HostedHook,
        agent_names: &HashMap<String, String>,
    ) -> Result<HookContext, ControlError> {
        let record = self.store.webhook_hook(&hosted.hook_id).await?;
        let last_ids: Vec<String> = hosted
            .last_call
            .iter()
            .map(|c| c.delivery_id.clone())
            .collect();
        let mut progress = self.local_progress(&hosted.hook_id, &last_ids).await?;
        Ok(HookContext {
            agent_name: agent_names.get(&hosted.target_agent_id).cloned(),
            recorded_credential: record.as_ref().map(|r| r.credential.clone()),
            revision: record.map_or(0, |r| r.revision),
            last_call_progress: last_ids.first().and_then(|id| progress.remove(id)),
        })
    }

    async fn local_progress(
        &self,
        hook_id: &str,
        delivery_ids: &[String],
    ) -> Result<HashMap<String, LocalProgress>, ControlError> {
        let rows = self
            .store
            .webhook_call_progress(hook_id, delivery_ids)
            .await?;
        Ok(rows
            .into_iter()
            .filter_map(|(id, row)| {
                LocalProgress::from_inbox(
                    &row.state,
                    row.attempt,
                    row.failure_code.as_deref(),
                    row.settled_at_ms,
                )
                .map(|progress| (id, progress))
            })
            .collect())
    }
}
