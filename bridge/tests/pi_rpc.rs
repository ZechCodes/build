#![cfg(any(target_os = "linux", target_os = "macos"))]

use build_bridge::harness::pi_rpc::{Catalog, Error, PiBinary};
use serde_json::json;

#[test]
fn private_catalog_preserves_exact_ids_and_model_specific_thinking() {
    let catalog = Catalog::from_native(
        json!({"models": [
            {"provider": "mock", "id": "org/mock:model", "name": "Reasoning",
             "contextWindow": 24000, "reasoning": true,
             "thinkingLevelMap": {"medium": null, "xhigh": "maximum"},
             "apiKey": "synthetic-private-value", "headers": {"Authorization": "synthetic-private-value"}},
            {"provider": "mock", "id": "fast", "name": "Fast", "reasoning": false},
            {"provider": "mock", "id": "../bad", "name": "Invalid", "reasoning": false}
        ]}),
        [("mock".to_owned(), build_bridge::harness::dynamic_catalog::Auth::SignedIn)],
    ).unwrap();
    assert_eq!(catalog.offer().dropped_models, 1);
    assert_eq!(
        catalog
            .validate_selection("mock/org/mock:model", Some("xhigh"))
            .unwrap()
            .efforts,
        ["off", "minimal", "low", "high", "xhigh"]
    );
    let fast = catalog.validate_selection("mock/fast", None).unwrap();
    assert!(fast.efforts.is_empty());
    assert!(catalog
        .validate_selection("mock/fast", Some("high"))
        .is_err());
    assert!(!serde_json::to_string(catalog.offer())
        .unwrap()
        .contains("synthetic-private-value"));
}

#[tokio::test]
async fn rejects_a_wrapper_before_execution() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let wrapper = root.path().join("pi");
    std::fs::write(&wrapper, "#!/bin/sh\nprintf '1.4.0\\n'\n").unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(matches!(
        PiBinary::probe(&wrapper).await,
        Err(Error::Unavailable)
    ));
}

#[path = "pi_rpc/live.rs"]
mod live;
