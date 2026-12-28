//! Alerts for the apps: the list, and the user's answers. What an alert is and
//! who holds it is the store's (`store/alerts.rs`).

mod agent_tools;
mod courier;
mod feed;
mod holder_notice;
mod notice;
mod phone;
mod post_notice;
mod service;

pub(in crate::app) use feed::AlertFeed;
#[cfg(test)]
pub(in crate::app) use feed::AlertPushes;
#[cfg(test)]
pub(in crate::app) use service::AlertSender;

use super::tracker::TaskReadContext;
use super::AppState;
use crate::alert::{Alert, AlertState};
use crate::api::v1::alerts::{self as wire, AlertResolved, AlertsListParams, AlertsListed};
use crate::api::ApiError;
use crate::store::{AlertEnding, AlertFilter, AlertPageBounds, AlertRefusal, CarriedAlerts};
use crate::store::{ReadTransaction, StoreError};
use crate::tracker::Actor;
use serde_json::Value;

/// Give each of these messages or comments the alert it carries.
pub(super) fn attach_carried(entries: &mut Value, alerts: &CarriedAlerts) {
    for entry in entries.as_array_mut().into_iter().flatten() {
        let alert = entry["id"].as_str().and_then(|id| alerts.get(id));
        if let Some(alert) = alert {
            entry["alert"] = serde_json::json!(alert);
        }
    }
}

/// The same for a page of a conversation, whose messages sit under `data`.
pub(super) fn attach_message_alerts(
    items: &mut Value,
    agent_id: &str,
    carried: impl FnOnce(&str, &[&str]) -> Result<CarriedAlerts, StoreError>,
) -> Result<(), StoreError> {
    let messages: Vec<&str> = items
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "message")
        .filter_map(|item| item["data"]["id"].as_str())
        .collect();
    let alerts = carried(agent_id, &messages)?;
    for item in items.as_array_mut().into_iter().flatten() {
        let alert = item["data"]["id"].as_str().and_then(|id| alerts.get(id));
        if let Some(alert) = alert {
            item["data"]["alert"] = serde_json::json!(alert);
        }
    }
    Ok(())
}

const DEFAULT_PAGE: u32 = 100;
const MAX_PAGE: u32 = 200;
/// Half of what one reply may hold. A single alert is far smaller.
const PAGE_BYTES: usize = 512 * 1024;

/// `alerts.list` on the SQL readers.
pub(super) fn read_list(
    read: &ReadTransaction<'_>,
    projects: &TaskReadContext,
    params: &Value,
) -> Result<Value, ApiError> {
    wire::require_enabled()?;
    let params: AlertsListParams = serde_json::from_value(params.clone())
        .map_err(|error| ApiError::invalid_params(error.to_string()))?;
    list(read, projects, params).map(|listed| serde_json::json!(listed))
}

fn list(
    read: &ReadTransaction<'_>,
    projects: &TaskReadContext,
    params: AlertsListParams,
) -> Result<AlertsListed, ApiError> {
    if let Some(unknown) = params
        .project_id
        .as_deref()
        .filter(|id| !projects.has_project(id))
    {
        return Err(ApiError::not_found(format!(
            "unknown project_id: {unknown}"
        )));
    }
    let limit = params.limit.unwrap_or(DEFAULT_PAGE);
    if !(1..=MAX_PAGE).contains(&limit) {
        return Err(ApiError::invalid_params(format!(
            "limit must be between 1 and {MAX_PAGE}"
        )));
    }
    let filter = AlertFilter {
        project_id: params.project_id,
        agent_id: params.agent_id,
        task_id: params.task_id,
        party: None,
        states: params
            .states
            .map_or_else(|| vec![AlertState::Open], each_once),
    };
    let bounds = AlertPageBounds {
        rows: limit as usize,
        bytes: PAGE_BYTES,
    };
    let page = read
        .alert_page(&filter, params.cursor.as_deref(), bounds)
        .map_err(|error| ApiError::internal(error.to_string()))?
        .ok_or_else(|| ApiError::invalid_params("cursor is not one this list gave out"))?;
    Ok(AlertsListed {
        alerts: page.alerts,
        next_cursor: page.next_cursor,
        revision: page.revision,
    })
}

/// The states asked for, so naming one twice lists nothing twice.
fn each_once(states: Vec<AlertState>) -> Vec<AlertState> {
    let mut kept = Vec::new();
    for state in states {
        if !kept.contains(&state) {
            kept.push(state);
        }
    }
    kept
}

impl AppState {
    /// `alerts.list` for a caller that already holds the app.
    pub(crate) fn alerts_list(&self, params: AlertsListParams) -> Result<AlertsListed, ApiError> {
        let projects = self.task_read_context();
        self.tracker_store()
            .map_err(ApiError::classify)?
            .read_task_projection(|read| Ok(list(read, &projects, params)))
            .map_err(ApiError::classify)?
    }

    pub(crate) fn set_alert_snooze(
        &self,
        alert_id: &str,
        snooze: Option<crate::snooze::Snooze>,
    ) -> Result<Alert, ApiError> {
        let alert = self
            .tracker_store()
            .map_err(ApiError::classify)?
            .set_alert_snooze(alert_id, snooze)
            .map_err(refused)?;
        self.device_signals
            .snoozes()
            .record(alert_id, alert.snooze.clone());
        Ok(alert)
    }

    /// Answer or clear an alert for the user. A retry gets the same result
    /// back, and one that lost the race gets the resolution that stands.
    pub(crate) fn end_alert_as_user(
        &self,
        alert_id: &str,
        operation_id: &str,
        ending: AlertEnding,
    ) -> Result<AlertResolved, ApiError> {
        let limit = super::conversations::MAX_OPERATION_ID_BYTES;
        if operation_id.is_empty() || operation_id.len() > limit {
            return Err(ApiError::invalid_params(format!(
                "operation_id must be 1 to {limit} bytes"
            )));
        }
        let now = crate::store::now_rfc3339();
        let resolved = self
            .tracker_store()
            .map_err(ApiError::classify)?
            .end_alert(alert_id, operation_id, &Actor::User, &ending, &now)
            .map_err(refused)?;
        Ok(AlertResolved {
            alert: resolved.alert,
            applied: resolved.applied,
        })
    }
}

fn refused(error: StoreError) -> ApiError {
    match error {
        StoreError::Alert(AlertRefusal::Unknown) => {
            ApiError::not_found(AlertRefusal::Unknown.to_string())
        }
        StoreError::Alert(refusal) => ApiError::invalid_params(refusal.to_string()),
        error => ApiError::classify(error.to_string()),
    }
}
