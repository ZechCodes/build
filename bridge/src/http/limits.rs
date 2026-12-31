//! Adapter buffers are reserved before reading bodies, never under app locks.
//! This bounds wire allowances; parsed values, normalization and domain decoded
//! copies consume additional memory. Large-work permits survive cancellation in
//! the shared execution reply target until actual work has settled.
//!
//! A large call is one whose body may pass `DEFAULT_BODY_BYTES`. One runs per
//! opening, two per bridge, and together they stay inside `BULK_BUFFER_BYTES`.
//! A call's turn is all three at once: its opening's one, one of the bridge's
//! two, and its bytes of the bulk pool. A large call that finds its turn
//! taken waits for it, for at most `LARGE_CALL_WAIT`, in one line for the
//! whole bridge. It waits before its handler reads the body, and holds a
//! socket and its place in the line: no part of a turn, and no bytes of any
//! pool. An ordinary call can wait briefly for its family's or opening's
//! bytes before reading its body. The total byte pool always refuses at once.
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

// Full pre-execution reservations trade a higher worst-case wire allowance
// for never dropping a reply after execution (especially a mutation). A family
// or opening can hold sixteen default calls, leaving half for other clients.
pub const TOTAL_BUFFER_BYTES: usize = 288 * 1024 * 1024;
pub const FAMILY_BUFFER_BYTES: usize = 144 * 1024 * 1024;
pub const OPENING_BUFFER_BYTES: usize = 144 * 1024 * 1024;
pub const DEFAULT_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const _: () = assert!(TOTAL_BUFFER_BYTES >= 32 * (DEFAULT_BODY_BYTES + DEFAULT_RESPONSE_BYTES));
const _: () = assert!(FAMILY_BUFFER_BYTES < TOTAL_BUFFER_BYTES);
const _: () = assert!(OPENING_BUFFER_BYTES < TOTAL_BUFFER_BYTES);
/// Event streams draw only on this pool, never on `TOTAL_BUFFER_BYTES`: one
/// `MAX_QUEUED_BYTES` queue each, so thirty-two streams at once, and a full
/// pool refuses the next stream without costing an RPC its buffers. Queued
/// adapter bytes are therefore bounded by 288 MiB of RPC plus 32 MiB of stream
/// buffers, before parse and encode copies.
pub const STREAM_BUFFER_BYTES: usize = 32 * 1024 * 1024;
const BULK_BUFFER_BYTES: usize = 22 * 1024 * 1024;
pub const DEFAULT_BODY_BYTES: usize = 1024 * 1024;
pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_LIFECYCLE_BYTES: usize = 64 * 1024;
pub const MAX_DISCOVERY_BYTES: usize = 16 * 1024;
pub const MAX_SOCKETS: usize = 128;
pub const MAX_TERMINAL_SOCKETS: usize = 16;
pub(crate) const MAX_VOICE_SOCKETS: usize = 2;
pub const MAX_FAMILY_TERMINAL_SOCKETS: usize = 8;
pub const MAX_TERMINAL_CLIENT_BYTES: usize = 128 * 1024;
pub const TERMINAL_CODEC_BYTES: usize = 1024 * 1024;
pub const MAX_FAMILY_OPENINGS: usize = 16;
/// Live streams one family may hold. The pool holds 32 streams, so no family
/// can fill more than a quarter of it. A replaced stream counts until its
/// socket lets it go.
pub const MAX_FAMILY_STREAMS: usize = 8;
const _: () = assert!(STREAM_BUFFER_BYTES / super::sse::MAX_QUEUED_BYTES >= 4 * MAX_FAMILY_STREAMS);
pub const HEADER_TIMEOUT: Duration = Duration::from_secs(5);
pub const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
pub const SOCKET_TEARDOWN_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a large call waits for its turn before it is refused.
pub const LARGE_CALL_WAIT: Duration = Duration::from_secs(5);
/// Large calls that may wait at once: on one opening, and on the bridge. The
/// next one is refused without waiting, so waiting calls hold at most an
/// eighth of the sockets.
pub const MAX_OPENING_LARGE_CALL_WAITERS: usize = 4;
pub const MAX_LARGE_CALL_WAITERS: usize = 16;
const _: () = assert!(MAX_LARGE_CALL_WAITERS * 8 <= MAX_SOCKETS);
/// Ordinary calls can wait through a short burst without reserving bytes.
const ORDINARY_BYTE_WAIT: Duration = Duration::from_millis(250);
const MAX_ORDINARY_BYTE_WAITERS: usize = 8;
const _: () = assert!((MAX_LARGE_CALL_WAITERS + MAX_ORDINARY_BYTE_WAITERS) * 4 <= MAX_SOCKETS);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotaExceeded;

