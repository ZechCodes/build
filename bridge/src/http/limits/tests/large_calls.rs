//! A large call that finds its turn taken waits for it, in arrival order and
//! for a bounded time, holding no buffer bytes meanwhile.
use std::future::{pending, ready, Future};
use std::pin::Pin;

use futures_util::FutureExt;

use super::*;

const MIB: usize = 1024 * 1024;
/// `thread.attach`: one fills most of the bulk pool, so two never run together.
const ATTACH: (usize, usize) = (7_056_044, 8_388_608);
/// Small enough that two run together.
const WRITE: (usize, usize) = (8 * MIB, MIB);
const SMALL: (usize, usize) = (DEFAULT_BODY_BYTES, DEFAULT_RESPONSE_BYTES);

type Admission<'a> = Pin<Box<dyn Future<Output = Result<BufferReservation, NotAdmitted>> + 'a>>;

fn admit<'a>(
    budget: &'a BufferBudget,
    call: (usize, usize),
    opening: &'a OpeningBudget,
) -> Admission<'a> {
    Box::pin(budget.admit(call.0, call.1, opening, "family", pending()))
}

/// Polls once: a call that has to wait takes its place in the line.
fn waits(admission: &mut Admission<'_>) -> bool {
    admission.as_mut().now_or_never().is_none()
}

fn admitted_now(admission: &mut Admission<'_>) -> BufferReservation {
    admission
        .as_mut()
        .now_or_never()
        .expect("its turn has come")
        .expect("admitted")
}

fn refusal(outcome: Result<BufferReservation, NotAdmitted>) -> Refused {
    match outcome {
        Err(NotAdmitted::Refused(refused)) => refused,
        Err(NotAdmitted::CallerGone) => panic!("the caller is still there"),
        Ok(_) => panic!("admitted"),
    }
}

fn openings<const N: usize>() -> [OpeningBudget; N] {
    std::array::from_fn(|_| OpeningBudget::default())
}

