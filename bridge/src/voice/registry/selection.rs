use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio::sync::watch;
use uuid::{Uuid, Variant, Version};

use super::registrations::valid_id;
use crate::voice::{config::Adapter, endpoint::Endpoint};

#[derive(Debug)]
pub struct InvalidVoiceDestination;

/// The pair is either absent, or both fields are present and canonical.
#[derive(Debug)]
pub struct VoiceDestination {
    pub(super) id: String,
    pub(super) binding: Uuid,
}

impl VoiceDestination {
    pub fn parse(
        service_id: Option<&Value>,
        binding: Option<&Value>,
    ) -> Result<Option<Self>, InvalidVoiceDestination> {
        if service_id.is_none() && binding.is_none() {
            return Ok(None);
        }
        let id = service_id
            .and_then(Value::as_str)
            .filter(|id| valid_id(id))
            .ok_or(InvalidVoiceDestination)?;
        let raw = binding
            .and_then(Value::as_str)
            .ok_or(InvalidVoiceDestination)?;
        let binding = Uuid::parse_str(raw).map_err(|_| InvalidVoiceDestination)?;
        if binding.get_version() != Some(Version::Random)
            || binding.get_variant() != Variant::RFC4122
            || binding.hyphenated().to_string() != raw
        {
            return Err(InvalidVoiceDestination);
        }
        Ok(Some(Self {
            id: id.into(),
            binding,
        }))
    }

    pub(crate) fn debug_consent(
        destination: Option<&Self>,
        local_debug: Option<&Value>,
    ) -> Result<bool, InvalidVoiceDestination> {
        match (destination, local_debug) {
            (_, None) => Ok(false),
            (Some(_), Some(Value::Bool(true))) => Ok(true),
            _ => Err(InvalidVoiceDestination),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VoiceRefusal {
    ServiceGone,
    DestinationChanged,
}

impl VoiceRefusal {
    pub const fn code(self) -> &'static str {
        match self {
            Self::ServiceGone => "service_gone",
            Self::DestinationChanged => "destination_changed",
        }
    }
}

pub(super) struct Generation {
    gate: Mutex<()>,
    reason: watch::Sender<Option<VoiceRefusal>>,
}

impl Generation {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self {
            gate: Mutex::new(()),
            reason: watch::Sender::new(None),
        })
    }

    pub(super) fn invalidate(&self, refusal: VoiceRefusal) {
        let _gate = self.gate.lock().unwrap();
        self.reason.send_replace(Some(refusal));
    }
}

/// A service as admitted by a particular greeting, peer proof, or ticket.
/// Only this generation can use the endpoint pinned inside the selection.
#[derive(Clone)]
pub struct VoiceSelection {
    pub(super) id: String,
    pub(super) generation: Arc<Generation>,
    pub(in crate::voice) endpoint: Endpoint,
    pub(in crate::voice) adapter: Adapter,
    pub(in crate::voice) explicit: bool,
}

impl VoiceSelection {
    pub fn ensure_current(&self) -> Result<(), VoiceRefusal> {
        match *self.generation.reason.borrow() {
            Some(refusal) => Err(refusal),
            None => Ok(()),
        }
    }

    /// Serialize the final admission mutation with invalidation. This callback
    /// must not await or take the registry snapshot lock.
    pub fn while_current<T>(&self, admit: impl FnOnce() -> T) -> Result<T, VoiceRefusal> {
        let _gate = self.generation.gate.lock().unwrap();
        self.ensure_current()?;
        Ok(admit())
    }

    pub fn same_generation(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.generation, &other.generation)
    }

    pub async fn invalidated(&self) -> VoiceRefusal {
        let mut reason = self.generation.reason.subscribe();
        let refusal = *reason
            .wait_for(Option::is_some)
            .await
            .expect("generation still owns its sender");
        refusal.expect("invalidated generation has a reason")
    }
}
