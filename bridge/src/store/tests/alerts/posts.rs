//! Posts queued for an agent's owner, and who that is as owners come and go.

use super::*;
use crate::store::{message_alert_id, HandedPost};
use crate::thread::{NewPost, ThreadItem};

impl World {
    fn posts(&mut self, agent_id: &str, body: &str, post: NewPost) {
        let thread = &mut self.found(agent_id).thread;
        thread.post_agent(body, None, NOW);
        thread.wear_thread_post(post);
        self.save();
    }

    fn handed(&self) -> Vec<HandedPost> {
        self.store.handed_posts().unwrap()
    }

    fn handed_to(&self) -> Vec<String> {
        self.handed()
            .into_iter()
            .map(|post| post.owner_id)
            .collect()
    }

    /// `agent-2`, muted, under `agent-1`.
    fn owned() -> Self {
        let mut world = Self::new();
        world.agent("agent-1", Some("project-1"), AttentionLevel::Muted);
        world.agent("agent-2", Some("agent-1"), AttentionLevel::Muted);
        world
    }
}

#[test]
fn a_post_goes_to_its_authors_creator_and_no_further() {
    let mut world = World::owned();
    world.posts("agent-2", "Done.", NewPost::Said);
    let handed = world.handed();
    assert_eq!(handed.len(), 1);
    let post = &handed[0];
    assert_eq!(post.owner_id, "agent-1");
    assert_eq!(post.author_id, "agent-2");
    assert_eq!(post.body, "Done.");
    assert!(!post.blocked);
    world.save();
    assert_eq!(world.handed(), handed, "saving again queues nothing");
    let world = world.reopened();
    assert_eq!(world.handed(), handed, "it waits across a restart");
}

#[test]
fn a_post_waiting_for_an_owner_that_goes_moves_to_the_next() {
    let mut world = World::owned();
    world.posts("agent-2", "Done.", NewPost::Said);
    world.remove("agent-1");
    assert_eq!(world.handed_to(), ["project-1"]);
    world.remove("agent-2");
    assert_eq!(
        world.handed_to(),
        ["project-1"],
        "its author going loses nothing"
    );
    world.remove("project-1");
    assert_eq!(world.handed_to(), [""; 0], "nobody is left to tell");
}

#[test]
fn an_owner_whose_run_is_over_is_passed_over() {
    let mut world = World::new();
    let run = world.elsewhere("agent-8");
    world.agent("agent-2", Some("agent-8"), AttentionLevel::Muted);
    world.posts("agent-2", "First.", NewPost::Said);
    assert_eq!(world.handed_to(), ["agent-8"]);
    world.retire(run);
    assert_eq!(world.handed_to(), ["project-1"]);
    world.posts("agent-2", "Second.", NewPost::Said);
    assert_eq!(world.handed_to(), ["project-1", "project-1"]);
}

#[test]
fn a_blocked_post_left_without_an_owner_becomes_the_users_ask() {
    let mut world = World::owned();
    world.posts("agent-2", "The disk is full.", NewPost::Blocked);
    let thread = &world.found("agent-2").thread;
    let said = thread.items.iter().rev().find_map(|item| match item {
        ThreadItem::Message(message) => Some(message.id.clone()),
        _ => None,
    });
    let asked = message_alert_id(&thread.id, &said.unwrap());
    assert_eq!(world.handed_to(), ["agent-1"]);
    world.remove("project-1");
    world.remove("agent-1");
    assert_eq!(world.handed_to(), [""; 0]);
    let alert = world.alert(&asked);
    assert_eq!(alert.kind, AlertKind::Ask);
    assert_eq!(alert.holder, AlertHolder::User);
    assert_eq!(alert.text, "The disk is full.");
}

#[test]
fn agents_that_created_each_other_are_told_once_each_way() {
    let mut world = World::new();
    world.agent("agent-1", Some("agent-2"), AttentionLevel::Muted);
    world.agent("agent-2", Some("agent-1"), AttentionLevel::Muted);
    world.posts("agent-1", "One.", NewPost::Said);
    world.posts("agent-2", "Two.", NewPost::Said);
    assert_eq!(world.handed_to(), ["agent-2", "agent-1"]);
}