/// What an admission ran out of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    OpeningLargeCall,
    BridgeLargeCalls,
    BulkBytes,
    OpeningWaiters,
    BridgeWaiters,
    OpeningBytes,
    FamilyBytes,
    TotalBytes,
}

impl Limit {
    /// The name the log gives it. A client knows an opening as a session.
    pub fn name(self) -> &'static str {
        match self {
            Self::OpeningLargeCall => "session_large_call",
            Self::BridgeLargeCalls => "bridge_large_calls",
            Self::BulkBytes => "bulk_bytes",
            Self::OpeningWaiters => "session_waiters",
            Self::BridgeWaiters => "bridge_waiters",
            Self::OpeningBytes => "session_bytes",
            Self::FamilyBytes => "family_bytes",
            Self::TotalBytes => "total_bytes",
        }
    }
}

/// An admission refused at `limit`, after waiting `waited` for a turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused {
    pub limit: Limit,
    pub waited: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotAdmitted {
    Refused(Refused),
    /// The caller stopped wanting the call while it waited. It took no turn.
    CallerGone,
}

/// Physical terminal sockets per listener. A retiring binding continues to
/// count until its socket is dropped.
#[derive(Clone)]
pub(super) struct TerminalSocketBudget {
    sockets: Arc<Semaphore>,
    families: Arc<Mutex<HashMap<String, usize>>>,
}

pub struct TerminalSocketReservation {
    _family: FamilyReservation,
    _socket: OwnedSemaphorePermit,
}

impl Default for TerminalSocketBudget {
    fn default() -> Self {
        Self {
            sockets: Arc::new(Semaphore::new(MAX_TERMINAL_SOCKETS)),
            families: Arc::default(),
        }
    }
}

impl TerminalSocketBudget {
    pub(super) fn has_capacity(&self, family: &str) -> bool {
        let families = self.families.lock().unwrap();
        families.get(family).copied().unwrap_or(0) < MAX_FAMILY_TERMINAL_SOCKETS
            && self.sockets.available_permits() > 0
    }

    pub(super) fn reserve(&self, family: &str) -> Result<TerminalSocketReservation, QuotaExceeded> {
        let mut families = self.families.lock().unwrap();
        let held = families.get(family).copied().unwrap_or(0);
        if held >= MAX_FAMILY_TERMINAL_SOCKETS {
            return Err(QuotaExceeded);
        }
        let socket = acquire(&self.sockets, 1)?;
        families.insert(family.to_owned(), held + 1);
        Ok(TerminalSocketReservation {
            _family: FamilyReservation {
                families: self.families.clone(),
                family: family.to_owned(),
                amount: 1,
                #[cfg(test)]
                drop_started: None,
            },
            _socket: socket,
        })
    }

    #[cfg(test)]
    pub(super) fn available(&self) -> usize {
        self.sockets.available_permits()
    }
}

pub struct BufferBudget {
    bytes: Arc<Semaphore>,
    bulk_bytes: Arc<Semaphore>,
    stream_bytes: Arc<Semaphore>,
    family_rpc_bytes: Arc<Mutex<HashMap<String, usize>>>,
    family_streams: Arc<Mutex<HashMap<String, usize>>>,
    large_calls: Arc<Semaphore>,
    large_call_waiters: Arc<Semaphore>,
    large_call_wait: Duration,
    ordinary_byte_waiters: Arc<Semaphore>,
    bytes_returned: Arc<Notify>,
    line: Arc<Line>,
}

