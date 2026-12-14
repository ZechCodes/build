//! The operations a mounted bridge lists in its HTTP opening.

use serde_json::{json, Value};

const OPTIONAL_OPERATIONS: &str =
    include_str!("../../../../../fixtures/api/http/optional-operations.json");

/// Asserts an opening lists exactly the manifest operations this bridge
/// advertises, in manifest order. The ones it withholds must be among the
/// `bridge_withheld` operations the SPA and desktop clients treat as optional.
/// Since 3.55.0 webhooks are on and the opening lists all 182; a 3.54.0
/// bridge withheld exactly those four, leaving 178.
pub(crate) fn assert_advertised_operations(operation_ids: &Value) {
    let manifest = super::super::super::routes::manifest();
    let (expected, omitted): (Vec<_>, Vec<_>) = manifest.operations.iter().partition(|operation| {
        !crate::api::UNADVERTISED_CAPABILITIES.contains(&operation.method.as_str())
    });
    let ids = |operations: Vec<&crate::http::routes::ResourceOperation>| {
        operations
            .into_iter()
            .map(|operation| operation.operation_id.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(*operation_ids, json!(ids(expected)));
    let optional: Value = serde_json::from_str(OPTIONAL_OPERATIONS).unwrap();
    let withheld: Vec<String> =
        serde_json::from_value(optional["bridge_withheld"].clone()).unwrap();
    let omitted = ids(omitted);
    assert!(
        omitted.iter().all(|id| withheld.contains(id)),
        "{omitted:?}"
    );
    assert!(omitted.is_empty(), "{omitted:?}");
    assert_eq!(operation_ids.as_array().unwrap().len(), 182);
    assert_eq!(manifest.operations.len(), 182);
}
