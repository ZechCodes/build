//! An in-memory hosted device API with injectable lost replies.

use std::collections::BTreeMap;
use std::sync::Mutex;

use crate::http::hosted::webhook_device::*;

#[derive(Default)]
pub(super) struct FakeState {
    pub epoch: u64,
    pub keys: Vec<HostedKey>,
    pub published: Vec<KeyPublication>,
    /// registration_key → (hook id, fields)
    pub hooks: BTreeMap<String, (String, NewHostedHook)>,
    pub credential_versions: BTreeMap<String, u64>,
    pub pending: BTreeMap<String, u64>,
    pub deleted: Vec<String>,
    pub operations: BTreeMap<String, String>,
    /// operation id → (hook id, expected pending, first reply), as hosted
    /// replays a known deletion before it looks at anything else.
    pub deletions: BTreeMap<String, (String, u64, Deletion)>,
    pub delete_calls: Vec<(String, u64, String)>,
    pub lose_next_delete: bool,
    /// Runs inside the next registration, after the hosted side committed
    /// it and before its reply reaches the bridge.
    pub during_register: Option<Box<dyn FnOnce() + Send>>,
    pub during_delete: Option<Box<dyn FnOnce() + Send>>,
    /// Runs inside the next key publication, after the hosted side committed
    /// it and before its reply reaches the bridge.
    pub during_publish: Option<Box<dyn FnOnce() + Send>>,
    pub register_calls: usize,
    pub lose_next_publish: bool,
    pub lose_next_register: bool,
    pub lose_next_rotate: bool,
    pub unavailable: bool,
    /// What the hosted list routes return, and the last query each saw.
    pub listed_hooks: Vec<HostedHook>,
    pub listed_calls: Vec<HostedCall>,
    pub hooks_query: Option<(Option<String>, Option<String>, u32)>,
}

pub(super) struct FakeHosted {
    pub state: Mutex<FakeState>,
}

impl FakeHosted {
    pub fn new(epoch: u64) -> Self {
        Self {
            state: Mutex::new(FakeState {
                epoch,
                ..FakeState::default()
            }),
        }
    }

    pub fn with<T>(&self, f: impl FnOnce(&mut FakeState) -> T) -> T {
        f(&mut self.state.lock().unwrap())
    }

    fn secret(value: &str) -> Option<OneTimeSecret> {
        serde_json::from_value(serde_json::json!(value)).ok()
    }
}

fn lost(flag: &mut bool) -> Result<(), DeviceFailure> {
    if std::mem::take(flag) {
        return Err(DeviceFailure::Unavailable);
    }
    Ok(())
}

impl WebhookDeviceApi for FakeHosted {
    async fn recipient_keys(&self) -> Result<RecipientKeys, DeviceFailure> {
        self.with(|s| {
            if s.unavailable {
                return Err(DeviceFailure::Unavailable);
            }
            Ok(RecipientKeys {
                device_epoch: s.epoch,
                keys: s.keys.clone(),
            })
        })
    }

    async fn publish_key(&self, key: &KeyPublication) -> Result<HostedKey, DeviceFailure> {
        self.with(|s| {
            if let Some(existing) = s
                .published
                .iter()
                .find(|k| k.key_version == key.key_version)
            {
                if existing != key {
                    return Err(DeviceFailure::Conflict);
                }
            } else {
                s.published.push(key.clone());
                s.keys.push(HostedKey {
                    key_version: key.key_version,
                    device_epoch: key.device_epoch,
                    state: "active".into(),
                    registered_at_ms: key.created_at_ms,
                    retired_at_ms: None,
                });
            }
            if let Some(interleaved) = s.during_publish.take() {
                interleaved();
            }
            lost(&mut s.lose_next_publish)?;
            Ok(s.keys.last().cloned().unwrap())
        })
    }

