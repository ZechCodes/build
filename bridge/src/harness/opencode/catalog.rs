use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::Value;

use crate::harness::dynamic_catalog::{
    Auth, Availability, Discovery, DynamicCatalog, DynamicHarness, DynamicModel, DynamicModelId,
    DynamicOffer, DynamicProvider, SelectionError,
};

use super::Error;

/// A settled initial snapshot. OpenCode v2 providers can still add models
/// asynchronously. Absence from this private result never proves removal.
pub struct Catalog(DynamicCatalog);

impl Catalog {
    pub fn initial_offer(&self) -> &DynamicOffer {
        self.0
            .offer(DynamicHarness::OpenCode)
            .expect("one OpenCode observation")
    }

    pub fn validate_selection(
        &self,
        id: &str,
        variant: Option<&str>,
    ) -> Result<&DynamicModel, SelectionError> {
        if DynamicModelId::parse(id).is_some_and(|parsed| {
            self.initial_offer().providers.iter().any(|provider| {
                provider.id == parsed.provider
                    && provider.availability == Availability::Unknown
                    && provider.auth != Auth::SignedOut
            })
        }) {
            return Err(SelectionError::IncompleteCatalog);
        }
        self.0
            .validate_selection(DynamicHarness::OpenCode, id, variant)
            .map_err(|error| match error {
                SelectionError::MissingModel => SelectionError::IncompleteCatalog,
                other => other,
            })
    }
}

#[derive(Deserialize)]
struct Model {
    id: String,
    #[serde(rename = "providerID")]
    provider_id: String,
    name: String,
    enabled: bool,
    limit: Limit,
    variants: Vec<Variant>,
}

#[derive(Deserialize)]
struct Limit {
    context: Option<u64>,
}

#[derive(Deserialize)]
struct Variant {
    id: String,
}

#[derive(Deserialize)]
struct Provider {
    id: String,
    name: String,
    #[serde(rename = "integrationID")]
    integration_id: Option<String>,
    activation: Option<String>,
}

#[derive(Deserialize)]
struct Integration {
    id: String,
    methods: Vec<Method>,
    connections: Vec<Connection>,
}

#[derive(Deserialize)]
struct Method {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct Connection {
    status: Option<ConnectionStatus>,
}

#[derive(Deserialize)]
struct ConnectionStatus {
    status: String,
}

impl Integration {
    fn auth(&self) -> Auth {
        if self.connections.iter().any(|item| item.status.is_none()) {
            return Auth::SignedIn;
        }
        if self.connections.iter().any(|item| {
            item.status
                .as_ref()
                .is_some_and(|status| status.status == "needs_auth")
        }) || self.methods.iter().any(|method| {
            matches!(
                method.kind.as_str(),
                "oauth" | "key" | "external" | "env" | "command"
            )
        }) {
            return Auth::SignedOut;
        }
        Auth::Unknown
    }
}

pub(super) fn observation(
    models: Value,
    providers: Value,
    integrations: Value,
) -> Result<Catalog, Error> {
    let integrations: Vec<Integration> =
        serde_json::from_value(integrations).map_err(|_| Error::Request)?;
    let auth: BTreeMap<_, _> = integrations
        .into_iter()
        .map(|row| {
            let auth = row.auth();
            (row.id, auth)
        })
        .collect();
    let providers: Vec<Provider> = serde_json::from_value(providers).map_err(|_| Error::Request)?;
    let mut rows: BTreeMap<String, DynamicProvider> = BTreeMap::new();
    for row in providers {
        let provider = DynamicProvider {
            id: row.id.clone(),
            label: row.name,
            availability: Availability::Unknown,
            auth: row
                .integration_id
                .as_ref()
                .and_then(|id| auth.get(id))
                .copied()
                .unwrap_or(Auth::Unknown),
            models: Vec::new(),
        };
        let provider = rows.entry(row.id).or_insert(provider);
        if row.activation.as_deref() == Some("disabled") {
            provider.availability = Availability::Unavailable;
        }
    }

    let models: Vec<Model> = serde_json::from_value(models).map_err(|_| Error::Request)?;
    for row in models.into_iter().filter(|row| row.enabled) {
        let provider = rows
            .entry(row.provider_id.clone())
            .or_insert_with(|| DynamicProvider {
                id: row.provider_id.clone(),
                label: row.provider_id.clone(),
                availability: Availability::Unknown,
                auth: Auth::Unknown,
                models: Vec::new(),
            });
        add_model(provider, row);
    }
    let offer = DynamicOffer {
        id: DynamicHarness::OpenCode,
        label: String::new(),
        discovery: Discovery::Ready,
        dropped_models: 0,
        providers: rows.into_values().collect(),
    };
    let mut catalog = DynamicCatalog::default();
    catalog.replace(offer.sanitized());
    Ok(Catalog(catalog))
}

fn add_model(provider: &mut DynamicProvider, row: Model) {
    provider.availability = Availability::Available;
    // The service only lists free models from its hosted provider until
    // there is a connection. Other configured providers may use local
    // settings whose authentication cannot be inferred from this API.
    if provider.id == "opencode" && provider.auth != Auth::SignedIn {
        provider.auth = Auth::NotRequired;
    }
    provider.models.push(DynamicModel {
        id: format!("{}/{}", row.provider_id, row.id),
        label: row.name,
        context_window: row.limit.context,
        efforts: row.variants.into_iter().map(|variant| variant.id).collect(),
    });
}