pub struct OpeningBudget {
    asset_reads: Arc<Semaphore>,
    large_calls: Arc<Semaphore>,
    large_call_waiters: Arc<Semaphore>,
    bytes: Arc<Semaphore>,
}

/// The reply target owns this guard, so closing HTTP interest cannot release
/// bulk concurrency while the shared execution worker still owns body copies.
pub struct BufferReservation {
    // Fields drop in order: the family count is released before the pool
    // permit, on purpose, so a returned permit never meets a stale count.
    // The turn ends last, so the call it wakes finds the bytes returned.
    _family: Option<FamilyReservation>,
    _permits: Vec<OwnedSemaphorePermit>,
    _bytes_returned: Option<BytesReturned>,
    _turn: Option<Turn>,
}

/// Wakes ordinary callers after the family count and pool permits are back.
struct BytesReturned(Arc<Notify>);

impl Drop for BytesReturned {
    fn drop(&mut self) {
        self.0.notify_waiters();
    }
}

/// A large call's turn: its opening's one, one of the bridge's two, and its
/// bytes of the bulk pool. No call waits on these semaphores. `take_turn`
/// takes all three under the line's lock, or none.
struct Turn {
    // Fields drop in order, and the order is relied on. The opening's permit
    // is back first: from then on the call waiting behind it counts as next,
    // so no newer call can take what this turn returns after it. The line is
    // told last, when everything is back.
    _on_opening: OwnedSemaphorePermit,
    _on_bridge: OwnedSemaphorePermit,
    _bulk: OwnedSemaphorePermit,
    _ended: TurnEnded,
}

struct TurnEnded(Arc<Line>);

impl Drop for TurnEnded {
    fn drop(&mut self) {
        self.0.changed.notify_waiters();
    }
}

/// The large calls waiting for a turn, from every opening, oldest first.
#[derive(Default)]
struct Line {
    waiting: Mutex<Waiting>,
    /// Told when a turn ends and when a call leaves the line.
    changed: Notify,
}

#[derive(Default)]
struct Waiting {
    arrivals: u64,
    calls: Vec<Place>,
}

struct Place {
    arrival: u64,
    /// The one large call at a time of the waiting call's opening.
    opening: Arc<Semaphore>,
}

/// A waiting call's place in the line, given up when this drops.
struct InLine {
    line: Arc<Line>,
    arrival: u64,
}

impl Line {
    fn join(self: &Arc<Self>, opening: &OpeningBudget) -> InLine {
        let mut waiting = self.waiting.lock().unwrap();
        waiting.arrivals += 1;
        let arrival = waiting.arrivals;
        waiting.calls.push(Place {
            arrival,
            opening: opening.large_calls.clone(),
        });
        InLine {
            line: self.clone(),
            arrival,
        }
    }
}

impl Drop for InLine {
    fn drop(&mut self) {
        let mut waiting = self.line.waiting.lock().unwrap();
        waiting.calls.retain(|place| place.arrival != self.arrival);
        drop(waiting);
        // A call behind this one may be next now.
        self.line.changed.notify_waiters();
    }
}

impl Waiting {
    /// Names what a call ahead puts in the way of a call on `opening`.
    /// `arrival` is that call's own place; a call with none is behind the
    /// whole line. A call ahead on the same opening is in the way. So is one
    /// on another opening that has no large call running, because the next
    /// turn is its own. One held back by its own opening's running call
    /// could not take a turn, and keeps none from the calls behind it.
    fn ahead_of(&self, arrival: Option<u64>, opening: &OpeningBudget) -> Result<(), Limit> {
        let is_ahead = |place: &&Place| arrival.is_none_or(|own| place.arrival < own);
        for place in self.calls.iter().take_while(is_ahead) {
            if Arc::ptr_eq(&place.opening, &opening.large_calls) {
                return Err(Limit::OpeningLargeCall);
            }
            if place.opening.available_permits() > 0 {
                return Err(Limit::BridgeLargeCalls);
            }
        }
        Ok(())
    }
}

