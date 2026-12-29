//! Convert Pi's private model and auth replies to Build's shared catalog.

use std::collections::{BTreeMap, HashMap};

use serde::Deserialize;
use serde_json::Value;

use crate::harness::dynamic_catalog::{
    Auth, Availability, Discovery, DynamicCatalog, DynamicHarness, DynamicModel, DynamicModelId,
    DynamicOffer, DynamicProvider, SelectionError,
};

use super::Error;

pub struct Catalog(DynamicCatalog);

impl Catalog {
    pub fn from_native(
        data: Value,
        auth: impl IntoIterator<Item = (String, Auth)>,
    ) -> Result<Self, Error> {
        let auth: HashMap<_, _> = auth.into_iter().collect();
        let mut providers = BTreeMap::new();
        let mut dropped_models = 0;
        for row in model_rows(&data)? {
            let Some(model) = Model::read(row) else {
                dropped_models += 1;
                continue;
            };
            let provider = providers
                .entry(model.provider.clone())
                .or_insert_with(|| provider(&model.provider, &auth));
            provider.models.push(model.into_catalog_row());
        }
        let offer = DynamicOffer {
            id: DynamicHarness::PiRpc,
            label: String::new(),
            discovery: Discovery::Ready,
            // get_available_models lists usable models. Signed-out or
            // still-loading models may be missing from that reading.
            complete: Some(false),
            dropped_models,
            providers: providers.into_values().collect(),
        };
        let mut catalog = DynamicCatalog::default();
        catalog.replace(offer.sanitized());
        Ok(Self(catalog))
    }

    pub fn offer(&self) -> &DynamicOffer {
        self.0
            .offer(DynamicHarness::PiRpc)
            .expect("one private offer")
    }

    pub fn validate_selection(
        &self,
        model: &str,
        thinking: Option<&str>,
    ) -> Result<&DynamicModel, SelectionError> {
        self.0
            .validate_selection(DynamicHarness::PiRpc, model, thinking)
    }
}

fn provider(id: &str, auth: &HashMap<String, Auth>) -> DynamicProvider {
    DynamicProvider {
        id: id.to_owned(),
        label: id.to_owned(),
        availability: Availability::Available,
        auth: auth.get(id).copied().unwrap_or(Auth::Unknown),
        models: Vec::new(),
    }
}

pub(super) fn model_rows(data: &Value) -> Result<&[Value], Error> {
    data.get("models")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or(Error::Unsupported)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    provider: String,
    id: String,
    name: String,
    context_window: Option<u64>,
    reasoning: bool,
    #[serde(default)]
    thinking_level_map: HashMap<String, Option<String>>,
}

impl Model {
    fn read(row: &Value) -> Option<Self> {
        let model: Self = Self::deserialize(row).ok()?;
        let id = format!("{}/{}", model.provider, model.id);
        let parsed = DynamicModelId::parse(&id)?;
        (parsed.provider == model.provider).then_some(model)
    }

    fn into_catalog_row(self) -> DynamicModel {
        let efforts = self.efforts();
        DynamicModel {
            id: format!("{}/{}", self.provider, self.id),
            label: self.name,
            context_window: self.context_window,
            efforts,
        }
    }

    fn efforts(&self) -> Vec<String> {
        if !self.reasoning {
            return Vec::new();
        }
        // Pi 1.x exposes optional extra levels only when explicitly mapped
        // and drops any level mapped to null. No set_model probe is needed.
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
            .into_iter()
            .filter(|level| match self.thinking_level_map.get(*level) {
                Some(mapping) => mapping.is_some(),
                None => !matches!(*level, "xhigh" | "max"),
            })
            .map(str::to_owned)
            .collect()
    }
}

pub(super) fn providers(data: &Value) -> Result<Vec<String>, Error> {
    let mut ids: Vec<_> = model_rows(data)?
        .iter()
        .filter_map(Model::read)
        .map(|model| model.provider)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

pub(super) fn allows_thinking(
    data: &Value,
    id: &DynamicModelId<'_>,
    level: &str,
) -> Result<bool, Error> {
    Ok(model_rows(data)?
        .iter()
        .filter_map(Model::read)
        .any(|model| {
            model.provider == id.provider
                && model.id == id.model
                && (model.efforts().iter().any(|effort| effort == level)
                    || (!model.reasoning && level == "off"))
        }))
}

pub(super) fn auth(data: &[u8], success: bool, expected_provider: &str) -> Auth {
    let Ok(status) = serde_json::from_slice::<AuthStatus>(data) else {
        return Auth::Unknown;
    };
    if status.provider != expected_provider {
        return Auth::Unknown;
    }
    match (success, status.status.as_str(), status.reason.as_deref()) {
        (true, "ready", _) => Auth::SignedIn,
        (false, "not_ready", Some("credentials_not_configured" | "credentials_expired")) => {
            Auth::SignedOut
        }
        _ => Auth::Unknown,
    }
}

#[derive(Deserialize)]
struct AuthStatus {
    provider: String,
    status: String,
    reason: Option<String>,
}
