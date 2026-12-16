use super::*;
use ScopeKey::*;
use ScopeLevel as Level;
use ScopeMode::*;

fn chain() -> OwnerChain {
    OwnerChain {
        project: Some("p".into()),
        workspaces: vec!["z".into(), "a".into(), "a".into()],
        record: Some(Run("run".into())),
        task: Some("task".into()),
        conversation: Some("chat".into()),
        agent: Some("agent".into()),
    }
}

#[test]
fn unions_are_ordered_by_level_then_id_with_exclusive_winning() {
    let owner = chain();
    let plan = OwnerChain {
        record: Some(Plan("run".into())),
        ..OwnerChain::project("p")
    };
    let set = ScopeSet::builder()
        .exclusive(&owner, Level::Record)
        .shared(&plan, Level::Record)
        .exclusive(&owner, Level::Agent)
        .shared(&owner, Level::Agent)
        .build();
    assert_eq!(
        set.0,
        [
            (Device, Shared),
            (Project("p".into()), Shared),
            (Workspace("a".into()), Shared),
            (Workspace("z".into()), Shared),
            (Plan("run".into()), Shared),
            (Run("run".into()), Exclusive),
            (Task("task".into()), Shared),
            (Conversation("chat".into()), Shared),
            (Agent("agent".into()), Exclusive),
        ]
    );
    assert!(set.covers(&Run("run".into()), Shared));
    assert!(!set.covers(&Plan("run".into()), Exclusive));
    assert!(!set.covers(&Agent("other".into()), Shared));
    assert!(ScopeSet::legacy_exclusive().covers(&Agent("other".into()), Exclusive));
}

#[test]
fn every_ancestor_excludes_descendants_only_when_exclusive() {
    let table = ScopeTable::default();
    let owner = chain();
    let mut peer = owner.clone();
    peer.agent = Some("peer".into());
    let held = table
        .reserve(
            "worker",
            ScopeSet::builder().exclusive(&owner, Level::Agent).build(),
            None,
        )
        .unwrap();
    for level in [
        Level::Device,
        Level::Project,
        Level::Workspace,
        Level::Record,
        Level::Task,
        Level::Conversation,
        Level::Agent,
    ] {
        let exclusive = ScopeSet::builder().exclusive(&peer, level).build();
        let shared = ScopeSet::builder().shared(&peer, level).build();
        assert_eq!(
            table.try_reserve("peer", exclusive).is_some(),
            level == Level::Agent
        );
        assert!(table.try_reserve("peer", shared).is_some());
    }
    assert!(table
        .try_reserve(
            "reader",
            ScopeSet::builder().shared(&owner, Level::Agent).build()
        )
        .is_none());
    drop(held);
}

#[test]
#[should_panic(expected = "missing scope target")]
fn a_missing_target_cannot_silently_become_a_shared_ancestor() {
    ScopeSet::builder()
        .exclusive(&OwnerChain::project("p"), Level::Workspace)
        .build();
}

#[test]
fn reservation_contexts_leave_no_thread_state_on_unwind() {
    let table = ScopeTable::default();
    let reserve = || {
        table
            .reserve("test", ScopeSet::legacy_exclusive(), None)
            .unwrap()
    };
    let missing = std::panic::catch_unwind(StateGuard::enter);
    assert!(missing.is_err(), "mutex without a reservation");
    let operation = ActiveReservation::enter(reserve());
    assert!(operation.grant().belongs_to(&table));
    assert!(!operation.grant().belongs_to(&ScopeTable::default()));
    assert!(
        std::panic::catch_unwind(reserve).is_err(),
        "nested reservation"
    );
    assert!(
        std::panic::catch_unwind(assert_git_order).is_err(),
        "Git under reservation"
    );
    let guard = StateGuard::enter();
    assert!(
        std::panic::catch_unwind(reserve).is_err(),
        "reserve under state guard"
    );
    assert_exclusive(&Run("any".into()));
    drop(guard);
    drop(operation);
    let set = ScopeSet::builder()
        .exclusive(&chain(), Level::Agent)
        .build();
    let reservation = table.reserve("narrow", set, None).unwrap();
    let failed = std::panic::catch_unwind(|| {
        let _scope = ActiveReservation::enter(reservation);
        let _guard = StateGuard::enter();
        assert_exclusive(&Run("run".into()));
    });
    assert!(
        failed.is_err(),
        "agent-only reservation cannot change a run"
    );
    assert_git_order();
    drop(reserve());
}

#[test]
fn wait_log_has_a_strict_threshold_and_bounded_family() {
    let mut lines = Vec::new();
    for millis in [99, 100, 125] {
        report_wait_to("agent.activity", Duration::from_millis(millis), |line| {
            lines.push(line.to_owned())
        });
    }
    assert_eq!(lines, ["scope_wait=agent.activity/125.0"]);
}

#[test]
fn forty_agent_reservations_overlap_within_the_scope_wait_budget() {
    use std::sync::{mpsc, Barrier};
    use std::time::Instant;
    const AGENTS: usize = 40;
    let table = ScopeTable::default();
    let start = Barrier::new(AGENTS);
    let (send, recv) = mpsc::channel();
    std::thread::scope(|threads| {
        for index in 0..AGENTS {
            let (send, start, table) = (send.clone(), &start, &table);
            threads.spawn(move || {
                let owner = OwnerChain {
                    agent: Some(format!("agent-{index}")),
                    ..chain()
                };
                let set = ScopeSet::builder().exclusive(&owner, Level::Agent).build();
                start.wait();
                let deadline = Instant::now() + Duration::from_secs(5);
                let grant = table
                    .reserve("agent.activity", set, Some(deadline))
                    .unwrap();
                send.send(grant).unwrap();
            });
        }
        drop(send);
        // Every grant stays live until all 40 have crossed admission.
        let held: Vec<_> = recv.iter().collect();
        assert_eq!(held.len(), AGENTS);
        let maximum = held.iter().map(Reservation::waited).max().unwrap();
        eprintln!("40 independent agent reservations, max scope wait {maximum:?}");
        assert!(
            maximum < Duration::from_millis(100),
            "scope wait {maximum:?}"
        );
    });
}

#[test]
fn leaving_a_worker_preserves_admission_and_clears_only_activation() {
    let table = ScopeTable::default();
    let grant = table.legacy("handoff");
    let active = ActiveReservation::enter(grant);
    let grant = active.leave();
    assert!(!is_entered());
    assert!(table
        .try_reserve("other", ScopeSet::legacy_exclusive())
        .is_none());
    drop(grant);
    assert!(table
        .try_reserve("other", ScopeSet::legacy_exclusive())
        .is_some());
}