/// A family's live stream count or RPC bytes, held until the reservation drops.
struct FamilyReservation {
    families: Arc<Mutex<HashMap<String, usize>>>,
    family: String,
    amount: usize,
    #[cfg(test)]
    drop_started: Option<std::sync::mpsc::Sender<()>>,
}

impl Drop for FamilyReservation {
    fn drop(&mut self) {
        #[cfg(test)]
        if let Some(started) = self.drop_started.take() {
            let _ = started.send(());
        }
        let mut families = self.families.lock().unwrap();
        if let Some(count) = families.get_mut(&self.family) {
            *count -= self.amount;
            if *count == 0 {
                families.remove(&self.family);
            }
        }
    }
}

impl Default for BufferBudget {
    fn default() -> Self {
        Self {
            bytes: Arc::new(Semaphore::new(TOTAL_BUFFER_BYTES)),
            bulk_bytes: Arc::new(Semaphore::new(BULK_BUFFER_BYTES)),
            stream_bytes: Arc::new(Semaphore::new(STREAM_BUFFER_BYTES)),
            family_streams: Arc::default(),
            family_rpc_bytes: Arc::default(),
            large_calls: Arc::new(Semaphore::new(2)),
            large_call_waiters: Arc::new(Semaphore::new(MAX_LARGE_CALL_WAITERS)),
            large_call_wait: LARGE_CALL_WAIT,
            ordinary_byte_waiters: Arc::new(Semaphore::new(MAX_ORDINARY_BYTE_WAITERS)),
            bytes_returned: Arc::default(),
            line: Arc::default(),
        }
    }
}

impl OpeningBudget {
    pub(super) fn try_asset_read(&self) -> Option<OwnedSemaphorePermit> {
        self.asset_reads.clone().try_acquire_owned().ok()
    }
}

impl Default for OpeningBudget {
    fn default() -> Self {
        Self {
            asset_reads: Arc::new(Semaphore::new(2)),
            large_calls: Arc::new(Semaphore::new(1)),
            large_call_waiters: Arc::new(Semaphore::new(MAX_OPENING_LARGE_CALL_WAITERS)),
            bytes: Arc::new(Semaphore::new(OPENING_BUFFER_BYTES)),
        }
    }
}

impl BufferBudget {
    pub fn reserve(
        &self,
        input: usize,
        output: usize,
        opening: &OpeningBudget,
    ) -> Result<BufferReservation, Limit> {
        self.reserve_for_family(input, output, opening, "")
    }

    /// Reserves the call's buffers now, or says which limit is in the way.
    pub fn reserve_for_family(
        &self,
        input: usize,
        output: usize,
        opening: &OpeningBudget,
        family: &str,
    ) -> Result<BufferReservation, Limit> {
        let total = wire_allowance(input, output)?;
        let turn = self.turn_now(input, total, opening)?;
        self.reserve_bytes(total, opening, family, turn)
    }

    /// A large call can wait for its turn, and an ordinary call can wait for
    /// family or opening bytes. Both stop waiting when `gone` resolves.
    pub async fn admit(
        &self,
        input: usize,
        output: usize,
        opening: &OpeningBudget,
        family: &str,
        gone: impl Future<Output = ()>,
    ) -> Result<BufferReservation, NotAdmitted> {
        let asked = Instant::now();
        let refused = |limit| {
            NotAdmitted::Refused(Refused {
                limit,
                waited: asked.elapsed(),
            })
        };
        let total = wire_allowance(input, output).map_err(refused)?;
        let mut gone = std::pin::pin!(gone);
        let turn = match self.turn_now(input, total, opening) {
            // A call the bulk pool could never hold would only be in the way.
            Err(in_the_way) if total <= BULK_BUFFER_BYTES => {
                let deadline = asked + self.large_call_wait;
                let in_line = self.turn_in_line(deadline, in_the_way, total, opening);
                let turn = unless(gone.as_mut(), in_line).await;
                turn.ok_or(NotAdmitted::CallerGone)?.map(Some)
            }
            now => now,
        };
        let reserved = match self.reserve_bytes(total, opening, family, turn.map_err(refused)?) {
            Err(limit @ (Limit::FamilyBytes | Limit::OpeningBytes))
                if input <= DEFAULT_BODY_BYTES
                    && total <= FAMILY_BUFFER_BYTES.min(OPENING_BUFFER_BYTES) =>
            {
                let wait =
                    self.wait_for_bytes(asked + ORDINARY_BYTE_WAIT, limit, total, opening, family);
                unless(gone, wait).await.ok_or(NotAdmitted::CallerGone)?
            }
            result => result,
        };
        reserved.map_err(refused)
    }

