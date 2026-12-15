use super::*;
use crate::models::AgentProvider;

fn fixture(root: &std::path::Path) -> AppState {
    let context =
        crate::harness::HarnessContext::resolved(root.join("mcp.sock"), root.to_owned()).unwrap();
    let mut app = AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context);
    app.default_harness = AgentProvider::Pi;
    app.initialize_read_context();
    app.project_deletion_in_progress = true;
    app
}

#[test]
fn delayed_operation_publication_cannot_reopen_project_admission() {
    let root = tempfile::tempdir().unwrap();
    let app = fixture(root.path());
    let initial = app.read_context.load_full().unwrap();
    assert!(!initial.deleting_project);
    let mut publish = Some(|| app.publish_read_metadata_only());
    app.update_read_context(|previous| {
        let candidate = app.read_operations_from(previous);
        if let Some(publish) = publish.take() {
            publish();
            assert!(app.read_context.load_full().unwrap().deleting_project);
        }
        candidate
    });
    assert!(app.read_context.load_full().unwrap().deleting_project);
    assert!(!initial.deleting_project);
}

#[test]
fn delayed_metadata_publication_preserves_newer_harness_settings() {
    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    app.default_harness = AgentProvider::Codex;
    let mut save = Some(|| app.publish_read_cold_harness_settings());
    app.update_read_context(|previous| {
        let candidate = app.read_metadata_from(previous);
        if let Some(save) = save.take() {
            save();
            let current = app.read_context.load_full().unwrap();
            assert_eq!(
                current.bootstrap.settings.default_harness,
                app.default_harness
            );
        }
        candidate
    });
    let current = app.read_context.load_full().unwrap();
    assert!(current.deleting_project);
    assert_eq!(
        current.bootstrap.settings.default_harness,
        app.default_harness
    );
}
