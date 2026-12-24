//! What makes a save work an open alert out again, and what does not.

use super::*;

const OPEN: usize = 300;

/// Many open alerts, all watching the project agent and one owner under it.
fn crowded() -> (World, Vec<String>) {
    let mut world = World::new();
    world.agent("agent-1", Some("project-1"), AttentionLevel::Messages);
    world.agent("agent-2", Some("agent-1"), AttentionLevel::Muted);
    let task = world.task(by("agent-1"), AttentionLevel::Muted, LevelSetBy::Build);
    let ids = (0..OPEN).map(|number| {
        let id = format!("al-{number:03}");
        let mut new = match number % 2 {
            0 => in_thread("agent-2", by("agent-2"), ask()),
            _ => on_task(&task, by("agent-2"), ask()),
        };
        new.id = id.clone();
        world.store.raise_alert(new).unwrap();
        id
    });
    let ids = ids.collect();
    (world, ids)
}

fn worked_out(work: impl FnOnce()) -> usize {
    let before = Store::alert_refreshes();
    work();
    Store::alert_refreshes() - before
}

impl World {
    fn says(&mut self, agent_id: &str, body: &str) {
        self.found(agent_id).thread.post_agent(body, None, NOW);
        self.save();
    }

    fn all_held_by(&self, ids: &[String], holder: &AlertHolder) {
        for id in ids {
            assert_eq!(&self.alert(id).holder, holder, "{id}");
        }
    }
}

#[test]
fn an_ordinary_message_works_no_open_alert_out_again() {
    let (mut world, _) = crowded();
    for speaker in ["project-1", "agent-1", "agent-2"] {
        assert_eq!(worked_out(|| world.says(speaker, "Still going.")), 0);
    }
    let working = worked_out(|| {
        world.found("project-1").working_since = Some(NOW.into());
        world.save();
    });
    assert_eq!(working, 0);
}

#[test]
fn a_level_change_moves_every_alert_it_decides() {
    let (mut world, ids) = crowded();
    let of_agent: Vec<_> = ids.iter().step_by(2).cloned().collect();
    world.all_held_by(&of_agent, &agent_holder("agent-1"));
    world.set_level("agent-2", AttentionLevel::Messages);
    world.all_held_by(&of_agent, &AlertHolder::User);
}

#[test]
fn a_new_title_shows_on_every_alert_raised_there() {
    let (mut world, ids) = crowded();
    world.found("agent-2").name = Some("Releases".into());
    world.save();
    assert_eq!(world.alert(&ids[0]).title, "Releases");
}

#[test]
fn a_new_project_agent_takes_over_what_the_last_one_held() {
    let mut world = World::new();
    world.agent("agent-1", None, AttentionLevel::Muted);
    world.agent("agent-9", None, AttentionLevel::Messages);
    let alert = world.ask("agent-1");
    assert_eq!(alert.holder, agent_holder("project-1"));

    world.run.pinned_agent_id = Some("agent-9".into());
    world.remove("project-1");

    assert_eq!(world.alert(&alert.id).holder, agent_holder("agent-9"));
}

#[test]
fn an_alert_moves_up_when_the_run_of_its_holder_ends() {
    let mut world = World::new();
    world.agent("agent-1", None, AttentionLevel::Muted);
    let other = world.elsewhere("agent-8");
    world.found("agent-1").created_by = Some("agent-8".into());
    world.save();
    let alert = world.ask("agent-1");
    assert_eq!(alert.holder, agent_holder("agent-8"));

    world.retire(other);

    assert_eq!(world.alert(&alert.id).holder, agent_holder("project-1"));
}
