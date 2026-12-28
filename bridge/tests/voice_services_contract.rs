//! Milestone 1 examples shared with spa/test/voiceServicesContract.test.js.
//! Check the links between fixtures before there is a registry to run them against.
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::Path;

fn fixture(file: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../fixtures/api/voice")
        .join(file);
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_slice(&bytes).unwrap()
}

#[test]
fn registered_endpoints_are_selected_by_id_and_binding_only() {
    let registrations = fixture("registrations.json");
    let contract = fixture("services.json");
    let rows = contract["list"]["result"]["services"].as_array().unwrap();
    let mut ids = BTreeSet::new();
    let mut bindings = BTreeSet::new();
    for row in rows {
        let id = row["id"].as_str().unwrap();
        assert!(ids.insert(id));
        assert!(bindings.insert(row["binding"].as_str().unwrap()));
        let file = &registrations["valid"][id];
        let label = if id == "legacy" { "model" } else { "name" };
        assert_eq!(row["name"], file[label]);
        assert_eq!(row["adapter"], "edgeinstant");
        assert_eq!(row["adapter"], file["adapter"]);
        assert_eq!(
            row["transport_kind"],
            if file.get("port").is_some() {
                "port"
            } else {
                "socket"
            }
        );
        assert!(row.get("port").is_none() && row.get("socket").is_none());
    }
    assert_eq!(ids.len(), registrations["valid"].as_object().unwrap().len());
    for transport in ["ticket", "proof"] {
        let start = &contract["start"][transport];
        let selected = rows
            .iter()
            .find(|row| row["id"] == start["service_id"])
            .unwrap();
        assert_ne!(selected["id"], "legacy");
        assert_eq!(selected["binding"], start["binding"]);
    }
}
