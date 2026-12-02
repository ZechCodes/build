//! A tab's wire ID and scope are captured together. Only a current tab in
//! the revalidated scope can attach or retire after the filesystem probe.
use super::scope_resolution::{ScopeUse, Selector};
use super::{shell_tab_rows, TabAttachment};
use crate::api::ApiError;
use crate::app::{require_str, rpc, AppState, TabKey};
use crate::execution::CallContext;
use crate::timing::FrameTimer;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

pub(super) fn attachment(
    state: &Arc<Mutex<AppState>>,
    sender: &CallContext,
    params: &Value,
    timer: &FrameTimer,
) -> Result<TabAttachment, ApiError> {
    TabRequest::new(sender, "term.attach", params).run(state, timer, |app, key| app.attachment(key))
}

pub(in crate::app) fn term_close(
    state: &Arc<Mutex<AppState>>,
    sender: &CallContext,
    params: &Value,
    timer: &FrameTimer,
) -> Result<Value, ApiError> {
    TabRequest::new(sender, "term.close", params).run(state, timer, |app, key| {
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
        state: &Arc<Mutex<AppState>>,
        timer: &FrameTimer,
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
        super::scope_resolution::commit(state, timer, &resolved, |app| {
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
            if resolved.install_adoption(app) && self.method == "term.attach" {
                app.note_terminals_at(&resolved.terminal.root);
            }
            apply(app, &key).map_err(|error| self.refusal(error))
        })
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

pub(in crate::app) fn list_unregistered_workspace(
    state: &Arc<Mutex<AppState>>,
    selector: &Selector,
    timer: &FrameTimer,
) -> Result<Value, String> {
    let captured = selector.capture(&timer.lock(state), ScopeUse::Existing)?;
    let resolved = captured.probe(ScopeUse::Existing)?;
    let tabs = super::scope_resolution::commit(state, timer, &resolved, |app| {
        captured.validate(selector, &resolved, app, ScopeUse::Existing)?;
        if resolved.install_adoption(app) {
            app.note_terminals_at(&resolved.terminal.root);
        }
        Ok::<_, String>(app.session_registry.shell_tabs())
    })?;
    Ok(json!({"terminals": shell_tab_rows(&tabs, &resolved.terminal)}))
}
