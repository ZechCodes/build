//! Configured compaction intent. These values do not apply a harness setting;
//! session opening and enforcement belong to the harness layer.

use crate::models::AgentProvider;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub const MAX_SAFE_TOKENS: u64 = 9_007_199_254_740_991;

pub fn validate_tokens(tokens: u64) -> Result<u64, String> {
    if (1..=MAX_SAFE_TOKENS).contains(&tokens) {
        Ok(tokens)
    } else {
        Err("compaction threshold must be a positive safe integer of tokens".into())
    }
}

pub fn parse_tokens(value: &Value) -> Result<u64, String> {
    validate_tokens(
        value
            .as_u64()
            .ok_or("compaction threshold must be a positive safe integer of tokens")?,
    )
}

pub const HARNESS_DEFAULT: &str = "harness_default";

/// One scope's choice for one harness: a Build token threshold, or an
/// explicit deferral to the harness's own automatic compaction. Absence from
/// a map means inherit; that is not a value of this type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompactionThreshold {
    Tokens(u64),
    HarnessDefault,
}

impl CompactionThreshold {
    /// A mutation value: a positive safe integer or `"harness_default"`.
    pub fn parse(value: &Value) -> Result<Self, String> {
        if value.as_str() == Some(HARNESS_DEFAULT) {
            return Ok(Self::HarnessDefault);
        }
        parse_tokens(value)
            .map(Self::Tokens)
            .map_err(|_| "compaction threshold must be a positive safe integer of tokens or \"harness_default\"".into())
    }

    /// Build's token count, never invented for the harness default.
    pub fn tokens(self) -> Option<u64> {
        match self {
            Self::Tokens(tokens) => Some(tokens),
            Self::HarnessDefault => None,
        }
    }

    /// A safe read representation, including exact legacy values that cannot
    /// be represented by a JavaScript number. It is not a mutation shape.
    pub fn read_value(self) -> Value {
        match self {
            Self::Tokens(tokens) if tokens <= MAX_SAFE_TOKENS => json!(tokens),
            Self::Tokens(tokens) => json!({"tokens_decimal": tokens.to_string()}),
            Self::HarnessDefault => json!(HARNESS_DEFAULT),
        }
    }
}

impl Serialize for CompactionThreshold {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.read_value().serialize(serializer)
    }
}

