//! Device-local model offers for harnesses with their own provider catalogs.
//! Adapters pass only display metadata and typed status, never provider settings.

use serde::{Deserialize, Serialize};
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
    pub providers: Vec<DynamicProvider>,
}

impl DynamicOffer {
    pub(super) fn sanitized(mut self) -> Self {
        self.label = self.id.label().into();
        let mut seen = HashSet::new();
        self.providers = self
            .providers
            .into_iter()
            .filter(|row| short_id(&row.id) && seen.insert(row.id.clone()))
            .map(DynamicProvider::sanitized)
            .collect();
        self.providers.shrink_to_fit();
        let overflow = Discovery::Error {
            code: DiscoveryError::CatalogTooLarge,
        };
        if self.discovery == overflow
            || serde_json::to_writer(SerializedBudget(MAX_OFFER_BYTES), &self).is_err()
        {
            self.discovery = overflow;
            self.providers = Vec::new();
        }
        self
    }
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
    fn sanitized(mut self) -> Self {
        clean_label(&mut self.label, &self.id);
        let mut seen = HashSet::new();
        self.models = self
            .models
            .into_iter()
            .filter(|model| {
                DynamicModelId::parse(&model.id).is_some_and(|id| id.provider == self.id)
                    && seen.insert(model.id.clone())
            })
            .map(DynamicModel::sanitized)
            .collect();
        self.models.shrink_to_fit();
        self
    }
}

impl DynamicModel {
    fn sanitized(mut self) -> Self {
        clean_label(&mut self.label, &self.id);
        self.context_window = self
            .context_window
            .filter(|&tokens| (1..=MAX_CONTEXT_WINDOW).contains(&tokens));
        let mut seen = HashSet::new();
        self.efforts
            .retain(|effort| short_id(effort) && seen.insert(effort.clone()));
        self.efforts.shrink_to_fit();
        self
    }
}

fn clean_label(label: &mut String, id: &str) {
    let trimmed = label.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_LABEL
        || trimmed.chars().any(|ch| {
            ch.is_control()
                || matches!(ch, '\u{061c}' | '\u{200e}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        *label = id[..id.len().min(MAX_LABEL)].into();
    } else if trimmed.len() != label.len() {
        *label = trimmed.into();
    }
}

fn short_id(id: &str) -> bool {
    id.len() <= MAX_SHORT_ID && id_segment(id, |ch| matches!(ch, b'-' | b'.' | b'_'))
}

fn id_segment(id: &str, punctuation: impl Fn(u8) -> bool) -> bool {
    let mut bytes = id.bytes();
    bytes.next().is_some_and(|ch| ch.is_ascii_alphanumeric())
        && bytes.all(|ch| ch.is_ascii_alphanumeric() || punctuation(ch))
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
            && model.split('/').all(|segment| {
                let name = segment.strip_prefix('~').unwrap_or(segment);
                id_segment(name, |ch| matches!(ch, b'-' | b'.' | b'_' | b':' | b'+'))
            }))
        .then_some(Self { provider, model })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct DynamicCatalog(Vec<DynamicOffer>);

impl DynamicCatalog {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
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
            .ok_or(SelectionError::MissingModel)?;
        if provider.auth == Auth::SignedOut {
            return Err(SelectionError::SignedOut);
        }
        if provider.availability != Availability::Available {
            return Err(SelectionError::ProviderUnavailable);
        }
        let model = provider
            .models
            .iter()
            .find(|row| row.id == id)
            .ok_or(SelectionError::MissingModel)?;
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
    #[error("The selected model is missing. Retry discovery or choose a different model.")]
    MissingModel,
    #[error("The selected model does not offer this effort.")]
    InvalidEffort,
}

#[cfg(test)]
mod tests;
