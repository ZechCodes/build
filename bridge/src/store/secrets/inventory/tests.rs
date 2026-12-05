use crate::secrets::GrantScope;
use crate::store::Store;

#[test]
fn project_inventory_includes_canonical_project_grant() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids VALUES ('project:fixture','fixture-project')",
            [],
        )
        .unwrap();
    let mut record = super::super::tests::record(
        "device_user",
        GrantScope::Project {
            project_id: "fixture-project".into(),
        },
    );
    record.context.device_id = "fixture-device".into();
    store.writer().secrets_stage(&record).unwrap();
    let page = store
        .writer()
        .secret_inventory_page("fixture-device", "fixture-project", 1)
        .unwrap();
    assert_eq!(page.secrets, [record.context.id]);
}
