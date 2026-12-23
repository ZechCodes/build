//! A snooze shows on the owner's row, so a layout without it is stale.
use super::*;

#[test]
fn incremental_owner_layout_rejects_a_changed_snooze() {
    let (_tmp, mut app, _) = ownership_fixture(4, false);
    add_tip_agents(&mut app, 1);
    seed_clocks(&mut app);
    app.initialize_snapshot_projection();
    fast_owner(&app, "run-00");
    let run = app.runs.get_mut("run-01").unwrap();
    run.agents.iter_mut().next().unwrap().snooze = Some(crate::snooze::Snooze { until: None });
    assert_fallback(&app);
}
