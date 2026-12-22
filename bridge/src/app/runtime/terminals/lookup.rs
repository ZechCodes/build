//! A tab's wire ID and scope are captured together. Only a current tab in
//! the revalidated scope can attach or retire after the filesystem probe.
use super::scope_resolution::{CapturedScope, ResolvedScope, ScopeUse, Selector};
use super::TabAttachment;
use crate::api::ApiError;
use crate::app::{require_str, rpc, AppMutex, AppState, TabKey};
use crate::execution::{AfterReply, CallContext};
use crate::timing::FrameTimer;
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) fn attachment(
    state: &Arc<AppMutex>,
    sender: &CallContext,
    params: &Value,
    timer: &FrameTimer,
    after_reply: &mut AfterReply,
) -> Result<TabAttachment, ApiError> {
    let request = TabRequest::new(sender, "term.attach", params);
    if let Some(attached) = request.published_attachment(state) {
        return attached;
    }
    request.run(state, timer, after_reply, |app, key| app.attachment(key))
}

pub(in crate::app) fn term_close(
    state: &Arc<AppMutex>,
    sender: &CallContext,
    params: &Value,
    timer: &FrameTimer,
    after_reply: &mut AfterReply,
) -> Result<Value, ApiError> {
    TabRequest::new(sender, "term.close", params).run(state, timer, after_reply, |app, key| {
        app.close_shell(key)?;
        Ok(json!({"ok": true}))
    })
}

impl AppState {
    pub(in crate::app) fn close_shell(&mut self, key: &TabKey) -> Result<(), String> {
        if key.is_agent() {
            return Err("cannot close an agent terminal".into());
        }
        self.retire_tab(key, "closed").ok_or("unknown term_id")?;
        Ok(())
    }
}

struct TabRequest<'a> {
    sender: &'a CallContext,
    method: &'static str,
    params: &'a Value,
}

impl<'a> TabRequest<'a> {
    fn new(sender: &'a CallContext, method: &'static str, params: &'a Value) -> Self {
        Self {
            sender,
            method,
            params,
        }
    }

    fn run<T>(
        &self,
        state: &Arc<AppMutex>,
        timer: &FrameTimer,
        after_reply: &mut AfterReply,
        apply: impl FnOnce(&mut AppState, &TabKey) -> Result<T, String>,
    ) -> Result<T, ApiError> {
        let term_id = require_str(self.params, "term_id").map_err(|error| self.refusal(error))?;
        let (key, selector, captured) = {
            let mut app = timer.lock(state);
            self.admit(&app)?;
            let key = app
                .tab_key_of_wire_id(&term_id)
                .map_err(|error| self.refusal(error))?;
            let Some(selector) = self.selector().map_err(|error| self.refusal(error))? else {
                return apply(&mut app, &key).map_err(|error| self.refusal(error));
            };
            let captured = selector
                .capture(&app, ScopeUse::Existing)
                .map_err(|error| self.refusal(error))?;
            (key, selector, captured)
        };
        let resolved = captured
            .probe(ScopeUse::Existing)
            .map_err(|error| self.refusal(error))?;
        let (result, sync) = super::scope_resolution::commit(state, timer, &resolved, |app| {
            self.admit(app)?;
            let current = app
                .tab_key_of_wire_id(&term_id)
                .map_err(|error| self.refusal(error))?;
            captured
                .validate(&selector, &resolved, app, ScopeUse::Existing)
                .map_err(|error| self.refusal(error))?;
            if current != key || !resolved.terminal.matches_tab(app, &key) {
                return Err(self.refusal("unknown term_id in requested scope".into()));
            }
            let result = apply(app, &key).map_err(|error| self.refusal(error))?;
            if resolved.install_adoption(app) {
                app.note_terminals_at(&resolved.terminal.root);
            }
            Ok(result)
        })?;
        if let Some(sync) = sync {
            after_reply.defer(move || sync.finish());
        }
        Ok(result)
    }

