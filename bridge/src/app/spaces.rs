//! The account is established by the approving issuer, never by an RPC field.
//! Re-pairing starts a new daemon with a new identity and a separate key slot.
use super::{AppState, DeferredWork, VerbReply};
use crate::api::v1::{
    answer,
    spaces::{Install, KeyReply},
    Answer,
};
use crate::api::ApiError;
use crate::execution::CallContext;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::sync::{Arc, OnceLock};
use zeroize::Zeroizing;

pub(super) struct SpaceOwner {
    issuer: String,
    device: String,
    account: OnceLock<String>,
}

pub(super) fn validate_id(id: &str) -> Result<(), String> {
    if id == "default" || uuid::Uuid::parse_str(id).is_ok_and(|value| value.to_string() == id) {
        Ok(())
    } else {
        Err("Invalid space id.".into())
    }
}

pub(super) fn requested_space(project: &serde_json::Value) -> Result<String, String> {
    let Some(value) = project.get("space_id") else {
        return Ok("default".into());
    };
    let id = value.as_str().ok_or("Invalid space id.")?;
    validate_id(id)?;
    Ok(id.into())
}

fn proposed_key(install: Install, owner: &str) -> Result<Zeroizing<[u8; 32]>, ApiError> {
    if install.account_id != owner {
        return Err(ApiError::unavailable("Account changed."));
    }
    let bad = || ApiError::invalid_params("Invalid space key.");
    if install.key.len() != 44 {
        return Err(bad());
    }
    let mut key = Zeroizing::new([0; 32]);
    let size = STANDARD
        .decode_slice(install.key, &mut key[..])
        .map_err(|_| bad())?;
    if size != 32 {
        return Err(bad());
    }
    Ok(key)
}

impl AppState {
    /// A temporary issuer outage must neither block startup nor grant access.
    pub fn with_space_owner(mut self, issuer: &str, device: &str) -> Self {
        let owner = Arc::new(SpaceOwner {
            issuer: issuer.trim_end_matches('/').into(),
            device: device.into(),
            account: OnceLock::new(),
        });
        self.space_owner = Some(owner.clone());
        tokio::spawn(async move {
            let client = crate::pairing::status_client();
            loop {
                if let Ok(status) =
                    crate::pairing::fetch_status(&client, &owner.issuer, &owner.device).await
                {
                    if status.approved {
                        if let Some(id) = status
                            .owner_user_id
                            .and_then(|v| uuid::Uuid::parse_str(&v).ok())
                        {
                            let _ = owner.account.set(id.to_string());
                        }
                    }
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            }
        });
        self
    }

    pub(super) fn space_account(&self) -> Option<String> {
        self.space_owner.as_ref()?.account.get().cloned()
    }

    pub(crate) fn space_key(
        &self,
        caller: &CallContext,
        install: Option<Install>,
    ) -> Result<Answer<KeyReply>, ApiError> {
        let unavailable = || ApiError::unavailable("Space key unavailable.");
        let owner = self.space_owner.clone().ok_or_else(unavailable)?;
        if !caller.is_verified_device(&owner.device) || !caller.execution_is_live() {
            return Err(unavailable());
        }
        let account = self.space_account().ok_or_else(unavailable)?;
        if caller.http_account().is_some_and(|id| id != account) {
            return Err(unavailable());
        }
        let root = self.secret_state_root.clone().ok_or_else(unavailable)?;
        // Startup validated the vault directory and all exportable trees.
        self.secret_service().ok_or_else(unavailable)?;
        let proposed = install
            .map(|params| proposed_key(params, &account))
            .transpose()?;
        let caller = caller.clone();
        answer(Ok(VerbReply::deferred(DeferredWork::External(Box::new(
            move || {
                if !caller.execution_is_live() {
                    return Err("unauthorized".into());
                }
                let key = crate::secrets::vault::space_key(
                    &root,
                    &owner.issuer,
                    &account,
                    &owner.device,
                    proposed.as_deref(),
                )
                .map_err(|_| "Space key unavailable.".to_owned())?;
                serde_json::to_value(KeyReply {
                    account_id: account,
                    key: key.map(|bytes| STANDARD.encode(&bytes[..])),
                })
                .map_err(|_| "Space key unavailable.".to_owned())
            },
        )))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spaces_refuse_wrong_owner_and_bad_key_lengths() {
        let make = |count| Install {
            account_id: "a".into(),
            key: STANDARD.encode(vec![1; count]),
        };
        assert!(proposed_key(make(32), "a").is_ok());
        assert!(proposed_key(make(32), "b").is_err());
        for len in [0, 31, 33, 36] {
            assert!(proposed_key(make(len), "a").is_err());
        }
    }
}

#[cfg(test)]
impl AppState {
    pub(super) fn test_space_owner(&mut self, device: &str, account: &str) {
        self.space_owner = Some(Arc::new(SpaceOwner {
            device: device.to_owned(),
            issuer: "https://account.example".into(),
            account: OnceLock::from(account.to_string()),
        }));
    }
}
