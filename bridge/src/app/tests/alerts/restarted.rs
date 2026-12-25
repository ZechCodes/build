//! An ask handed to an owner that the bridge went down before waking.

use super::*;

const ASK: &str = "Shall I ship it?";

struct Handed {
    scene: Scene,
    owner: (String, String),
}

impl Handed {
    /// The owner has the ask on its thread, and its wake still waits.
    fn over() -> Self {
        let mut scene = Scene::new();
        let owner = scene.another_agent();
        scene.agent_level("muted");
        scene.step();
        scene.offer(ASK);
        scene.step();
        let handed = Self { scene, owner };
        assert_eq!(handed.told(ASK), 1);
        handed
    }

    fn told(&self, text: &str) -> usize {
        let told = self.scene.told_by(&self.owner).into_iter();
        told.filter(|message| message.body.contains(text)).count()
    }

    fn owner_reads(&self) {
        let (entity, agent) = &self.owner;
        self.scene.with(|app| {
            app.edit_agent_conversation(entity, agent, |thread, _| {
                thread.read_unread(&now_rfc3339());
                Ok(())
            })
            .unwrap();
        });
    }

    /// How many turns the owner is due, once the settle windows end.
    fn owner_wakes(&self) -> usize {
        self.scene.with(|app| {
            app.delivery_queue.lapse_settle_windows();
            let mut turns = app.take_pending_turns();
            let mut woken = 0;
            while let Some((turn, mark)) = turns.next_turn() {
                woken += usize::from(turn.agent_id == self.owner.1);
                mark.settle(app);
            }
            woken
        })
    }
}

#[test]
fn an_owner_is_woken_for_the_ask_it_was_handed() {
    let mut handed = Handed::over();
    handed.scene.crash();
    assert_eq!(handed.owner_wakes(), 1);
    assert_eq!(handed.told(ASK), 1, "the notice is not written again");
}

#[test]
fn an_ask_answered_or_cleared_before_the_restart_does_not_wake_its_owner() {
    for cleared in [false, true] {
        let mut handed = Handed::over();
        let alert = handed.scene.only();
        if cleared {
            handed.scene.clear(&alert, "op-1");
        } else {
            handed.scene.answer(&alert, "No.", "op-1");
        }
        handed.scene.step();
        handed.scene.crash();
        assert_eq!(handed.owner_wakes(), 0, "cleared: {cleared}");
        assert_eq!(handed.scene.log.turns().len(), 0, "the asker was told");
    }
}

#[test]
fn an_owner_that_read_the_ask_is_still_woken_to_hear_it_ended() {
    let mut handed = Handed::over();
    let alert = handed.scene.only();
    handed.owner_reads();
    handed.scene.answer(&alert, "No.", "op-1");
    handed.scene.step();
    assert_eq!(handed.told("the user answered: No."), 1);
    handed.scene.crash();
    assert_eq!(handed.owner_wakes(), 1);
}

#[test]
fn one_ask_of_two_answered_still_wakes_the_owner_for_the_other() {
    let mut handed = Handed::over();
    let first = handed.scene.only();
    handed.scene.offer("And the docs?");
    handed.scene.step();
    handed.scene.answer(&first, "No.", "op-1");
    handed.scene.crash();
    assert_eq!(handed.owner_wakes(), 1);
}

#[test]
fn an_ask_the_owner_already_has_does_not_wake_it_again() {
    let mut handed = Handed::over();
    handed.owner_reads();
    handed.scene.crash();
    assert_eq!(handed.owner_wakes(), 0);
}
