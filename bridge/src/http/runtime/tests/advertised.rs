//! The operations a mounted bridge lists in its HTTP opening.

use serde_json::{json, Value};

const OPTIONAL_OPERATIONS: &str =
    include_str!("../../../../../fixtures/api/http/optional-operations.json");

/// Asserts an opening lists exactly the manifest operations this bridge
/// advertises, in manifest order. The ones it withholds must be among the
/// `bridge_withheld` operations the SPA and desktop clients treat as optional.
/// These test openings omit the scoped voice service operation. A fixture
/// without a v2 handler also omits the v2 operations.
pub(crate) fn assert_advertised_operations(operation_ids: &Value, expects_v2: bool) {
    let manifest = super::super::super::routes::manifest();
    let (expected, omitted): (Vec<_>, Vec<_>) = manifest.operations.iter().partition(|operation| {
        !crate::api::UNADVERTISED_CAPABILITIES.contains(&operation.method.as_str())
            && operation.method != crate::api::v1::voice_services::METHOD
    });
    let ids = |operations: Vec<&crate::http::routes::ResourceOperation>| {
        operations
            .into_iter()
            .map(|operation| operation.operation_id.clone())
            .collect::<Vec<_>>()
    };
    let mut mounted = ids(expected);
    if expects_v2 {
        mounted.extend(crate::api::v2::operations().map(|operation| operation.id.to_owned()));
    }
    assert_eq!(*operation_ids, json!(mounted));
    let optional: Value = serde_json::from_str(OPTIONAL_OPERATIONS).unwrap();
    let withheld: Vec<String> =
        serde_json::from_value(optional["bridge_withheld"].clone()).unwrap();
    let omitted = ids(omitted);
    assert!(
        omitted.iter().all(|id| withheld.contains(id)),
        "{omitted:?}"
    );
    assert_eq!(omitted, [crate::api::v1::voice_services::OPERATION_ID]);
    let expected_count = if expects_v2 { 238 } else { 234 };
    assert_eq!(operation_ids.as_array().unwrap().len(), expected_count);
    assert_eq!(manifest.operations.len(), 235);
    assert_eq!(
        manifest.operations.len() + crate::api::v2::operations().count(),
        239
    );
}