fn nothing_is_held(budget: &BufferBudget, openings: &[OpeningBudget]) {
    assert_eq!(budget.available(), TOTAL_BUFFER_BYTES);
    assert_eq!(budget.bulk_bytes.available_permits(), BULK_BUFFER_BYTES);
    assert_eq!(budget.large_calls.available_permits(), 2);
    assert_eq!(budget.large_calls_waiting(), 0);
    assert!(budget.family_rpc_bytes.lock().unwrap().is_empty());
    for opening in openings {
        assert_eq!(opening.large_calls.available_permits(), 1);
        assert_eq!(opening.bytes.available_permits(), OPENING_BUFFER_BYTES);
        assert_eq!(
            opening.large_call_waiters.available_permits(),
            MAX_OPENING_LARGE_CALL_WAITERS
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_large_call_waits_for_the_one_ahead_on_its_opening() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    let first = admit(&budget, ATTACH, &opening).await.unwrap();
    let mut second = admit(&budget, ATTACH, &opening);
    assert!(waits(&mut second));
    assert_eq!(budget.large_calls_waiting(), 1);
    drop(first);
    drop(second.await.expect("its turn came"));
    nothing_is_held(&budget, &[opening]);
}

#[tokio::test(start_paused = true)]
async fn a_large_call_waits_for_room_another_opening_holds() {
    let budget = BufferBudget::default();
    let [one, other] = openings();
    let first = admit(&budget, ATTACH, &one).await.unwrap();
    let mut second = admit(&budget, ATTACH, &other);
    assert!(waits(&mut second));
    drop(first);
    drop(second.await.expect("its turn came"));
    nothing_is_held(&budget, &[one, other]);
}

#[tokio::test(start_paused = true)]
async fn a_waiting_call_holds_no_buffer_bytes() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    let _first = admit(&budget, ATTACH, &opening).await.unwrap();
    let held = ATTACH.0 + ATTACH.1;
    let mut second = admit(&budget, ATTACH, &opening);
    assert!(waits(&mut second));
    assert_eq!(budget.available(), TOTAL_BUFFER_BYTES - held);
    assert_eq!(
        opening.bytes.available_permits(),
        OPENING_BUFFER_BYTES - held
    );
    assert_eq!(budget.family_rpc_bytes.lock().unwrap()["family"], held);
}

#[tokio::test(start_paused = true)]
async fn turns_come_in_arrival_order() {
    let budget = BufferBudget::default();
    let [first, second, third, fourth] = openings();
    let mut running = admit(&budget, ATTACH, &first).await.unwrap();
    let mut waiting = [&second, &third, &fourth].map(|opening| admit(&budget, ATTACH, opening));
    assert!(waiting.iter_mut().all(waits));
    for next in 0..waiting.len() {
        drop(running);
        running = admitted_now(&mut waiting[next]);
        assert!(waiting[next + 1..].iter_mut().all(waits));
    }
}

#[tokio::test(start_paused = true)]
async fn a_call_is_refused_after_the_wait_naming_what_it_waited_for() {
    let budget = BufferBudget::default();
    let [one, two, three] = openings();
    let cases = [
        (
            vec![(ATTACH, &one)],
            (ATTACH, &one),
            Limit::OpeningLargeCall,
        ),
        (
            vec![(WRITE, &one), (WRITE, &two)],
            (WRITE, &three),
            Limit::BridgeLargeCalls,
        ),
        (vec![(ATTACH, &one)], (ATTACH, &two), Limit::BulkBytes),
    ];
    for (held, (call, opening), limit) in cases {
        let mut running = Vec::new();
        for (call, opening) in held {
            running.push(admit(&budget, call, opening).await.unwrap());
        }
        let refused = refusal(admit(&budget, call, opening).await);
        assert_eq!(refused.limit, limit);
        let over = refused.waited.saturating_sub(LARGE_CALL_WAIT);
        assert!(
            refused.waited >= LARGE_CALL_WAIT && over < Duration::from_millis(5),
            "{limit:?} waited {:?}",
            refused.waited
        );
        drop(running);
        nothing_is_held(&budget, &[]);
    }
}

#[tokio::test(start_paused = true)]
async fn only_so_many_large_calls_wait_on_one_opening() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    let _running = admit(&budget, ATTACH, &opening).await.unwrap();
    let mut waiting: Vec<_> = (0..MAX_OPENING_LARGE_CALL_WAITERS)
        .map(|_| admit(&budget, ATTACH, &opening))
        .collect();
    assert!(waiting.iter_mut().all(waits));
    let refused = refusal(
        admit(&budget, ATTACH, &opening)
            .now_or_never()
            .expect("refused at once"),
    );
    assert_eq!(
        refused,
        Refused {
            limit: Limit::OpeningWaiters,
            waited: Duration::ZERO
        }
    );
}

#[tokio::test(start_paused = true)]
async fn only_so_many_large_calls_wait_on_the_bridge() {
    let budget = BufferBudget::default();
    let openings: Vec<_> = (0..MAX_LARGE_CALL_WAITERS + 2)
        .map(|_| OpeningBudget::default())
        .collect();
    let (last, others) = openings.split_last().unwrap();
    let _running = admit(&budget, ATTACH, &others[0]).await.unwrap();
    let mut waiting: Vec<_> = others[1..]
        .iter()
        .map(|opening| admit(&budget, ATTACH, opening))
        .collect();
    assert!(waiting.iter_mut().all(waits));
    assert_eq!(budget.large_calls_waiting(), MAX_LARGE_CALL_WAITERS);
    let refused = refusal(
        admit(&budget, ATTACH, last)
            .now_or_never()
            .expect("refused at once"),
    );
    assert_eq!(
        refused,
        Refused {
            limit: Limit::BridgeWaiters,
            waited: Duration::ZERO
        }
    );
    assert_eq!(
        last.large_call_waiters.available_permits(),
        MAX_OPENING_LARGE_CALL_WAITERS
    );
}