    /// An unscoped attach reads the published tab index and takes no lock.
    /// A scoped attach, a malformed request, or an ambiguous wire id keeps
    /// the locked path: its scope probe can install a workspace adoption.
    fn published_attachment(&self, state: &AppMutex) -> Option<Result<TabAttachment, ApiError>> {
        let term_id = require_str(self.params, "term_id").ok()?;
        if !matches!(self.selector(), Ok(None)) {
            return None;
        }
        if !self.sender.execution_is_live() {
            return Some(Err(ApiError::unavailable(
                "request authorization has ended",
            )));
        }
        let attached = super::published_tab(state, &term_id)?.and_then(|tab| tab.attachment());
        Some(attached.map_err(|error| self.refusal(error)))
    }

    fn selector(&self) -> Result<Option<Selector>, String> {
        ["workspace_id", "source_id", "source_path"]
            .iter()
            .any(|field| self.params.get(field).is_some())
            .then(|| Selector::parse(self.params))
            .transpose()
    }

    fn admit(&self, app: &AppState) -> Result<(), ApiError> {
        if !self.sender.execution_is_live() {
            return Err(ApiError::unavailable("request authorization has ended"));
        }
        if self.method == "term.close" {
            if app.project_deletion_in_progress {
                return Err(ApiError::unavailable(rpc::PROJECT_DELETION_IN_PROGRESS));
            }
            app.guard_archived_rpc(self.method, self.params)?;
        }
        Ok(())
    }

    fn refusal(&self, error: String) -> ApiError {
        rpc::scoped_session_refusal(self.method, self.params, error)
    }
}

/// Adopt the alias resolved by the list. Recheck it before marking and again
/// at the memory-only commit.
pub(in crate::app) fn adopt_listed_workspace(
    state: Arc<AppMutex>,
    selector: Selector,
    captured: CapturedScope,
    resolved: ResolvedScope,
    clock: Arc<crate::timing::FrameClock>,
) {
    let timer = clock.frame("device.registry_adoption");
    if let Err(error) = install_listed_workspace(&state, &selector, &captured, resolved, &timer) {
        eprintln!("terminal workspace adoption: {error}");
    }
}

fn install_listed_workspace(
    state: &Arc<AppMutex>,
    selector: &Selector,
    captured: &CapturedScope,
    resolved: ResolvedScope,
    timer: &FrameTimer,
) -> Result<(), String> {
    let Some(claim) = claim_list_adoption(state, selector, captured, &resolved, timer)? else {
        return Ok(());
    };
    let resolved = resolved.prepare_adoption();
    let ((), sync) = super::scope_resolution::commit(state, timer, &resolved, |app| {
        captured.validate(selector, &resolved, app, ScopeUse::Existing)?;
        if resolved.install_adoption(app) {
            app.note_terminals_at(&resolved.terminal.root);
        }
        Ok::<_, String>(())
    })?;
    drop(claim);
    if let Some(sync) = sync {
        sync.finish();
    }
    Ok(())
}

fn claim_list_adoption(
    state: &Arc<AppMutex>,
    selector: &Selector,
    captured: &CapturedScope,
    resolved: &ResolvedScope,
    timer: &FrameTimer,
) -> Result<Option<ListAdoptionClaim>, String> {
    let Selector::Workspace(id) = selector else {
        return Ok(None);
    };
    let mut app = timer.lock(state);
    captured.validate(selector, resolved, &app, ScopeUse::Existing)?;
    Ok(
        (app.workspaces.get(id).is_none() && app.terminal_list_adoptions.insert(id.clone())).then(
            || ListAdoptionClaim {
                state: Arc::clone(state),
                id: id.clone(),
            },
        ),
    )
}

struct ListAdoptionClaim {
    state: Arc<AppMutex>,
    id: String,
}

impl Drop for ListAdoptionClaim {
    fn drop(&mut self) {
        let mut app = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        app.terminal_list_adoptions.remove(&self.id);
    }
}
