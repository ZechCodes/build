//! Pages of alerts, newest first.

use super::*;
use crate::store::{AlertFilter, AlertPage, AlertPageBounds};

const ROOMY: AlertPageBounds = AlertPageBounds {
    rows: 100,
    bytes: 1_000_000,
};

fn open() -> AlertFilter {
    AlertFilter {
        states: vec![AlertState::Open],
        ..AlertFilter::default()
    }
}

impl World {
    /// `count` asks on `agent-1`'s thread, `al-1` the oldest.
    fn asks(&self, count: usize) {
        for number in 1..=count {
            self.raise(NewAlert {
                id: format!("al-{number}"),
                created_at: format!("2026-08-21T10:0{number}:00Z"),
                ..in_thread("agent-1", by("agent-1"), ask())
            });
        }
    }

    fn page(
        &self,
        filter: &AlertFilter,
        cursor: Option<&str>,
        bounds: AlertPageBounds,
    ) -> Option<AlertPage> {
        let pool = self.store.read_pool();
        let mut reader = pool.try_acquire().unwrap();
        let page = reader.read(|tx| tx.alert_page(filter, cursor, bounds));
        page.unwrap().unwrap()
    }
}

fn watched_agent() -> World {
    let mut world = World::new();
    world.agent("agent-1", None, AttentionLevel::Messages);
    world
}

fn ids(page: &AlertPage) -> Vec<&str> {
    page.alerts.iter().map(|alert| alert.id.as_str()).collect()
}

#[test]
fn a_list_goes_newest_first_and_keeps_the_revision_it_began_at() {
    let world = watched_agent();
    world.asks(3);
    let two = AlertPageBounds { rows: 2, ..ROOMY };

    let first = world.page(&open(), None, two).unwrap();
    assert_eq!(ids(&first), ["al-3", "al-2"]);
    let newest = world.alert("al-1");
    world.end(&newest, "op", &Actor::User, cleared()).unwrap();
    let last = world
        .page(&open(), first.next_cursor.as_deref(), two)
        .unwrap();

    assert_eq!(ids(&last), [""; 0]);
    assert_eq!(last.revision, first.revision);
    assert_eq!(last.next_cursor, None);
}

#[test]
fn a_page_stops_short_to_stay_within_its_bytes_but_always_moves_on() {
    let world = watched_agent();
    world.asks(3);
    let tight = AlertPageBounds { rows: 3, bytes: 1 };
    let first = world.page(&open(), None, tight).unwrap();
    assert_eq!(ids(&first), ["al-3"]);
    let second = world
        .page(&open(), first.next_cursor.as_deref(), tight)
        .unwrap();
    assert_eq!(ids(&second), ["al-2"]);
}

#[test]
fn filters_combine_and_a_state_is_only_listed_when_asked_for() {
    let mut world = watched_agent();
    world.agent("agent-2", None, AttentionLevel::Messages);
    world.asks(2);
    let first = world.alert("al-1");
    world.end(&first, "op", &Actor::User, cleared()).unwrap();

    let mine = AlertFilter {
        agent_id: Some("agent-1".into()),
        ..open()
    };
    let others = AlertFilter {
        agent_id: Some("agent-2".into()),
        ..open()
    };
    let history = AlertFilter {
        states: vec![AlertState::Open, AlertState::Cleared],
        ..AlertFilter::default()
    };
    assert_eq!(ids(&world.page(&mine, None, ROOMY).unwrap()), ["al-2"]);
    assert_eq!(ids(&world.page(&others, None, ROOMY).unwrap()), [""; 0]);
    assert_eq!(
        ids(&world.page(&history, None, ROOMY).unwrap()),
        ["al-2", "al-1"]
    );
}

#[test]
fn a_cursor_the_list_never_gave_out_is_refused() {
    let world = watched_agent();
    assert_eq!(world.page(&open(), Some("nonsense"), ROOMY), None);
}