/// The call that stops waiting holds its opening's turn and one of the
/// bridge's two while it waits for bulk room. Both go to the call behind it.
#[tokio::test(start_paused = true)]
async fn a_call_that_stops_waiting_gives_up_its_place() {
    let budget = BufferBudget::default();
    let [one, two, three] = openings();
    let running = admit(&budget, WRITE, &one).await.unwrap();
    let mut leaving = admit(&budget, ATTACH, &two);
    let mut behind = admit(&budget, WRITE, &three);
    assert!(waits(&mut leaving) && waits(&mut behind));
    drop(leaving);
    assert_eq!(budget.large_calls_waiting(), 1);
    let admitted = admitted_now(&mut behind);
    drop((running, admitted, behind));
    nothing_is_held(&budget, &[one, two, three]);
}

#[tokio::test(start_paused = true)]
async fn a_caller_that_is_gone_leaves_the_line_without_a_turn() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    let running = admit(&budget, ATTACH, &opening).await.unwrap();
    let gone = tokio::sync::Notify::new();
    let mut waiting =
        Box::pin(budget.admit(ATTACH.0, ATTACH.1, &opening, "family", gone.notified()));
    assert!(waiting.as_mut().now_or_never().is_none());
    // Its turn comes in the same moment its caller goes: it still takes none.
    drop(running);
    gone.notify_waiters();
    assert!(matches!(waiting.await, Err(NotAdmitted::CallerGone)));
    nothing_is_held(&budget, &[opening]);
}

#[tokio::test(start_paused = true)]
async fn a_call_that_need_not_wait_does_not_ask_whether_its_caller_is_gone() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    for call in [ATTACH, SMALL] {
        let admitted = budget.admit(call.0, call.1, &opening, "family", ready(()));
        assert!(admitted.now_or_never().expect("no wait").is_ok());
    }
}

#[tokio::test(start_paused = true)]
async fn the_byte_pools_refuse_at_once() {
    let budget = BufferBudget::default();
    let [one, two] = openings();
    let full_family = FAMILY_BUFFER_BYTES / (SMALL.0 + SMALL.1);
    let _held: Vec<_> = (0..full_family)
        .map(|_| admitted_now(&mut admit(&budget, SMALL, &one)))
        .collect();
    for call in [SMALL, ATTACH] {
        let refused = refusal(
            admit(&budget, call, &two)
                .now_or_never()
                .expect("refused at once"),
        );
        assert_eq!(
            refused,
            Refused {
                limit: Limit::FamilyBytes,
                waited: Duration::ZERO
            }
        );
    }
    // The refused large call gave its turn back.
    let other_family = budget.admit(ATTACH.0, ATTACH.1, &two, "other", pending());
    assert!(other_family.now_or_never().expect("no wait").is_ok());
}

#[tokio::test(start_paused = true)]
async fn a_large_call_that_can_never_fit_is_refused_without_waiting() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    let never_fits = (BULK_BUFFER_BYTES, MIB);
    let refused = refusal(
        admit(&budget, never_fits, &opening)
            .now_or_never()
            .expect("refused at once"),
    );
    assert_eq!(refused.limit, Limit::BulkBytes);
    assert_eq!(budget.large_calls_waiting(), 0);
}

#[test]
fn the_log_names_each_limit_differently() {
    let limits = [
        Limit::OpeningLargeCall,
        Limit::BridgeLargeCalls,
        Limit::BulkBytes,
        Limit::OpeningWaiters,
        Limit::BridgeWaiters,
        Limit::OpeningBytes,
        Limit::FamilyBytes,
        Limit::TotalBytes,
    ];
    let names: std::collections::HashSet<_> = limits.iter().map(|limit| limit.name()).collect();
    assert_eq!(names.len(), limits.len());
}
