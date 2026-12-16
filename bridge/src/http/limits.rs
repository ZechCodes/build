//! Adapter buffers are reserved before reading bodies, never under app locks.
//! This bounds wire allowances; parsed values, normalization and domain decoded
//! copies consume additional memory. Large-work permits survive cancellation in
//! the shared execution reply target until actual work has settled.
//!
//! A large call is one whose body may pass `DEFAULT_BODY_BYTES`. One runs per
//! opening, two per bridge, and together they stay inside `BULK_BUFFER_BYTES`.
//! A large call that finds those taken waits its turn, in arrival order, for
//! at most `LARGE_CALL_WAIT`. It waits before its handler reads the body, so
//! it holds a socket and no bytes of any pool. The total, family and opening
//! byte pools never wait: they refuse at once.
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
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
}

pub struct OpeningBudget {
    large_calls: Arc<Semaphore>,
    large_call_waiters: Arc<Semaphore>,
    bytes: Arc<Semaphore>,
}

/// The reply target owns this guard, so closing HTTP interest cannot release
/// bulk concurrency while the shared execution worker still owns body copies.
pub struct BufferReservation {
    // Fields drop in order: the family count is released before the pool
    // permit, on purpose, so a returned permit never meets a stale count.
    _family: Option<FamilyReservation>,
    _permits: Vec<OwnedSemaphorePermit>,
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
        }
    }
}

impl Default for OpeningBudget {
    fn default() -> Self {
        Self {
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

    /// As `reserve_for_family`, except that a large call waits for its turn.
    /// `gone` resolves when the caller no longer wants the call: a call that
    /// is waiting then leaves the line, and never takes a turn.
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
        let turn = match self.turn_now(input, total, opening) {
            // A call the bulk pool could never hold would only be in the way.
            Err(_) if total <= BULK_BUFFER_BYTES => {
                let in_line = self.turn_in_line(asked + self.large_call_wait, total, opening);
                unless(gone, in_line).await.ok_or(NotAdmitted::CallerGone)?
            }
            now => now,
        };
        self.reserve_bytes(total, opening, family, turn.map_err(refused)?)
            .map_err(refused)
    }

    /// A large call's turn, when it is free now. A small call needs none.
    fn turn_now(
        &self,
        input: usize,
        total: usize,
        opening: &OpeningBudget,
    ) -> Result<Vec<OwnedSemaphorePermit>, Limit> {
        if input <= DEFAULT_BODY_BYTES {
            return Ok(Vec::new());
        }
        Ok(vec![
            acquire(&opening.large_calls, 1).map_err(|_| Limit::OpeningLargeCall)?,
            acquire(&self.large_calls, 1).map_err(|_| Limit::BridgeLargeCalls)?,
            acquire(&self.bulk_bytes, total).map_err(|_| Limit::BulkBytes)?,
        ])
    }

    /// The same turn, waited for until `deadline`. Each semaphore hands out
    /// its permits in the order they were asked for, and never to a newcomer
    /// while a call waits, so turns come in arrival order. Dropping this
    /// future gives back its place and whatever part of the turn it had.
    async fn turn_in_line(
        &self,
        deadline: Instant,
        total: usize,
        opening: &OpeningBudget,
    ) -> Result<Vec<OwnedSemaphorePermit>, Limit> {
        let _place = self.place_in_line(opening)?;
        let on_opening = queue_by(deadline, &opening.large_calls, 1).await;
        let on_opening = on_opening.ok_or(Limit::OpeningLargeCall)?;
        let on_bridge = queue_by(deadline, &self.large_calls, 1).await;
        let on_bridge = on_bridge.ok_or(Limit::BridgeLargeCalls)?;
        let bulk = queue_by(deadline, &self.bulk_bytes, total).await;
        Ok(vec![on_opening, on_bridge, bulk.ok_or(Limit::BulkBytes)?])
    }

    /// Refuses the call that would make too many wait.
    fn place_in_line(&self, opening: &OpeningBudget) -> Result<[OwnedSemaphorePermit; 2], Limit> {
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
        mut permits: Vec<OwnedSemaphorePermit>,
    ) -> Result<BufferReservation, Limit> {
        let mut families = self.family_rpc_bytes.lock().unwrap();
        let used = families.get(family).copied().unwrap_or(0);
        if total > FAMILY_BUFFER_BYTES.saturating_sub(used) {
            return Err(Limit::FamilyBytes);
        }
        permits.push(acquire(&opening.bytes, total).map_err(|_| Limit::OpeningBytes)?);
        permits.push(acquire(&self.bytes, total).map_err(|_| Limit::TotalBytes)?);
        families.insert(family.to_owned(), used + total);
        Ok(BufferReservation {
            _permits: permits,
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

/// Waits in the semaphore's own line until `deadline`.
async fn queue_by(
    deadline: Instant,
    semaphore: &Arc<Semaphore>,
    count: usize,
) -> Option<OwnedSemaphorePermit> {
    let count = u32::try_from(count).ok()?;
    let queued = semaphore.clone().acquire_many_owned(count);
    tokio::time::timeout_at(deadline, queued).await.ok()?.ok()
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
mod tests {
    use super::*;

    mod large_calls;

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
