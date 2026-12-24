//! A large call that finds its turn taken waits for it in the bridge's one
//! line, for a bounded time, holding no turn and no buffer bytes meanwhile.
use std::cell::Cell;
use std::future::{pending, ready, Future};
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Wake, Waker};

use futures_util::future::{join, join3};
use futures_util::FutureExt;

use super::*;

const MIB: usize = 1024 * 1024;
/// The previous attachment allowance creates bulk contention for queue tests.
const ATTACH: (usize, usize) = (7_056_044, 8_388_608);
/// Small enough that two run together.
const WRITE: (usize, usize) = (8 * MIB, MIB);
const SMALL: (usize, usize) = (DEFAULT_BODY_BYTES, DEFAULT_RESPONSE_BYTES);

#[test]
fn any_two_large_resource_reservations_fit_the_bulk_pool() {
    let largest = crate::http::routes::manifest()
        .operations
        .iter()
        .filter(|route| route.request_max_bytes > DEFAULT_BODY_BYTES)
        .map(|route| route.request_max_bytes + route.response_max_bytes)
        .max()
        .expect("manifest has large routes");
    assert!(2 * largest <= BULK_BUFFER_BYTES);
}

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

/// Runs `act` in the middle of this thread's next look for a turn.
fn in_the_next_look(act: impl FnOnce() + 'static) {
    MID_LOOK.with(|next| *next.borrow_mut() = Some(Box::new(act)));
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

/// Whether its own opening's call or the bulk pool is in its way, a waiting
/// call holds its place in the line and nothing else.
#[tokio::test(start_paused = true)]
async fn a_waiting_call_holds_no_buffer_bytes() {
    let budget = BufferBudget::default();
    let [busy, idle] = openings();
    let _running = admit(&budget, ATTACH, &busy).await.unwrap();
    let held = ATTACH.0 + ATTACH.1;
    let mut waiting = [&busy, &idle].map(|opening| admit(&budget, ATTACH, opening));
    assert!(waiting.iter_mut().all(waits));
    assert_eq!(budget.large_calls_waiting(), 2);
    assert_eq!(budget.available(), TOTAL_BUFFER_BYTES - held);
    assert_eq!(
        budget.bulk_bytes.available_permits(),
        BULK_BUFFER_BYTES - held
    );
    assert_eq!(budget.large_calls.available_permits(), 1);
    assert_eq!(busy.bytes.available_permits(), OPENING_BUFFER_BYTES - held);
    assert_eq!(idle.bytes.available_permits(), OPENING_BUFFER_BYTES);
    assert_eq!(idle.large_calls.available_permits(), 1);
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
async fn calls_on_one_opening_take_turns_in_arrival_order() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    let running = admit(&budget, ATTACH, &opening).await.unwrap();
    let mut older = admit(&budget, ATTACH, &opening);
    let mut newer = admit(&budget, ATTACH, &opening);
    assert!(waits(&mut older) && waits(&mut newer));
    drop(running);
    assert!(waits(&mut newer), "passed the call ahead of it");
    drop(admitted_now(&mut older));
    drop(admitted_now(&mut newer));
}

/// The older call waits on its own opening, the newer one for bulk room. When
/// the running call ends both could go, and the older one does.
#[tokio::test(start_paused = true)]
async fn a_call_held_by_its_own_opening_keeps_its_place_ahead_of_newer_calls() {
    let budget = BufferBudget::default();
    let [a, b] = openings();
    let running = admit(&budget, ATTACH, &a).await.unwrap();
    let mut older = admit(&budget, ATTACH, &a);
    assert!(waits(&mut older));
    let mut newer = admit(&budget, ATTACH, &b);
    assert!(waits(&mut newer));
    drop(running);
    assert!(waits(&mut newer), "newer opening jumped the line");
    drop(admitted_now(&mut older));
    drop(admitted_now(&mut newer));
}

/// A call its own opening holds back could not take a turn, so it keeps none
/// from another opening.
#[tokio::test(start_paused = true)]
async fn a_call_held_by_its_own_opening_is_not_in_another_openings_way() {
    let budget = BufferBudget::default();
    let [busy, other] = openings();
    let _running = admit(&budget, WRITE, &busy).await.unwrap();
    let mut held_back = admit(&budget, WRITE, &busy);
    assert!(waits(&mut held_back));
    drop(admitted_now(&mut admit(&budget, WRITE, &other)));
}

/// A call that may not wait is behind every call that does.
#[tokio::test(start_paused = true)]
async fn a_call_that_cannot_wait_does_not_pass_the_line() {
    let budget = BufferBudget::default();
    let [one, two, three] = openings();
    let _running = admit(&budget, WRITE, &one).await.unwrap();
    let mut waiting = admit(&budget, ATTACH, &two);
    assert!(waits(&mut waiting));
    let passing = budget.reserve(WRITE.0, WRITE.1, &three);
    assert_eq!(passing.err(), Some(Limit::BridgeLargeCalls));
}

/// Nothing polls a joined call again but its own waker: the ended turn has to
/// wake the call waiting for it, before its wait runs out.
#[tokio::test(start_paused = true)]
async fn a_turn_that_ends_wakes_the_call_waiting_for_it() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    let first = admit(&budget, ATTACH, &opening).await.unwrap();
    let asked = Instant::now();
    let second = admit(&budget, ATTACH, &opening);
    let (second, ()) = join(second, async { drop(first) }).await;
    drop(second.expect("woken for its turn"));
    assert_eq!(asked.elapsed(), Duration::ZERO);
}

