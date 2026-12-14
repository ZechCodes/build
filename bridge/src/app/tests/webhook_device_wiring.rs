//! The daemon's hook controls (#1519): only a paired device with a task
//! store manages hooks, and their keys and pinned scripts live in an
//! owner-only directory under the state root.

use std::os::unix::fs::PermissionsExt;

use super::project_coordinator::{a_state_root, booted};

const ISSUER: &str = "https://build.example";
const DEVICE: &str = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

fn paired() -> crate::identity::StoredIdentity {
    let mut identity = crate::identity::generate("webhook wiring test");
    identity.device_id = DEVICE.into();
    identity.approved = true;
    identity.approved_by = Some(ISSUER.into());
    identity
}

#[test]
fn a_paired_device_manages_its_own_hooks_from_a_private_directory() {
    let (_tmp, root) = a_state_root();

    let state = booted(&root).with_device_webhooks(Some(&paired()), ISSUER, &root);

    let settings = state.webhook_settings.as_deref().expect("hook controls");
    assert_eq!(settings.device_id(), DEVICE);
    let mode = std::fs::metadata(root.join("webhooks"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o700);
}

#[test]
fn an_unpaired_device_has_no_hook_controls() {
    let (_tmp, root) = a_state_root();
    let mut unapproved = paired();
    unapproved.approved = false;

    for stored in [None, Some(&unapproved)] {
        let state = booted(&root).with_device_webhooks(stored, ISSUER, &root);
        assert!(state.webhook_settings.is_none());
    }
}