    async fn wait_for_bytes(
        &self,
        deadline: Instant,
        mut limit: Limit,
        total: usize,
        opening: &OpeningBudget,
        family: &str,
    ) -> Result<BufferReservation, Limit> {
        let _slot = acquire(&self.ordinary_byte_waiters, 1).map_err(|_| limit)?;
        loop {
            // Subscribe before checking the pools so a concurrent drop cannot
            // return bytes between the check and the wait without waking us.
            let returned = self.bytes_returned.notified();
            if Instant::now() >= deadline {
                return Err(limit);
            }
            match self.reserve_bytes(total, opening, family, None) {
                Ok(reserved) if Instant::now() < deadline => return Ok(reserved),
                Ok(_late) => return Err(limit),
                Err(next @ (Limit::FamilyBytes | Limit::OpeningBytes)) => limit = next,
                Err(other) => return Err(other),
            }
            if tokio::time::timeout_at(deadline, returned).await.is_err() {
                return Err(limit);
            }
        }
    }

    /// A large call's turn, when it is free now. A small call needs none.
    fn turn_now(
        &self,
        input: usize,
        total: usize,
        opening: &OpeningBudget,
    ) -> Result<Option<Turn>, Limit> {
        if input <= DEFAULT_BODY_BYTES {
            return Ok(None);
        }
        self.take_turn(None, total, opening).map(Some)
    }

    /// A whole turn, or the limit in the way and nothing held. `arrival` is
    /// the call's place in the line; a call with none is behind the whole
    /// line. Turns are taken only here, under the line's lock, so no call
    /// sees the part of a turn that another one tried and gave back.
    ///
    /// Ending a turn takes no lock, so one can end during this look. Under
    /// the lock permits only come back, so the line is read last, with the
    /// whole turn in hand: the turn is kept only if, at that moment, no call
    /// ahead could take one.
    fn take_turn(
        &self,
        arrival: Option<u64>,
        total: usize,
        opening: &OpeningBudget,
    ) -> Result<Turn, Limit> {
        let waiting = self.line.waiting.lock().unwrap();
        let on_opening = acquire(&opening.large_calls, 1).map_err(|_| Limit::OpeningLargeCall)?;
        #[cfg(test)]
        mid_look();
        let on_bridge = acquire(&self.large_calls, 1).map_err(|_| Limit::BridgeLargeCalls)?;
        let bulk = acquire(&self.bulk_bytes, total).map_err(|_| Limit::BulkBytes)?;
        waiting.ahead_of(arrival, opening)?;
        Ok(Turn {
            _on_opening: on_opening,
            _on_bridge: on_bridge,
            _bulk: bulk,
            _ended: TurnEnded(self.line.clone()),
        })
    }

    /// The same turn, waited for in the line. `in_the_way` is the limit the
    /// call met when it arrived. The clock is read with the turn in hand, so
    /// a turn is kept only if `deadline` had not come while the call held
    /// it: one that frees as the wait runs out, or is found by a look that
    /// ends too late, is given back. A call whose wait ran out takes no
    /// further look, however often the line changes. Dropping this future
    /// gives up the call's place, which is all it holds.
    async fn turn_in_line(
        &self,
        deadline: Instant,
        mut in_the_way: Limit,
        total: usize,
        opening: &OpeningBudget,
    ) -> Result<Turn, Limit> {
        let _room = self.room_to_wait(opening)?;
        let place = self.line.join(opening);
        loop {
            // Created before the look, so a change between the look and the
            // wait is not missed.
            let changed = self.line.changed.notified();
            match self.take_turn(Some(place.arrival), total, opening) {
                Ok(turn) if Instant::now() < deadline => return Ok(turn),
                Ok(_too_late) => return Err(in_the_way),
                Err(limit) => in_the_way = limit,
            }
            let woken = tokio::time::timeout_at(deadline, changed).await;
            // A wake that is already there is seen before the timer, so the
            // clock is read as well.
            if woken.is_err() || Instant::now() >= deadline {
                return Err(in_the_way);
            }
        }
    }