/// Two writes fit together. The newer one is polled first, every time, and
/// finds the older one ahead. The older one taking its turn has to wake it.
#[tokio::test(start_paused = true)]
async fn a_call_that_takes_its_turn_wakes_the_one_behind_it() {
    let budget = BufferBudget::default();
    let [one, two, three] = openings();
    let running = admit(&budget, ATTACH, &one).await.unwrap();
    let mut older = admit(&budget, WRITE, &two);
    let mut newer = admit(&budget, WRITE, &three);
    assert!(waits(&mut older) && waits(&mut newer));
    let asked = Instant::now();
    let (newer, older, ()) = join3(newer, older, async { drop(running) }).await;
    drop((newer.expect("woken"), older.expect("its turn came")));
    assert_eq!(asked.elapsed(), Duration::ZERO);
    nothing_is_held(&budget, &[one, two, three]);
}

/// What the bridge still holds for its calls at the moment a waiting call
/// is woken: total bytes, bulk bytes, and turns out of the bridge's two.
struct HeldAtWake {
    budget: Arc<BufferBudget>,
    held: Mutex<Vec<[usize; 3]>>,
}

impl Wake for HeldAtWake {
    fn wake(self: Arc<Self>) {
        let budget = &self.budget;
        self.held.lock().unwrap().push([
            TOTAL_BUFFER_BYTES - budget.available(),
            BULK_BUFFER_BYTES - budget.bulk_bytes.available_permits(),
            2 - budget.large_calls.available_permits(),
        ]);
    }
}

/// A woken call can look at once, on another thread. A turn that told the
/// line before giving everything back would be found still taken, and the
/// call would wait on with nothing left to wake it.
#[tokio::test(start_paused = true)]
async fn a_turn_wakes_the_line_once_all_it_held_is_back() {
    let budget = Arc::new(BufferBudget::default());
    let [one, other] = openings();
    let running = admit(&budget, ATTACH, &one).await.unwrap();
    let mut waiting = admit(&budget, ATTACH, &other);
    let at_wake = Arc::new(HeldAtWake {
        budget: budget.clone(),
        held: Mutex::default(),
    });
    let waker = Waker::from(at_wake.clone());
    let polled = waiting.as_mut().poll(&mut Context::from_waker(&waker));
    assert!(polled.is_pending());
    drop(running);
    assert_eq!(*at_wake.held.lock().unwrap(), [[0, 0, 0]]);
}

/// Ending a turn takes no lock, so one can end in the middle of another
/// call's look. Two writes run and an older call waits behind the first.
/// That turn ends after a newer call has read the line, before it takes the
/// bridge's permit. What came back is the older call's, not the newer one's.
#[tokio::test(start_paused = true)]
async fn a_turn_that_ends_during_a_newer_calls_look_is_the_older_calls() {
    let budget = BufferBudget::default();
    let [a, b, c] = openings();
    let a_running = admit(&budget, WRITE, &a).await.unwrap();
    let b_running = admit(&budget, WRITE, &b).await.unwrap();
    let mut older = admit(&budget, WRITE, &a);
    assert!(waits(&mut older));
    in_the_next_look(move || drop(a_running));
    let mut newer = admit(&budget, WRITE, &c);
    assert!(
        waits(&mut newer),
        "newer call used the turn just returned by A"
    );
    drop(admitted_now(&mut older));
    drop(admitted_now(&mut newer));
    drop((older, newer, b_running));
    nothing_is_held(&budget, &[a, b, c]);
}