/// The wire mutation shape: validated exactly as [`CompactionThreshold::parse`].
impl<'de> Deserialize<'de> for CompactionThreshold {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::parse(&Value::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

/// A sparse map. Only config loading can retain an integer outside the safe
/// wire range; mutations cannot create one. Disk values remain exact u64s.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CompactionThresholds(BTreeMap<String, CompactionThreshold>);

impl CompactionThresholds {
    pub fn get(&self, provider: AgentProvider) -> Option<CompactionThreshold> {
        self.0.get(provider.wire_id()).copied()
    }

    pub(crate) fn broadcast(threshold: CompactionThreshold) -> Self {
        Self(
            AgentProvider::ALL
                .into_iter()
                .map(|p| (p.wire_id().into(), threshold))
                .collect(),
        )
    }

    /// True when every harness defers to its own behavior at this scope.
    pub(crate) fn all_harness_default(&self) -> bool {
        AgentProvider::ALL
            .into_iter()
            .all(|provider| self.get(provider) == Some(CompactionThreshold::HarnessDefault))
    }

    /// The numeric map and the sibling harness-default provider list, as
    /// [`Self::stored_values`] writes them.
    pub(crate) fn from_config(value: &Value, harness: Option<&Value>) -> Result<Self, String> {
        let mut thresholds = Self::default();
        if !value.is_null() {
            for (provider, value) in provider_object(value)? {
                if value.is_null() {
                    continue;
                }
                let tokens = value
                    .as_u64()
                    .filter(|tokens| *tokens > 0)
                    .ok_or("stored compaction threshold must be a positive integer")?;
                thresholds
                    .0
                    .insert(provider.clone(), CompactionThreshold::Tokens(tokens));
            }
        }
        if let Some(harness) = harness {
            for provider in harness_providers(harness)? {
                thresholds.0.insert(
                    provider.as_str().unwrap_or_default().to_owned(),
                    CompactionThreshold::HarnessDefault,
                );
            }
        }
        Ok(thresholds)
    }

    pub fn patched(&self, patch: &Value) -> Result<Self, String> {
        let mut next = self.clone();
        for (provider, value) in provider_object(patch)? {
            if value.is_null() {
                next.0.remove(provider);
            } else {
                next.0
                    .insert(provider.clone(), CompactionThreshold::parse(value)?);
            }
        }
        Ok(next)
    }

    /// For the bridge-owned config only, never a new client read field. The
    /// numeric map keeps the shape older bridges load; the harness default
    /// travels beside it so a downgrade inherits instead of refusing to start.
    pub fn stored_values(&self) -> (Value, Value) {
        let numeric = self
            .0
            .iter()
            .filter_map(|(provider, threshold)| Some((provider.clone(), json!(threshold.tokens()?))))
            .collect();
        let harness = self
            .0
            .iter()
            .filter(|(_, threshold)| **threshold == CompactionThreshold::HarnessDefault)
            .map(|(provider, _)| json!(provider))
            .collect();
        (Value::Object(numeric), Value::Array(harness))
    }

    pub fn read_value(&self) -> Value {
        Value::Object(
            self.0
                .iter()
                .map(|(provider, threshold)| (provider.clone(), threshold.read_value()))
                .collect(),
        )
    }
}

fn harness_providers(value: &Value) -> Result<&Vec<Value>, String> {
    let providers = value
        .as_array()
        .ok_or("stored harness-default compaction must be a provider list")?;
    for provider in providers {
        if provider
            .as_str()
            .and_then(AgentProvider::from_wire)
            .is_none()
        {
            return Err(format!("unknown compaction provider: {provider}"));
        }
    }
    Ok(providers)
}

fn provider_object(value: &Value) -> Result<&serde_json::Map<String, Value>, String> {
    let object = value
        .as_object()
        .ok_or("compaction thresholds must be a provider map")?;
    for provider in object.keys() {
        if AgentProvider::from_wire(provider).is_none() {
            return Err(format!("unknown compaction provider: {provider}"));
        }
    }
    Ok(object)
}

/// A mutation has exactly one scope. The patch itself contains only provider
/// keys, so mixing scopes or legacy scalar fields is rejected atomically.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CompactionScope {
    Device,
    Project(String),
    Workspace(String),
}

/// Internal outcome after a confirmed deletion. Retained settings do not
/// turn a completed filesystem deletion into a failed wire response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CompactionCleanup {
    Complete,
    Retained { error: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum CompactionSource {
    Default,
    Device,
    Project(String),
    Workspace(String),
    Conversation(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedCompactionPolicy {
    pub threshold: CompactionThreshold,
    pub source: CompactionSource,
}

impl ResolvedCompactionPolicy {
    pub fn at(tokens: u64, source: CompactionSource) -> Self {
        Self {
            threshold: CompactionThreshold::Tokens(tokens),
            source,
        }
    }

    /// Build's requested token count; `None` defers to the harness.
    pub fn tokens(&self) -> Option<u64> {
        self.threshold.tokens()
    }

    pub fn is_harness_default(&self) -> bool {
        self.threshold == CompactionThreshold::HarnessDefault
    }

    pub fn observation(&self) -> Value {
        match self.threshold {
            CompactionThreshold::HarnessDefault => {
                json!({"tokens": null, "harness_default": true, "source": self.source})
            }
            CompactionThreshold::Tokens(tokens) if tokens <= MAX_SAFE_TOKENS => {
                json!({"tokens": tokens, "source": self.source})
            }
            CompactionThreshold::Tokens(tokens) => {
                json!({"tokens": null, "tokens_decimal": tokens.to_string(),
                    "source": self.source, "reason": "unsupported_representation"})
            }
        }
    }
}

/// Old conversation zeros meant never; the current policy has only positive
/// overrides and inheritance. Normalize at every agent JSON load boundary.
pub(crate) fn deserialize_override<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u64>, D::Error> {
    Ok(Option::<u64>::deserialize(deserializer)?.filter(|tokens| *tokens > 0))
}

impl CompactionScope {
    pub(crate) fn source(&self) -> CompactionSource {
        match self {
            Self::Device => CompactionSource::Device,
            Self::Project(id) => CompactionSource::Project(id.clone()),
            Self::Workspace(id) => CompactionSource::Workspace(id.clone()),
        }
    }
    pub(crate) fn event_address(&self) -> (&'static str, Option<&str>) {
        match self {
            Self::Device => ("device", None),
            Self::Project(id) => ("project", Some(id)),
            Self::Workspace(id) => ("workspace", Some(id)),
        }
    }
}

#[cfg(test)]
mod tests;