    /// Refuses the call that would make too many wait.
    fn room_to_wait(&self, opening: &OpeningBudget) -> Result<[OwnedSemaphorePermit; 2], Limit> {
        Ok([
            acquire(&opening.large_call_waiters, 1).map_err(|_| Limit::OpeningWaiters)?,
            acquire(&self.large_call_waiters, 1).map_err(|_| Limit::BridgeWaiters)?,
        ])
    }

    /// The byte pools, on top of the turn a large call already holds. Full
    /// input and output are reserved, so a reply never waits for room while
    /// its request is retained. Bulk cannot consume the small-RPC headroom.
    fn reserve_bytes(
        &self,
        total: usize,
        opening: &OpeningBudget,
        family: &str,
        turn: Option<Turn>,
    ) -> Result<BufferReservation, Limit> {
        let mut families = self.family_rpc_bytes.lock().unwrap();
        let used = families.get(family).copied().unwrap_or(0);
        if total > FAMILY_BUFFER_BYTES.saturating_sub(used) {
            return Err(Limit::FamilyBytes);
        }
        let permits = vec![
            acquire(&opening.bytes, total).map_err(|_| Limit::OpeningBytes)?,
            acquire(&self.bytes, total).map_err(|_| Limit::TotalBytes)?,
        ];
        families.insert(family.to_owned(), used + total);
        Ok(BufferReservation {
            _permits: permits,
            _bytes_returned: Some(BytesReturned(self.bytes_returned.clone())),
            _turn: turn,
            _family: Some(FamilyReservation {
                families: self.family_rpc_bytes.clone(),
                family: family.to_owned(),
                amount: total,
                #[cfg(test)]
                drop_started: None,
            }),
        })
    }

    /// Refuses, reserving nothing, when `family` already holds
    /// `MAX_FAMILY_STREAMS` streams or the pool is full.
    pub fn reserve_stream(&self, family: &str) -> Result<BufferReservation, QuotaExceeded> {
        let mut families = self.family_streams.lock().unwrap();
        let count = families.get(family).copied().unwrap_or(0);
        if count >= MAX_FAMILY_STREAMS {
            return Err(QuotaExceeded);
        }
        let permit = acquire(&self.stream_bytes, super::sse::MAX_QUEUED_BYTES)?;
        families.insert(family.to_owned(), count + 1);
        Ok(BufferReservation {
            _permits: vec![permit],
            _bytes_returned: None,
            _turn: None,
            _family: Some(FamilyReservation {
                families: self.family_streams.clone(),
                family: family.to_owned(),
                amount: 1,
                #[cfg(test)]
                drop_started: None,
            }),
        })
    }

    pub fn available(&self) -> usize {
        self.bytes.available_permits()
    }

    pub fn streams_available(&self) -> usize {
        self.stream_bytes.available_permits()
    }

