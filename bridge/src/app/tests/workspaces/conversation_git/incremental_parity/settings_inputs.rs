use super::*;
use crate::app::snapshot_projection::work_counts;

#[test]
fn incremental_and_full_publication_render_settings_once() {
    let (_tmp, app) = fixture();
    let (_, incremental) = work_counts::measure(|| app.publish_owner_snapshot_projection("run-00"));
    let settings = app.read_view.load().get_owned("settings.get", "").unwrap();
    let (_, full) = work_counts::measure(|| app.publish_snapshot_projection());

    assert_eq!(
        app.read_view.load().get_owned("settings.get", ""),
        Some(settings)
    );
    assert_eq!(
        (incremental.settings_renders, full.settings_renders),
        (1, 1)
    );
}

#[test]
fn a_changed_setting_forces_fallback_and_replaces_the_accepted_settings() {
    let (_tmp, mut app) = fixture();
    let before = app.read_view.load();
    let original = before.get_owned("settings.get", "").unwrap();
    app.watch_agent_filed_tasks = !app.watch_agent_filed_tasks;
    {
        let _ownership = app.begin_snapshot_ownership();
        assert!(app
            .prepare_incremental_owner_snapshot(
                SnapshotDelta::new(app.read_view.next_version()),
                &before,
                &BTreeSet::from(["run-00".to_owned()]),
            )
            .is_none());
    }
    app.publish_owner_snapshot_projection("run-00");
    let fallback = app.read_view.load().get_owned("settings.get", "").unwrap();
    assert_eq!(
        fallback["watch_agent_filed_tasks"],
        app.watch_agent_filed_tasks
    );
    assert_ne!(original, fallback);
    app.publish_snapshot_projection();
    assert_eq!(
        app.read_view.load().get_owned("settings.get", ""),
        Some(fallback)
    );
    assert_eq!(before.get_owned("settings.get", ""), Some(original));
}
