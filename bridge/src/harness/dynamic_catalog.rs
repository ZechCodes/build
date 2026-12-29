//! Device-local model offers for harnesses with their own provider catalogs.
//! Adapters pass only display metadata and typed status, never provider settings.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{self, Write};

const MAX_ID: usize = 512;
const MAX_SHORT_ID: usize = 64;
const MAX_LABEL: usize = 128;
const MAX_OFFER_BYTES: usize = 512 * 1024;
const MAX_CONTEXT_WINDOW: u64 = 1_000_000_000;

/// Catalog identities can be defined independently of executable harnesses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
pub enum DynamicHarness {
    #[serde(rename = "opencode")]
    OpenCode,
    #[serde(rename = "pi_rpc")]
    PiRpc,
}

impl DynamicHarness {
    fn label(self) -> &'static str {
        match self {
            Self::OpenCode => "OpenCode",
            Self::PiRpc => "Pi",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Discovery {
    Loading,
    Ready,
    Error { code: DiscoveryError },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveryError {
    Unavailable,
    UnsupportedVersion,
    TimedOut,
    Failed,
    CatalogTooLarge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Availability {
    Unknown,
    Available,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Auth {
    Unknown,
    SignedIn,
    SignedOut,
    /// Free or local provider that requires no login.
    NotRequired,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DynamicProvider {
    pub id: String,
    pub label: String,
    pub availability: Availability,
    pub auth: Auth,
    pub models: Vec<DynamicModel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DynamicModel {
    /// The exact provider/model ID used for selection.
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    pub efforts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct DynamicOffer {
    pub id: DynamicHarness,
    pub label: String,
    pub discovery: Discovery,
    /// Whether upstream has settled. Absence marks offers using the legacy
    /// contract, where a ready list with no dropped rows is complete.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub complete: Option<bool>,
    /// Model rows omitted while preparing this offer for publication.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub dropped_models: usize,
    pub providers: Vec<DynamicProvider>,
}

impl DynamicOffer {
    pub(super) fn sanitized(mut self) -> Self {
        self.label = self.id.label().into();
        let mut seen = HashSet::new();
        self.providers.retain_mut(|row| {
            let keep = short_id(&row.id) && seen.insert(row.id.clone());
            let dropped = if keep {
                row.sanitize()
            } else {
                row.models.len()
            };
            self.dropped_models = self.dropped_models.saturating_add(dropped);
            keep
        });
        self.providers.shrink_to_fit();
        let overflow = Discovery::Error {
            code: DiscoveryError::CatalogTooLarge,
        };
        if self.discovery == overflow
            || serde_json::to_writer(SerializedBudget(MAX_OFFER_BYTES), &self).is_err()
        {
            self.discovery = overflow;
            self.dropped_models = 0;
            self.providers = Vec::new();
        }
        self
    }

    fn absent_model_error(&self) -> SelectionError {
        if self.complete != Some(false) && self.dropped_models == 0 {
            SelectionError::MissingModel
        } else {
            SelectionError::IncompleteCatalog
        }
    }
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

/// Count compact JSON as it is written, including escapes and multi-byte text.
/// Stop serialization when a write would exceed the budget.
struct SerializedBudget(usize);

impl Write for SerializedBudget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or_else(|| io::Error::other("dynamic catalog exceeds its serialized budget"))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl DynamicProvider {
    fn sanitize(&mut self) -> usize {
        clean_label(&mut self.label, &self.id);
        let mut seen = HashSet::new();
        let model_count = self.models.len();
        self.models.retain_mut(|model| {
            let keep = DynamicModelId::parse(&model.id).is_some_and(|id| id.provider == self.id)
                && seen.insert(model.id.clone());
            if keep {
                model.sanitize();
            }
            keep
        });
        self.models.shrink_to_fit();
        model_count - self.models.len()
    }
}

impl DynamicModel {
    fn sanitize(&mut self) {
        clean_label(&mut self.label, &self.id);
        self.context_window = self
            .context_window
            .filter(|&tokens| (1..=MAX_CONTEXT_WINDOW).contains(&tokens));
        let mut seen = HashSet::new();
        self.efforts
            .retain(|effort| short_id(effort) && seen.insert(effort.clone()));
        self.efforts.shrink_to_fit();
    }
}

fn clean_label(label: &mut String, id: &str) {
    let trimmed = label.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_LABEL
        || trimmed.chars().any(|ch| {
            ch.is_control() || is_bidi_control(ch) || matches!(ch, '\u{2028}' | '\u{2029}')
        })
    {
        *label = id[..id.floor_char_boundary(MAX_LABEL)].into();
    } else if trimmed.len() != label.len() {
        *label = trimmed.into();
    }
}

fn is_bidi_control(ch: char) -> bool {
    matches!(ch, '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

pub(crate) fn short_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    id.len() <= MAX_SHORT_ID
        && bytes.next().is_some_and(|ch| ch.is_ascii_alphanumeric())
        && bytes.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'.' | b'_'))
}

#[derive(Debug, PartialEq, Eq)]
pub struct DynamicModelId<'a> {
    pub provider: &'a str,
    pub model: &'a str,
}

impl<'a> DynamicModelId<'a> {
    pub fn parse(id: &'a str) -> Option<Self> {
        if id.len() > MAX_ID {
            return None;
        }
        let (provider, model) = id.split_once('/')?;
        (short_id(provider)
            && !model.starts_with('-')
            && !model
                .chars()
                .any(|ch| ch.is_whitespace() || ch.is_control() || is_bidi_control(ch))
            && !model.split('/').any(|part| matches!(part, "" | "." | "..")))
        .then_some(Self { provider, model })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct DynamicCatalog(Vec<DynamicOffer>);

impl DynamicCatalog {
    pub(crate) fn project(&self, into: &mut Value, include_empty_legacy: bool) {
        let (aware, legacy): (Vec<_>, Vec<_>) =
            self.0.iter().partition(|row| row.complete.is_some());
        if include_empty_legacy || !legacy.is_empty() {
            into["dynamic_harnesses"] = json!(legacy);
        }
        if !aware.is_empty() {
            into["dynamic_harnesses_with_completeness"] = json!(aware);
        }
    }

    pub(super) fn offer(&self, id: DynamicHarness) -> Option<&DynamicOffer> {
        self.0.iter().find(|offer| offer.id == id)
    }

    pub(super) fn replace(&mut self, offer: DynamicOffer) {
        if let Some(prior) = self.0.iter_mut().find(|prior| prior.id == offer.id) {
            *prior = offer;
        } else {
            self.0.push(offer);
        }
    }

    /// Resolve an explicit saved or requested selection. Keep the caller's
    /// selection on refusal so it can retry or pick a different model.
    pub fn validate_selection(
        &self,
        harness: DynamicHarness,
        id: &str,
        effort: Option<&str>,
    ) -> Result<&DynamicModel, SelectionError> {
        let parsed = DynamicModelId::parse(id).ok_or(SelectionError::InvalidModel)?;
        let offer = self
            .offer(harness)
            .ok_or(SelectionError::DiscoveryUnavailable)?;
        match offer.discovery {
            Discovery::Ready => {}
            Discovery::Error {
                code: DiscoveryError::CatalogTooLarge,
            } => return Err(SelectionError::CatalogTooLarge),
            _ => return Err(SelectionError::DiscoveryUnavailable),
        }
        let provider = offer
            .providers
            .iter()
            .find(|row| row.id == parsed.provider)
            .ok_or_else(|| offer.absent_model_error())?;
        if provider.auth == Auth::SignedOut {
            return Err(SelectionError::SignedOut);
        }
        if provider.availability == Availability::Unknown && offer.complete == Some(false) {
            return Err(SelectionError::IncompleteCatalog);
        }
        if provider.availability != Availability::Available {
            return Err(SelectionError::ProviderUnavailable);
        }
        let model = provider
            .models
            .iter()
            .find(|row| row.id == id)
            .ok_or_else(|| offer.absent_model_error())?;
        if effort.is_some_and(|effort| !model.efforts.iter().any(|allowed| allowed == effort)) {
            return Err(SelectionError::InvalidEffort);
        }
        Ok(model)
    }
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum SelectionError {
    #[error("Invalid provider/model ID.")]
    InvalidModel,
    #[error("Model discovery is unavailable. Retry discovery or choose a different harness.")]
    DiscoveryUnavailable,
    #[error("The catalog exceeds its size limit. Refine discovery or choose a different harness.")]
    CatalogTooLarge,
    #[error("This provider is unavailable. Retry discovery or choose a different model.")]
    ProviderUnavailable,
    #[error("Sign in to this provider on the device or choose a different model.")]
    SignedOut,
    #[error("Model discovery could not confirm this model. Retry discovery or choose a different model.")]
    IncompleteCatalog,
    #[error("The selected model is missing. Retry discovery or choose a different model.")]
    MissingModel,
    #[error("The selected model does not offer this effort.")]
    InvalidEffort,
}

#[cfg(test)]
mod tests;