    #[cfg(test)]
    pub(super) fn waiting(large_call_wait: Duration) -> Self {
        Self {
            large_call_wait,
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub(super) fn large_calls_waiting(&self) -> usize {
        MAX_LARGE_CALL_WAITERS - self.large_call_waiters.available_permits()
    }
}

fn wire_allowance(input: usize, output: usize) -> Result<usize, Limit> {
    input
        .checked_add(output)
        .filter(|total| *total <= TOTAL_BUFFER_BYTES)
        .ok_or(Limit::TotalBytes)
}

/// `waiting`'s output, or `None` once `gone` resolves. `gone` wins a tie.
async fn unless<T>(gone: impl Future<Output = ()>, waiting: impl Future<Output = T>) -> Option<T> {
    tokio::select! {
        biased;
        () = gone => None,
        output = waiting => Some(output),
    }
}

fn acquire(
    semaphore: &Arc<Semaphore>,
    bytes: usize,
) -> Result<OwnedSemaphorePermit, QuotaExceeded> {
    let count = u32::try_from(bytes).map_err(|_| QuotaExceeded)?;
    semaphore
        .clone()
        .try_acquire_many_owned(count)
        .map_err(|_| QuotaExceeded)
}

#[cfg(test)]
thread_local! {
    /// A test's one act in the middle of this thread's next look for a turn:
    /// after the opening's permit is taken, before anything of the bridge's.
    static MID_LOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn mid_look() {
    let act = MID_LOOK.with(|act| act.borrow_mut().take());
    if let Some(act) = act {
        act();
    }
}

// Declared here, not inside `tests`: the runtime harness also loads this file by
// path, and only a file-level path means the same directory in both crates.
#[cfg(test)]
#[path = "limits/tests/large_calls.rs"]
mod large_call_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::future::pending;

    #[test]
    fn sixteen_default_calls_keep_full_replies_and_leave_room_for_another_family() {
        let budget = BufferBudget::default();
        let opening = OpeningBudget::default();
        let held: Vec<_> = (0..16)
            .map(|_| {
                budget
                    .reserve_for_family(DEFAULT_BODY_BYTES, 8 * DEFAULT_BODY_BYTES, &opening, "a")
                    .expect("sixteen full default reservations")
            })
            .collect();
        assert!(
            budget
                .reserve_for_family(
                    DEFAULT_BODY_BYTES,
                    8 * DEFAULT_BODY_BYTES,
                    &OpeningBudget::default(),
                    "a"
                )
                .is_err(),
            "family cap crosses openings"
        );
        assert!(
            budget
                .reserve_for_family(DEFAULT_BODY_BYTES, 8 * DEFAULT_BODY_BYTES, &opening, "b")
                .is_err(),
            "opening cap crosses families"
        );
        let second = OpeningBudget::default();
        let others: Vec<_> = (0..16)
            .map(|_| {
                budget
                    .reserve_for_family(DEFAULT_BODY_BYTES, 8 * DEFAULT_BODY_BYTES, &second, "b")
                    .expect("another family still gets sixteen calls")
            })
            .collect();
        assert_eq!(budget.available(), 0);
        assert!(budget
            .reserve_for_family(1, 1, &OpeningBudget::default(), "c")
            .is_err());
        drop(held);
        drop(others);
        assert_eq!(budget.available(), TOTAL_BUFFER_BYTES);
        assert!(budget.family_rpc_bytes.lock().unwrap().is_empty());
        assert!(budget
            .reserve_for_family(DEFAULT_BODY_BYTES, 8 * DEFAULT_BODY_BYTES, &opening, "a")
            .is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn seventeenth_ordinary_call_waits_for_family_bytes() {
        let budget = BufferBudget::default();
        let opening = OpeningBudget::default();
        let mut held = Vec::new();
        for _ in 0..16 {
            held.push(
                budget
                    .admit(
                        DEFAULT_BODY_BYTES,
                        DEFAULT_RESPONSE_BYTES,
                        &opening,
                        "family",
                        pending(),
                    )
                    .await
                    .unwrap(),
            );
        }

        // A different opening still shares the credentials' family limit.
        let other_opening = OpeningBudget::default();
        let seventeenth = budget.admit(
            DEFAULT_BODY_BYTES,
            DEFAULT_RESPONSE_BYTES,
            &other_opening,
            "family",
            pending(),
        );
        tokio::pin!(seventeenth);
        if let Some(outcome) = seventeenth.as_mut().now_or_never() {
            panic!(
                "expected the 17th call to wait for room, got {:?}",
                outcome.err()
            );
        }
        assert_eq!(budget.available(), TOTAL_BUFFER_BYTES - FAMILY_BUFFER_BYTES);

        drop(held.pop());
        held.push(
            seventeenth
                .await
                .expect("the 17th call can use the returned bytes"),
        );
        assert_eq!(budget.available(), TOTAL_BUFFER_BYTES - FAMILY_BUFFER_BYTES);
        drop(held);
        assert_eq!(budget.available(), TOTAL_BUFFER_BYTES);
    }

    #[tokio::test(start_paused = true)]
    async fn ordinary_byte_wait_does_not_admit_after_its_deadline() {
        let budget = BufferBudget::default();
        let opening = OpeningBudget::default();
        let held = budget
            .reserve_for_family(1, OPENING_BUFFER_BYTES - 1, &opening, "holder")
            .unwrap();
        let mut waiting = Box::pin(budget.admit(
            DEFAULT_BODY_BYTES,
            DEFAULT_RESPONSE_BYTES,
            &opening,
            "caller",
            pending(),
        ));
        assert!(waiting.as_mut().now_or_never().is_none());

        tokio::time::advance(ORDINARY_BYTE_WAIT).await;
        drop(held);
        assert_eq!(
            waiting.await.err(),
            Some(NotAdmitted::Refused(Refused {
                limit: Limit::OpeningBytes,
                waited: ORDINARY_BYTE_WAIT,
            })),
        );
        assert_eq!(budget.available(), TOTAL_BUFFER_BYTES);
    }

    #[tokio::test(start_paused = true)]
    async fn ordinary_waiters_hold_no_bytes_and_give_back_slots_on_disconnect() {
        let budget = BufferBudget::default();
        let opening = OpeningBudget::default();
        let _held = budget
            .reserve_for_family(1, FAMILY_BUFFER_BYTES - 1, &opening, "family")
            .unwrap();
        let gone = Notify::new();
        let call = || {
            budget.admit(
                DEFAULT_BODY_BYTES,
                DEFAULT_RESPONSE_BYTES,
                &opening,
                "family",
                gone.notified(),
            )
        };
        let mut waiting: Vec<_> = (0..MAX_ORDINARY_BYTE_WAITERS)
            .map(|_| Box::pin(call()))
            .collect();
        for waiter in &mut waiting {
            assert!(waiter.as_mut().now_or_never().is_none());
        }
        assert_eq!(
            call()
                .now_or_never()
                .expect("all wait slots are taken")
                .err(),
            Some(NotAdmitted::Refused(Refused {
                limit: Limit::FamilyBytes,
                waited: Duration::ZERO,
            })),
        );
        assert_eq!(budget.available(), TOTAL_BUFFER_BYTES - FAMILY_BUFFER_BYTES);

        gone.notify_waiters();
        for waiter in waiting {
            assert!(matches!(waiter.await, Err(NotAdmitted::CallerGone)));
        }
        assert_eq!(
            budget.ordinary_byte_waiters.available_permits(),
            MAX_ORDINARY_BYTE_WAITERS
        );
        assert_eq!(budget.available(), TOTAL_BUFFER_BYTES - FAMILY_BUFFER_BYTES);
    }

    /// Pass: even if family cleanup is blocked by another admission, a stream
    /// cannot advertise returned pool bytes while its family count is stale.
    /// The rendezvous makes the field drop order deterministic, without sleeps.
    #[test]
    fn buffer_reservation_releases_family_before_returning_pool_permits() {
        let budget = BufferBudget::default();
        let mut reservation = budget.reserve_stream("family").unwrap();
        let held = budget.streams_available();
        let (started, entered) = std::sync::mpsc::channel();
        reservation._family.as_mut().unwrap().drop_started = Some(started);
        let families = budget.family_streams.lock().unwrap();
        let worker = std::thread::spawn(move || drop(reservation));
        entered.recv_timeout(Duration::from_secs(10)).unwrap();
        let pool_still_held = budget.streams_available() == held;
        drop(families);
        worker.join().unwrap();
        assert!(pool_still_held, "pool bytes returned before family cleanup");
        assert_eq!(budget.streams_available(), STREAM_BUFFER_BYTES);
        assert!(budget.family_streams.lock().unwrap().is_empty());
    }
}