/// The opening's permit is the first thing an ending turn gives back. From
/// then on the call that waited behind it counts as next, so a call looking
/// at that moment finds it ahead before it can take what follows.
#[tokio::test(start_paused = true)]
async fn a_turn_that_ends_gives_its_opening_back_first() {
    let budget = Arc::new(BufferBudget::default());
    let [opening] = openings();
    let running = admit(&budget, WRITE, &opening).await.unwrap();
    let at_wake = Arc::new(HeldAtWake {
        budget: budget.clone(),
        held: Mutex::default(),
    });
    let waker = Waker::from(at_wake.clone());
    // Woken from inside the release of the opening's permit.
    let mut on_opening = std::pin::pin!(opening.large_calls.clone().acquire_owned());
    let polled = on_opening.as_mut().poll(&mut Context::from_waker(&waker));
    assert!(polled.is_pending());
    drop(running);
    assert_eq!(*at_wake.held.lock().unwrap(), [[0, WRITE.0 + WRITE.1, 1]]);
}

/// The turn frees after the wait has run out, before the timer's wake is
/// acted on: the call is refused all the same.
#[tokio::test(start_paused = true)]
async fn a_turn_that_frees_after_the_wait_ran_out_is_not_taken() {
    let budget = BufferBudget::default();
    let [opening] = openings();
    let running = admit(&budget, ATTACH, &opening).await.unwrap();
    let mut waiting = admit(&budget, ATTACH, &opening);
    assert!(waits(&mut waiting));
    tokio::time::advance(LARGE_CALL_WAIT + Duration::from_secs(1)).await;
    drop(running);
    assert_eq!(refusal(waiting.await).limit, Limit::OpeningLargeCall);
    nothing_is_held(&budget, &[opening]);
}

/// The wait runs out in the middle of the look that finds the turn free.
/// Real time: that look is held up for longer than the whole wait.
#[tokio::test]
async fn a_turn_found_after_the_wait_ran_out_is_given_back() {
    let budget = BufferBudget::waiting(Duration::from_millis(150));
    let [opening] = openings();
    let running = admit(&budget, ATTACH, &opening).await.unwrap();
    let mut waiting = admit(&budget, ATTACH, &opening);
    assert!(waits(&mut waiting));
    drop(running);
    in_the_next_look(|| std::thread::sleep(Duration::from_millis(200)));
    assert_eq!(refusal(waiting.await).limit, Limit::OpeningLargeCall);
    nothing_is_held(&budget, &[opening]);
}

/// A wake that is already there when the timer comes due hides the timer.
/// Here the line changes as the wait runs out, and a turn ends during each
/// look that follows, which leaves another wake. None of them buys the call
/// a look: it is refused, and gives up its place, at its first poll.
#[tokio::test(start_paused = true)]
async fn a_call_whose_wait_ran_out_does_not_look_again() {
    let budget = BufferBudget::default();
    let [a, b, c, d, e] = openings();
    let a_running = admit(&budget, WRITE, &a).await.unwrap();
    let b_running = admit(&budget, WRITE, &b).await.unwrap();
    let mut ahead = admit(&budget, WRITE, &d);
    let mut expiring = admit(&budget, WRITE, &c);
    let mut leaving = admit(&budget, WRITE, &e);
    assert!(waits(&mut ahead) && waits(&mut expiring) && waits(&mut leaving));
    tokio::time::advance(LARGE_CALL_WAIT + Duration::from_secs(1)).await;
    drop(leaving);
    let looks = Rc::new(Cell::new(0));
    let (first, second) = (looks.clone(), looks.clone());
    in_the_next_look(move || {
        first.set(1);
        drop(a_running);
        in_the_next_look(move || {
            second.set(2);
            drop(b_running);
        });
    });
    assert_eq!(refusal(expiring.await).limit, Limit::BridgeLargeCalls);
    assert_eq!(looks.get(), 0, "a wake that was there hid the timer");
    // The act no look ran still holds both running calls.
    drop(MID_LOOK.with(|next| next.borrow_mut().take()));
    drop(ahead);
    nothing_is_held(&budget, &[a, b, c, d, e]);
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

/// The call that stops waiting is ahead of the one behind it, which would
/// fit beside the running call. Its place gone, the one behind takes a turn.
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
async fn the_byte_pools_refuse_a_large_call_at_once() {
    let budget = BufferBudget::default();
    let [one, two] = openings();
    let full_family = FAMILY_BUFFER_BYTES / (SMALL.0 + SMALL.1);
    let _held: Vec<_> = (0..full_family)
        .map(|_| admitted_now(&mut admit(&budget, SMALL, &one)))
        .collect();
    let refused = refusal(
        admit(&budget, ATTACH, &two)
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