    async fn register(&self, hook: &NewHostedHook) -> Result<Registration, DeviceFailure> {
        self.with(|s| {
            s.register_calls += 1;
            if s.unavailable {
                return Err(DeviceFailure::Unavailable);
            }
            let created = !s.hooks.contains_key(&hook.registration_key);
            if created {
                let hook_id = format!("hk_{}", s.hooks.len() + 1);
                s.credential_versions.insert(hook_id.clone(), 1);
                s.hooks
                    .insert(hook.registration_key.clone(), (hook_id, hook.clone()));
            }
            let (hook_id, fields) = s.hooks[&hook.registration_key].clone();
            if &fields != hook || s.deleted.contains(&hook_id) {
                return Err(DeviceFailure::Conflict);
            }
            if let Some(interleaved) = s.during_register.take() {
                interleaved();
            }
            lost(&mut s.lose_next_register)?;
            Ok(Registration { hook_id })
        })
    }

    async fn rotate(
        &self,
        hook_id: &str,
        _mode: RotationMode,
        operation_id: &str,
    ) -> Result<Rotation, DeviceFailure> {
        self.with(|s| {
            let replayed = s.operations.contains_key(operation_id);
            if !replayed {
                s.operations.insert(operation_id.into(), hook_id.into());
                *s.credential_versions
                    .get_mut(hook_id)
                    .ok_or(DeviceFailure::NotFound)? += 1;
            }
            lost(&mut s.lose_next_rotate)?;
            let version = s.credential_versions[hook_id];
            Ok(Rotation {
                hook_id: hook_id.into(),
                key_version: version,
                rotated_at_ms: 5_000 + version,
                previous_valid_until_ms: None,
                secret: if replayed {
                    None
                } else {
                    Self::secret(&format!("whsec_v{version}"))
                },
                replayed,
            })
        })
    }

    async fn delete(
        &self,
        hook_id: &str,
        expected_pending: u64,
        operation_id: &str,
    ) -> Result<Deletion, DeviceFailure> {
        self.with(|s| {
            s.delete_calls
                .push((hook_id.into(), expected_pending, operation_id.into()));
            if s.unavailable {
                return Err(DeviceFailure::Unavailable);
            }
            if let Some((hook, expected, first)) = s.deletions.get(operation_id).cloned() {
                if hook != hook_id || expected != expected_pending {
                    return Err(DeviceFailure::Conflict);
                }
                lost(&mut s.lose_next_delete)?;
                return Ok(Deletion {
                    replayed: true,
                    ..first
                });
            }
            if s.deleted.iter().any(|deleted| deleted == hook_id) {
                return Err(DeviceFailure::NotFound);
            }
            let pending = s.pending.get(hook_id).copied().unwrap_or(0);
            if pending != expected_pending {
                return Err(DeviceFailure::PendingChanged(pending));
            }
            s.operations.insert(operation_id.into(), hook_id.into());
            s.deleted.push(hook_id.into());
            if let Some(interleaved) = s.during_delete.take() {
                interleaved();
            }
            let first = Deletion {
                hook_id: hook_id.into(),
                cancelled: pending,
                deleted_at_ms: 7_000,
                replayed: false,
            };
            s.deletions.insert(
                operation_id.into(),
                (hook_id.into(), expected_pending, first.clone()),
            );
            lost(&mut s.lose_next_delete)?;
            Ok(first)
        })
    }

    async fn list_hooks(
        &self,
        project_id: Option<&str>,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<HookPage, DeviceFailure> {
        self.with(|s| {
            s.hooks_query = Some((project_id.map(Into::into), cursor.map(Into::into), limit));
            if s.unavailable {
                return Err(DeviceFailure::Unavailable);
            }
            Ok(HookPage {
                hooks: s.listed_hooks.clone(),
                // The page after `next-hooks` is the last, so callers that
                // page to the end stop.
                next_cursor: (cursor != Some("next-hooks")).then(|| "next-hooks".into()),
            })
        })
    }

    async fn list_calls(
        &self,
        _hook_id: &str,
        _cursor: Option<&str>,
        _limit: u32,
    ) -> Result<CallPage, DeviceFailure> {
        self.with(|s| {
            if s.unavailable {
                return Err(DeviceFailure::Unavailable);
            }
            Ok(CallPage {
                calls: s.listed_calls.clone(),
                next_cursor: None,
            })
        })
    }
}
