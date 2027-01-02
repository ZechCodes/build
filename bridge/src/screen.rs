//! One tab's screen: the vt100 model a terminal paints into, the clients
//! watching it, and the flow control between them.
//!
//! Every screen lives behind its own [`ScreenHandle`] — a lock of its own, held
//! by the pump that feeds it and by whichever frame is reading it. The app
//! mutex resolves a handle and releases; nothing here can see `AppState`, which
//! is what makes "a flooding PTY never blocks a board read" a property of the
//! module rather than a rule the callers remember.
//!
//! The screen is authoritative: a client reconnects on a snapshot plus a
//! monotonic byte cursor, never on a byte replay, so one model serves a shell
//! and an agent alike.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use portable_pty::PtySize;
use serde_json::{json, Value};

use crate::carrier::SessionSender;
use crate::encoding::b64encode;
use crate::execution::session::{
    DeliveryError, SnapshotBusy, SnapshotWaitError, TerminalSnapshotLane,
    TerminalSnapshotReservation,
};
use crate::execution::terminal_queue::{OnDrain, TerminalQueue};
use crate::harness::{AgentSession, TerminalView};

/// Authoritative server-side screen: vt100 model + attach list + coalescing
/// buffer + the monotonic byte cursor. Snapshot resync, not byte replay. One
/// model for every tab — a shell and an agent reconnect the same way.
struct TermScreen {
    parser: vt100::Parser,
    attached: Vec<AttachedClient>,
    /// Output coalescing buffer: PTY bytes accumulate here and flush on a timer,
    /// so a repaint becomes one frame instead of ten.
    pending: VecDeque<u8>,
    /// Total output bytes processed — the live-tail cursor.
    total: u64,
    /// When the last flood-collapse snapshot went out, or `None` if this screen
    /// has never collapsed one. Rate-limits the collapse; a per-client attach
    /// snapshot is a different thing and does not touch it.
    last_flood_snapshot_at: Option<std::time::Instant>,
    /// How long one flood collapse holds off the next. Always
    /// [`TERM_SNAPSHOT_MIN_INTERVAL_MS`] in production; a test widens it so that
    /// real time cannot slip past the window while the test is doing the work
    /// the window is supposed to suppress.
    snapshot_min_interval: Duration,
    /// Set when a flush dropped its backlog without sending anything. Until the
    /// rate-limit window reopens and the snapshot ships, this screen owes the
    /// client a resync and must not send raw output — the bytes it would carry
    /// are no longer contiguous.
    snapshot_due: bool,
    /// Why this screen ended, once it has, and the answer every client that
    /// arrives afterwards is given. A client's attach registers with the app
    /// mutex released while a close runs under it, so the app mutex cannot
    /// order the two: this — set and read under the screen's own lock — is
    /// what decides which of them happened first. Permanent: a closed screen
    /// is never painted again.
    closed: Option<String>,
    /// The screen this one's clients were carried to, once they have been.
    /// Whoever attaches here afterwards holds a handle that was cloned before
    /// the carry, and belongs on the screen their fellow clients went to.
    superseded_by: Option<ScreenHandle>,
    cols: u16,
    rows: u16,
    size_snapshot: Arc<AtomicU32>,
}

/// One client attached to a screen, and how far behind it is running.
///
/// The bridge cannot see the browser's receive queue, so the client tells it:
/// every applied frame is acknowledged with the cursor it reached
/// (`term.ack`), and the gap to the live cursor measures browser lag.
/// The local writer's backlog is measurable even before the first ACK.
struct AttachedClient {
    sender: SessionSender,
    /// The highest cursor this client has reported applying. Seeded at attach
    /// with the cursor the attach snapshot carries.
    acked_cursor: u64,
    /// The highest cursor actually pushed to this client. While it is paused
    /// the live cursor runs ahead of this, and this — not the live cursor — is
    /// the most its acks can ever reach, so the resume is measured against it.
    sent_cursor: u64,
    /// RTC applies the cursor window after the first ACK. WSS reports
    /// whether it applied the current snapshot baseline.
    sent_ack: bool,
    /// RTC bytes still available to this attachment's writer.
    unsent: Arc<TerminalQueue>,
    /// The final RTC reset and close belong to this exact registration and
    /// session. Reattaching or restarting drops its drain notification.
    ending: Option<Arc<PendingEnd>>,
    /// An RTC reset sets a new lag baseline but cannot ACK itself.
    waiting_for_ack: bool,
    /// A paused client missed frames and needs a snapshot before raw output.
    paused: bool,
    wss: Option<WssCredit>,
}

#[derive(Default)]
struct WssCredit {
    pending: Option<PendingReset>,
    last_reset: Option<std::time::Instant>,
}

struct PendingReset {
    marker: Arc<()>,
    task: tokio::task::AbortHandle,
}

impl Drop for PendingReset {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl AttachedClient {
    /// Output bytes this client has been sent but not acknowledged.
    fn lag(&self, total: u64) -> u64 {
        total.saturating_sub(self.acked_cursor)
    }

    fn ready_for_rtc_reset(&self) -> bool {
        self.wss.is_none()
            && self.paused
            && !self.waiting_for_ack
            && self.unsent.available() == TERM_UNSENT_BUDGET_BYTES
    }

    /// A full queue withholds the whole frame. Keep the last cursor the
    /// reader can actually acknowledge, and keep painting the screen.
    fn push_rtc(&mut self, term_id: &str, payload: Value, total: u64) -> bool {
        match self.sender.push_terminal_output(payload, &self.unsent) {
            Ok(()) => {
                if self.paused {
                    // The resync establishes a fresh baseline just like attach.
                    self.acked_cursor = total;
                    self.paused = false;
                }
                self.sent_cursor = total;
                self.waiting_for_ack = self.sent_ack;
                // The app treats any reset after the close as a new live
                // session. Queue the close immediately after the final reset.
                self.ending
                    .take()
                    .is_none_or(|end| self.sender.push(closed_payload(term_id, &end.reason)))
            }
            Err(DeliveryError::Full) => {
                self.paused = true;
                true
            }
            Err(DeliveryError::TooLarge) => {
                // A single oversized reset can never fit the peer's reassembler.
                self.sender
                    .push(closed_payload(term_id, "snapshot_too_large"));
                false
            }
            Err(_) => false,
        }
    }
}

/// Allow one maximum-size reset, or as many smaller frames as fit.
const TERM_UNSENT_BUDGET_BYTES: usize = crate::rtc::chunk::MAX_REASSEMBLED_BYTES;
/// Flush coalesced terminal output at ~100 fps.
pub(crate) const TERM_FLUSH_MS: u64 = 10;
/// How many bytes one client may leave unacknowledged before the bridge stops
/// feeding it.
///
/// Measured in PTY bytes applied by the browser. This window also protects
/// a slow renderer when the network writer itself is keeping up.
const TERM_UNACKED_BUDGET_BYTES: u64 = 1024 * 1024;
/// If a single flush exceeds this, send the current screen snapshot instead of
/// the raw byte backlog — collapses a massive burst (scroll/flood) to one frame
/// and bounds per-frame size. The vt100 model makes this lossless for the screen.
const TERM_SNAPSHOT_THRESHOLD: usize = 128 * 1024;
/// Minimum gap between two flood-collapse snapshots on one screen. Bounds a
/// sustained flood to ~10 screens/sec, which is all a human can perceive —
/// without it a 10 ms flush cadence would push up to 100 full screens/sec
/// through the relay and starve every other frame behind them.
const TERM_SNAPSHOT_MIN_INTERVAL_MS: u64 = 100;
const WSS_MAX_COLS: u64 = 512;
const WSS_MAX_ROWS: u64 = 256;
const WSS_MAX_CELLS: usize = 65_536;
// vt100 0.15.2: cell contents, SGR and positioning, plus row/screen overhead.
const WSS_MAX_RAW_SNAPSHOT: usize = 128 * WSS_MAX_CELLS + 2048 * WSS_MAX_ROWS as usize + 4096;
#[derive(Debug)]
pub(crate) struct SnapshotTooLarge;

pub(crate) fn wss_grid_supported(cols: u64, rows: u64) -> bool {
    (1..=WSS_MAX_COLS).contains(&cols)
        && (1..=WSS_MAX_ROWS).contains(&rows)
        && cols
            .checked_mul(rows)
            .is_some_and(|cells| cells <= WSS_MAX_CELLS as u64)
}

fn packed_size(cols: u16, rows: u16) -> u32 {
    (u32::from(cols) << 16) | u32::from(rows)
}

fn wss_lane(sender: &SessionSender) -> Option<&TerminalSnapshotLane> {
    sender.terminal_interest()?.snapshots.as_ref()
}

fn attach_is_live(sender: &SessionSender) -> bool {
    sender.events_are_live()
        && wss_lane(sender).is_none_or(|lane| !lane.is_stopped() && lane.expired_now().is_none())
}

impl TermScreen {
    fn new(cols: u16, rows: u16) -> TermScreen {
        TermScreen {
            parser: vt100::Parser::new(rows, cols, 2000),
            attached: Vec::new(),
            pending: VecDeque::new(),
            total: 0,
            last_flood_snapshot_at: None,
            snapshot_min_interval: Duration::from_millis(TERM_SNAPSHOT_MIN_INTERVAL_MS),
            snapshot_due: false,
            closed: None,
            superseded_by: None,
            cols,
            rows,
            size_snapshot: Arc::new(AtomicU32::new(packed_size(cols, rows))),
        }
    }

    /// Test-only: age the last flood-collapse stamp by `ago`, so a screen that
    /// just collapsed reports the rate-limit window as reopened. The real gap is
    /// 100 ms; sleeping it in every flood test would be paid on every run for no
    /// added coverage — only the clock moves, the screen model is untouched.
    #[cfg(test)]
    fn backdate_last_flood_snapshot(&mut self, ago: Duration) {
        self.last_flood_snapshot_at = self.last_flood_snapshot_at.map(|at| {
            at.checked_sub(ago)
                .expect("a stamp old enough to age by the rate-limit window")
        });
    }

    /// The current screen serialized as escape sequences — write it to a fresh
    /// terminal and the screen is reproduced.
    fn snapshot(&self) -> String {
        b64encode(&self.parser.screen().contents_formatted())
    }

    fn wss_snapshot(&self) -> Result<String, SnapshotTooLarge> {
        let (rows, cols) = self.parser.screen().size();
        if !wss_grid_supported(cols.into(), rows.into()) {
            return Err(SnapshotTooLarge);
        }
        let raw = self.parser.screen().contents_formatted();
        if raw.len() > WSS_MAX_RAW_SNAPSHOT {
            return Err(SnapshotTooLarge);
        }
        Ok(b64encode(&raw))
    }

    fn set_size(&mut self, cols: u16, rows: u16) {
        self.parser.set_size(rows, cols);
        self.cols = cols;
        self.rows = rows;
        self.size_snapshot
            .store(packed_size(cols, rows), Ordering::Release);
    }

    /// Feed PTY bytes: advance the screen model, the cursor, and the pending
    /// coalescing buffer.
    fn process(&mut self, chunk: &[u8]) {
        self.parser.process(chunk);
        self.total += chunk.len() as u64;
        // Keep only the most recent flush window. The extra byte records a
        // flood for RTC. WSS can still send a short tail after a snapshot
        // captured part of this window before the flush.
        let limit = TERM_SNAPSHOT_THRESHOLD + 1;
        let chunk = &chunk[chunk.len().saturating_sub(limit)..];
        let discard = (self.pending.len() + chunk.len()).saturating_sub(limit);
        self.pending.drain(..discard);
        self.pending.extend(chunk);
    }

    /// Register a client for live output, dropping any prior sender with the
    /// same session id first (a reconnect on the same id).
    ///
    /// The new client starts acknowledged up to the live cursor: the attach
    /// response carries that same cursor with the screen snapshot, so it owes
    /// nothing for anything that came before. Only the local writer budget
    /// applies until the first ACK.
    ///
    /// A client that arrives after this screen closed is told so instead, in
    /// the same words its fellow clients heard, and is not added: a screen
    /// nothing will paint or close again would leave it watching forever.
    fn register(&mut self, term_id: &str, sender: &SessionSender) {
        if !sender.events_are_live() {
            return;
        }
        if let Some(reason) = &self.closed {
            sender.push(closed_payload(term_id, reason));
            return;
        }
        // Reattaching on the same carrier must not mint fresh capacity
        // while that writer still holds the previous attachment's frames.
        let unsent = self
            .index_of_session(sender.session_id())
            .map(|index| self.attached.remove(index))
            .filter(|old| old.sender.read_scope() == sender.read_scope())
            .map_or_else(
                || Arc::new(TerminalQueue::new(TERM_UNSENT_BUDGET_BYTES)),
                |old| old.unsent,
            );
        self.attached.push(AttachedClient {
            sender: sender.event_context(),
            unsent,
            ending: None,
            waiting_for_ack: false,
            acked_cursor: self.total,
            sent_cursor: self.total,
            sent_ack: false,
            paused: false,
            wss: wss_lane(sender).map(|_| WssCredit::default()),
        });
    }

    /// Record what a client has applied, and resync it once a paused client
    /// has drained everything it was actually sent.
    ///
    /// A paused client missed frames, so the raw stream it left is no longer
    /// contiguous with what it holds (the INVARIANT raw output rides on). It
    /// comes back on one snapshot at the live cursor — a full screen, so it
    /// replaces whatever the client was left holding — and resumes from there.
    /// The writer may still be finishing its send when the ACK arrives.
    /// The next pump tick retries, or the last charge does so at EOF.
    fn ack(&mut self, term_id: &str, session_id: &str, cursor: u64) {
        let total = self.total;
        let Some(index) = self.index_of_session(session_id) else {
            return;
        };
        let client = &mut self.attached[index];
        if client.wss.is_some() {
            if (client.acked_cursor..=client.sent_cursor).contains(&cursor) {
                client.sent_ack = true;
                client.acked_cursor = cursor;
            }
            return;
        }
        let first_ack = !client.sent_ack;
        client.sent_ack = true;
        // A cursor past what the bridge has produced acknowledges nothing real;
        // clamping keeps a confused client measurable rather than exempt.
        client.acked_cursor = client.acked_cursor.max(cursor.min(total));
        // A paused client is fed nothing, so the live cursor runs away from it
        // without bound — measuring the resume against the live cursor could
        // hold a client that drained everything it was ever sent paused
        // forever, with no frame left that could unpause it. Its own last sent
        // frame is the most it can ack, and acking that means its queue is
        // empty: resync it now.
        // Only an actual ACK can confirm a reset. The lag baseline already
        // includes the reset cursor, even when this is an older ACK.
        client.waiting_for_ack =
            (first_ack || client.waiting_for_ack) && cursor < client.sent_cursor;
        if !client.paused || client.waiting_for_ack {
            return;
        }
        // PTY bytes arrive on their own channel, so an ack can land between a
        // `process` and the flush that would have shipped it. Those bytes are
        // already on the screen this resync serializes, so the next flush must
        // not hand them to the resumed client a second time as raw output.
        // Flushing first empties `pending` — the clients that are keeping up
        // get those bytes now, the paused one is skipped as always — and
        // leaves the snapshot standing exactly at the live cursor.
        self.flush(term_id);
    }

    /// Called after flushing pending bytes, including on idle pump ticks.
    /// Older clients never ACK, so the writer draining is their only signal.
    fn resume_rtc(&mut self, term_id: &str) {
        if !self
            .attached
            .iter()
            .any(AttachedClient::ready_for_rtc_reset)
        {
            return;
        }
        let payload = json!({ "type": "term.reset", "term_id": term_id, "data": self.snapshot(), "cursor": self.total });
        self.attached.retain_mut(|client| {
            !client.ready_for_rtc_reset() || client.push_rtc(term_id, payload.clone(), self.total)
        });
    }

    fn index_of_session(&self, session_id: &str) -> Option<usize> {
        self.attached
            .iter()
            .position(|client| client.sender.session_id() == session_id)
    }

    /// Push one frame to every client that is keeping up: a client past its
    /// unacked budget is paused and skipped (its own resync will catch it up),
    /// a client already paused stays skipped, and a client whose connection is
    /// gone is dropped.
    fn push_to_keeping_up(&mut self, term_id: &str, payload: Value) {
        let total = self.total;
        self.attached.retain_mut(|client| {
            if client.wss.is_some() || client.paused {
                return true;
            }
            if client.sent_ack && client.lag(total) > TERM_UNACKED_BUDGET_BYTES {
                client.paused = true;
                return true;
            }
            client.push_rtc(term_id, payload.clone(), total)
        });
    }

    fn flush_wss(&mut self, term_id: &str) {
        let total = self.total;
        let backlog = self.pending.make_contiguous();
        self.attached.retain_mut(|client| {
            if client.wss.is_none() {
                return true;
            }
            if !client.sender.events_are_live() {
                return false;
            }
            if backlog.is_empty() || total <= client.sent_cursor || client.paused {
                return true;
            }
            let fresh = total - client.sent_cursor;
            if fresh > TERM_SNAPSHOT_THRESHOLD as u64
                || fresh > backlog.len() as u64
                || client.lag(total) > TERM_UNACKED_BUDGET_BYTES
            {
                client.paused = true;
                return true;
            }
            // An attach or reset can capture after feed but before flush.
            let fresh = fresh as usize;
            let data = b64encode(&backlog[backlog.len() - fresh..]);
            client.sent_cursor = total;
            client
                .sender
                .push(json!({"type":"term.output","term_id":term_id,"data":data,"cursor":total}))
        });
    }

    fn pause_wss_for_restart(&mut self) {
        for client in self
            .attached
            .iter_mut()
            .filter(|client| client.wss.is_some())
        {
            client.paused = true;
        }
    }

    fn reset_rtc(&mut self, term_id: &str) {
        if self
            .attached
            .iter()
            .any(|client| client.wss.is_none() && !client.paused)
        {
            let payload = json!({ "type": "term.reset", "term_id": term_id, "data": self.snapshot(), "cursor": self.total });
            self.push_to_keeping_up(term_id, payload);
        }
    }

    /// Flush pending bytes as one keyed push to every attached client — raw
    /// output, or a screen snapshot when the backlog crosses the collapse
    /// threshold. Senders whose connection is gone are dropped.
    ///
    /// Collapsing is rate-limited to one snapshot per
    /// [`TERM_SNAPSHOT_MIN_INTERVAL_MS`]. A flush that crosses the threshold
    /// inside that window drops its backlog silently and records the debt in
    /// `snapshot_due`: the vt100 model and the cursor already advanced in
    /// [`Self::process`], so the screen the next snapshot carries is still
    /// exactly right. While the debt stands nothing raw may go out — those bytes
    /// would land on a client whose stream now has a hole in it.
    fn flush(&mut self, term_id: &str) {
        self.flush_wss(term_id);
        self.flush_pending_rtc(term_id);
        self.resume_rtc(term_id);
    }

    fn flush_pending_rtc(&mut self, term_id: &str) {
        let collapsing = self.snapshot_due || self.pending.len() > TERM_SNAPSHOT_THRESHOLD;
        if !collapsing {
            if self.pending.is_empty() {
                return;
            }
            if self
                .attached
                .iter()
                .any(|client| client.wss.is_none() && !client.paused)
            {
                let payload = json!({ "type": "term.output", "term_id": term_id, "data": b64encode(self.pending.make_contiguous()), "cursor": self.total });
                self.push_to_keeping_up(term_id, payload);
            }
            self.pending.clear();
            return;
        }

        // The backlog is skipped either way — the screen model already holds it.
        self.pending.clear();
        let window_reopened = self
            .last_flood_snapshot_at
            .is_none_or(|at| at.elapsed() >= self.snapshot_min_interval);
        if !window_reopened {
            self.snapshot_due = true;
            return;
        }
        self.snapshot_due = false;
        self.last_flood_snapshot_at = Some(std::time::Instant::now());
        self.reset_rtc(term_id);
    }

    /// Permanent close releases the screen and every registered client.
    fn push_closed(&self, term_id: &str, reason: &str) {
        let payload = closed_payload(term_id, reason);
        for client in &self.attached {
            client.sender.push(payload.clone());
        }
    }

    /// The same words, and this screen is finished: every client attached now
    /// hears it, and so does every client that arrives from here on. Nobody
    /// stays attached — a closed screen is one nobody watches and nothing
    /// paints, so what its child still produces reaches no one.
    fn close(&mut self, term_id: &str, reason: &str) {
        self.push_closed(term_id, reason);
        self.attached.clear();
        self.closed = Some(reason.to_string());
    }

    fn is_open(&self) -> bool {
        self.closed.is_none()
    }
}

/// What a client is told when the terminal it is watching — or the one it just
/// tried to watch — is over.
fn closed_payload(term_id: &str, reason: &str) -> Value {
    json!({ "type": "term.closed", "term_id": term_id, "reason": reason })
}

/// How far an attach follows a chain of supersessions before it registers where
/// it stands. Carries only ever point forward in time and only ever from a
/// screen waiting for its first spawn, so the chain is one link long; this is
/// the stop for a cycle that would otherwise be an unbounded walk.
const MAX_SUPERSESSIONS_FOLLOWED: usize = 8;

/// A paused viewer outlives the pump at agent EOF. The writer holds only
/// a weak reference, and wakes us once when its last charged frame drops.
struct PendingEnd {
    screen: Weak<Mutex<TermScreen>>,
    term_id: Arc<str>,
    reason: String,
}

impl OnDrain for PendingEnd {
    fn drained(self: Arc<Self>) {
        // Never enter the screen synchronously from a frame destructor.
        // The pump and RTC writer both run on Tokio. Synchronous callers
        // (notably test carriers) can drop the final frame outside it.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn_blocking(move || self.finish());
        } else {
            std::thread::spawn(move || self.finish());
        }
    }
}

impl PendingEnd {
    fn finish(self: Arc<Self>) {
        let Some(screen) = self.screen.upgrade() else {
            return;
        };
        let mut screen = screen.lock().unwrap();
        // A replacement may have started after the notification was taken.
        if screen.attached.iter().any(|client| {
            client
                .ending
                .as_ref()
                .is_some_and(|end| Arc::ptr_eq(end, &self))
        }) {
            screen.resume_rtc(&self.term_id);
        }
    }
}

struct DeferredReset {
    screen: Weak<Mutex<TermScreen>>,
    term_id: Arc<str>,
    marker: Arc<()>,
    client_id: String,
}

impl DeferredReset {
    fn finish(self, attempt: Result<Arc<TerminalSnapshotReservation>, SnapshotBusy>) {
        let Some(screen) = self.screen.upgrade() else {
            return;
        };
        let mut screen = screen.lock().unwrap();
        let Some(index) = screen.index_of_session(&self.client_id) else {
            return;
        };
        let client = &screen.attached[index];
        if !client.sender.events_are_live()
            || wss_lane(&client.sender).is_none_or(TerminalSnapshotLane::is_stopped)
            || !self.is_pending(client)
        {
            return;
        }
        let reservation = match attempt {
            Ok(reservation) if !reservation.is_expired() => reservation,
            Ok(_) => return,
            Err(_ordering) => {
                client.sender.push(json!({"type":"attachment_error","reason":crate::api::ApiError::SnapshotBusy.code()}));
                screen.attached.remove(index);
                return;
            }
        };
        let total = screen.total;
        let snapshot = screen.wss_snapshot();
        let client = &mut screen.attached[index];
        let Ok(data) = snapshot else {
            // The WSS sink supplies the original attach ID and the wire reason.
            client.sender.push(json!({"type":"attachment_error"}));
            screen.attached.remove(index);
            return;
        };
        if !client.sender.push_terminal_snapshot(
            json!({"type":"term.reset","term_id":&*self.term_id,"data":data,"cursor":total}),
            reservation,
        ) {
            screen.attached.remove(index);
            return;
        }
        client.sent_cursor = total;
        client.acked_cursor = total;
        client.sent_ack = false;
        client.paused = false;
        let credit = client.wss.as_mut().expect("WSS reset");
        credit.last_reset = Some(std::time::Instant::now());
        credit.pending = None;
    }

    fn is_pending(&self, client: &AttachedClient) -> bool {
        client
            .wss
            .as_ref()
            .and_then(|credit| credit.pending.as_ref())
            .is_some_and(|pending| Arc::ptr_eq(&pending.marker, &self.marker))
    }
}

/// One tab's screen, shared by everything that reads or writes it.
///
/// Clone it to hold it: the app mutex is taken only long enough to clone a
/// handle out of the registry, and every read and write below happens with
/// that mutex released. The term id travels with the handle because every push
/// the screen makes is keyed by it, and a screen keyed by one tab is never
/// pushed under another's name.
#[derive(Clone)]
pub struct ScreenHandle {
    term_id: Arc<str>,
    screen: Arc<Mutex<TermScreen>>,
    size_snapshot: Arc<AtomicU32>,
    // Serializes attachment/child viewport effects without holding the model lock.
    attachment_gate: Arc<Mutex<()>>,
}

/// Allocation identity without keeping the terminal buffer alive.
#[derive(Clone)]
pub(crate) struct ScreenIdentity(Weak<Mutex<TermScreen>>);

impl PartialEq for ScreenIdentity {
    fn eq(&self, other: &Self) -> bool {
        self.0.ptr_eq(&other.0)
    }
}

impl Eq for ScreenIdentity {}

/// What a client needs to render a screen it has just attached to.
pub struct AttachSnapshot {
    pub snapshot: String,
    pub cursor: u64,
    pub cols: u16,
    pub rows: u16,
}

impl ScreenHandle {
    pub(crate) fn identity(&self) -> ScreenIdentity {
        ScreenIdentity(Arc::downgrade(&self.screen))
    }

    /// Registration identity without acquiring either screen's lock.
    pub(crate) fn same_screen(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.screen, &other.screen)
    }

    pub fn new(term_id: &str, cols: u16, rows: u16) -> ScreenHandle {
        let screen = TermScreen::new(cols, rows);
        ScreenHandle {
            term_id: Arc::from(term_id),
            size_snapshot: Arc::clone(&screen.size_snapshot),
            screen: Arc::new(Mutex::new(screen)),
            attachment_gate: Arc::new(Mutex::new(())),
        }
    }

    /// Register `sender` for live output and hand back what it should render.
    ///
    /// Registration and snapshot happen under one acquisition of the screen's
    /// own lock, which is what makes them atomic: the pump feeds through the
    /// same lock, so no byte can land between the snapshot this client renders
    /// and the cursor it is told to resume from.
    ///
    /// `viewport` is the grid the client is looking at, or `None` for a dead
    /// tab — a retained screen is the last thing its agent painted and is never
    /// reflowed to fit a browser window that arrived after it died.
    ///
    /// A handle cloned before a carry lands where that carry took its clients:
    /// the walk asks each screen for its successor and registers on the first
    /// that has none, under the same acquisition that asked — which is the
    /// acquisition a carry takes to drain it, so an attach is on one screen or
    /// the other and never between them. One lock at a time, all the way down.
    #[cfg(test)]
    pub fn attach(&self, sender: &SessionSender, viewport: Option<(u16, u16)>) -> AttachSnapshot {
        self.attach_checked(sender, viewport).unwrap()
    }

    pub(crate) fn attach_checked(
        &self,
        sender: &SessionSender,
        viewport: Option<(u16, u16)>,
    ) -> Result<AttachSnapshot, SnapshotTooLarge> {
        let _attachment = self.attachment_gate.lock().unwrap();
        if !attach_is_live(sender) {
            return Ok(Self::inactive_reading(&self.screen.lock().unwrap(), sender));
        }
        self.attach_inner(sender, viewport)
    }

    // The caller owns attachment_gate; terminal child I/O happens before this
    // method acquires the screen model lock.
    fn attach_inner(
        &self,
        sender: &SessionSender,
        viewport: Option<(u16, u16)>,
    ) -> Result<AttachSnapshot, SnapshotTooLarge> {
        let mut here = self.clone();
        let mut followed = 0;
        loop {
            let onward = {
                let mut screen = here.screen.lock().unwrap();
                let onward = (followed < MAX_SUPERSESSIONS_FOLLOWED)
                    .then(|| screen.superseded_by.clone())
                    .flatten();
                match onward {
                    Some(onward) => onward,
                    None => {
                        // Registration is admitted at this check under the model
                        // lock. A later replacement retires its delivery proof.
                        if !attach_is_live(sender) {
                            return Ok(Self::inactive_reading(&screen, sender));
                        }
                        if let Some((cols, rows)) = viewport {
                            if (screen.cols, screen.rows) != (cols, rows) {
                                screen.set_size(cols, rows);
                            }
                        }
                        return Self::capture_attachment(&mut screen, &here.term_id, sender);
                    }
                }
            };
            here = onward;
            followed += 1;
        }
    }

    fn capture_attachment(
        screen: &mut TermScreen,
        term_id: &str,
        sender: &SessionSender,
    ) -> Result<AttachSnapshot, SnapshotTooLarge> {
        if wss_lane(sender).is_none() {
            screen.register(term_id, sender);
            return Ok(Self::reading(screen));
        }
        let snapshot = screen.wss_snapshot()?;
        screen.register(term_id, sender);
        Ok(Self::reading_with(screen, snapshot))
    }

    fn inactive_reading(screen: &TermScreen, sender: &SessionSender) -> AttachSnapshot {
        if wss_lane(sender).is_some() {
            return Self::reading_with(screen, String::new());
        }
        Self::reading(screen)
    }

    /// The screen as it stands, for a client that is not attaching to it.
    pub fn snapshot(&self) -> AttachSnapshot {
        Self::reading(&self.screen.lock().unwrap())
    }

    fn reading(screen: &TermScreen) -> AttachSnapshot {
        Self::reading_with(screen, screen.snapshot())
    }

    fn reading_with(screen: &TermScreen, snapshot: String) -> AttachSnapshot {
        AttachSnapshot {
            snapshot,
            cursor: screen.total,
            cols: screen.cols,
            rows: screen.rows,
        }
    }

    /// The last completed grid resize, without waiting for screen painting.
    /// Packing both dimensions into one atomic keeps the pair coherent.
    pub fn size(&self) -> (u16, u16) {
        let packed = self.size_snapshot.load(Ordering::Acquire);
        ((packed >> 16) as u16, packed as u16)
    }

    /// Record how far a client has applied, resyncing it if it has drained.
    pub fn ack(&self, session_id: &str, cursor: u64) {
        let mut screen = self.screen.lock().unwrap();
        screen.ack(&self.term_id, session_id, cursor);
        self.queue_wss_resets(&mut screen);
    }

    /// Drop a client from this screen.
    pub fn detach(&self, session_id: &str) {
        self.screen
            .lock()
            .unwrap()
            .attached
            .retain(|client| client.sender.session_id() != session_id);
    }

    /// Release dead exact event bindings without closing the PTY or screen.
    pub(crate) fn prune_closed_clients(&self) {
        self.screen
            .lock()
            .unwrap()
            .attached
            .retain(|client| client.sender.events_are_live());
    }

    /// The pump's write: PTY bytes into the model and the coalescing buffer.
    /// Answers whether the screen is still open — a closed screen is the
    /// pump's signal to stop, because its tab is gone and its child may not
    /// be for a while.
    pub fn feed(&self, chunk: &[u8]) -> bool {
        let mut screen = self.screen.lock().unwrap();
        screen.process(chunk);
        screen.is_open()
    }

    /// The pump's tick: whatever has accumulated, as one frame per client.
    /// Answers whether the screen is still open, as [`Self::feed`] does.
    pub fn flush(&self) -> bool {
        let mut screen = self.screen.lock().unwrap();
        screen.flush(&self.term_id);
        self.queue_wss_resets(&mut screen);
        screen.is_open()
    }

    fn queue_wss_resets(&self, screen: &mut TermScreen) {
        for client in &mut screen.attached {
            if !client.paused || !client.sent_ack || client.acked_cursor < client.sent_cursor {
                continue;
            }
            let Some(credit) = &mut client.wss else {
                continue;
            };
            if credit.pending.is_some() {
                continue;
            }
            let interest = client
                .sender
                .terminal_interest()
                .expect("WSS interest")
                .clone();
            let lane = interest
                .snapshots
                .as_ref()
                .expect("WSS snapshot lane")
                .clone();
            let marker = Arc::new(());
            let reset = DeferredReset {
                screen: Arc::downgrade(&self.screen),
                term_id: self.term_id.clone(),
                marker: marker.clone(),
                client_id: client.sender.session_id().into(),
            };
            let delay = credit.last_reset.map(|last| {
                Duration::from_millis(TERM_SNAPSHOT_MIN_INTERVAL_MS).saturating_sub(last.elapsed())
            });
            let task = lane.runtime.clone().spawn(async move {
                if let Some(delay) = delay.filter(|delay| !delay.is_zero()) {
                    tokio::time::sleep(delay).await;
                }
                let attempt = match lane.reserve(&interest).await {
                    Ok(reservation) => Ok(reservation),
                    Err(SnapshotWaitError::Busy(ordering)) => Err(ordering),
                    Err(SnapshotWaitError::Cancelled) => return,
                };
                let _ = lane
                    .runtime
                    .spawn_blocking(move || reset.finish(attempt))
                    .await;
            });
            credit.pending = Some(PendingReset {
                marker,
                task: task.abort_handle(),
            });
        }
    }

    /// A new session is painting here: blank the parser and resync every
    /// attached client. The cursor is NEVER reset — client dedupe rides it, so
    /// a replacement process continues the numbering its predecessor left.
    pub fn restart(&self) {
        let mut screen = self.screen.lock().unwrap();
        // A replacement takes precedence over an undelivered final screen.
        // Keep the byte charges, but start the new session at its own baseline.
        let total = screen.total;
        for client in &mut screen.attached {
            if client.ending.take().is_some() {
                client.paused = false;
                client.waiting_for_ack = false;
                client.acked_cursor = total;
            }
        }
        screen.parser = vt100::Parser::new(screen.rows, screen.cols, 2000);
        screen.pending.clear();
        // This reset resyncs every attached client, so a snapshot a previous
        // session's flood left owing is already paid.
        screen.snapshot_due = false;
        screen.reset_rtc(&self.term_id);
        screen.pause_wss_for_restart();
        self.queue_wss_resets(&mut screen);
    }

    /// Take the clients waiting on `waiting` — and the viewport they are
    /// rendering at — onto this screen, and leave that screen pointing here so
    /// a client still on its way finds them. Answers whether anyone was
    /// carried: a waiting screen everybody has left has no viewport to adopt,
    /// and this screen keeps the grid it was born with.
    ///
    /// Two screens are never locked at once: the waiting screen is drained
    /// under its own lock, which is released before this one is taken.
    pub fn carry_clients_from(&self, waiting: &ScreenHandle) -> bool {
        let (carried, cols, rows) = {
            let mut waiting = waiting.screen.lock().unwrap();
            let carried = std::mem::take(&mut waiting.attached);
            waiting.superseded_by = Some(self.clone());
            (carried, waiting.cols, waiting.rows)
        };
        if carried.is_empty() {
            return false;
        }
        let mut screen = self.screen.lock().unwrap();
        screen.set_size(cols, rows);
        for client in &carried {
            screen.register(&self.term_id, &client.sender);
            if client.wss.is_some() {
                if let Some(index) = screen.index_of_session(client.sender.session_id()) {
                    // The agent's new stream has no inherited output debt.
                    screen.attached[index].sent_ack = true;
                }
            }
        }
        true
    }

    /// Tell every attached client this terminal ended, and why — and every
    /// client that arrives afterwards the same thing. The screen is finished:
    /// its tab is gone, and nothing will paint it or close it again.
    ///
    /// Bounded by construction — one close per client and no writer wait
    /// while a caller has the app mutex in hand.
    pub fn close(&self, reason: &str) {
        self.screen.lock().unwrap().close(&self.term_id, reason);
    }

    /// Tell every attached client the process painting here ended, and why.
    ///
    /// The screen STAYS, and so do its clients: a retained grid is the last
    /// thing an agent painted, and the browser that is watching it must still
    /// be watching when the session that replaces it starts painting.
    pub fn session_ended(&self, reason: &str) {
        let mut screen = self.screen.lock().unwrap();
        // There is no next pump tick to pay a rate-limited flood snapshot.
        screen.last_flood_snapshot_at = None;
        screen.flush(&self.term_id);
        self.queue_wss_resets(&mut screen);
        let closed = closed_payload(&self.term_id, reason);
        for client in &mut screen.attached {
            if client.wss.is_some() || !client.paused {
                client.sender.push(closed.clone());
                continue;
            }
            let end = Arc::new(PendingEnd {
                screen: Arc::downgrade(&self.screen),
                term_id: self.term_id.clone(),
                reason: reason.into(),
            });
            client.unsent.on_drain(&end);
            client.ending = Some(end);
        }
    }

    /// The last words on this screen: its final non-empty lines, trimmed and
    /// bounded. `None` for a harness that painted nothing worth repeating.
    pub fn epitaph(&self) -> Option<String> {
        const MAX_LINES: usize = 3;
        const MAX_CHARS: usize = 240;
        let contents = self.screen.lock().unwrap().parser.screen().contents();
        let mut lines: Vec<&str> = contents
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect();
        if lines.is_empty() {
            return None;
        }
        let tail = lines.split_off(lines.len().saturating_sub(MAX_LINES));
        let mut said = tail.join(" · ");
        if said.chars().count() > MAX_CHARS {
            said = said.chars().take(MAX_CHARS).collect::<String>() + "…";
        }
        Some(said)
    }

    /// How many clients are watching. Tests only: production asks the questions
    /// above, which each answer for themselves.
    #[cfg(test)]
    pub fn attached(&self) -> usize {
        self.screen.lock().unwrap().attached.len()
    }

    #[cfg(test)]
    pub(crate) fn pending_wss_reset(&self) -> Option<tokio::task::AbortHandle> {
        let screen = self.screen.lock().unwrap();
        screen
            .attached
            .iter()
            .filter(|client| client.paused)
            .find_map(|client| Some(client.wss.as_ref()?.pending.as_ref()?.task.clone()))
    }

    /// Hold this screen's lock until the returned guard is dropped. Tests
    /// only: it is how a test parks a screen where a flooding pump would park
    /// it and proves the rest of the daemon answers anyway.
    #[cfg(test)]
    pub fn hold(&self) -> HeldScreen<'_> {
        HeldScreen(self.screen.lock().unwrap())
    }

    /// Which sessions are watching, in attach order. Tests only.
    #[cfg(test)]
    pub fn attached_sessions(&self) -> Vec<String> {
        self.screen
            .lock()
            .unwrap()
            .attached
            .iter()
            .map(|client| client.sender.session_id().to_string())
            .collect()
    }

    /// The live cursor. Tests only, for the same reason.
    #[cfg(test)]
    pub fn cursor(&self) -> u64 {
        self.screen.lock().unwrap().total
    }
}

/// A tab's terminal and the grid it paints into, taken out of the registry
/// together so both can be written to with the app mutex released.
///
/// A PTY write blocks when the child stops draining, so it is the other thing
/// that must never happen under the app mutex — and the resize below is two
/// writes that have to agree, the ioctl the child reads and the grid the
/// clients render.
#[derive(Clone)]
pub struct TerminalHandle {
    session: Arc<dyn AgentSession>,
    screen: ScreenHandle,
}

impl TerminalHandle {
    /// The handle for a session that offers a terminal, or `None` for one that
    /// does not — the terminal is a capability, and a grid without one is a
    /// screen nothing can ever paint.
    pub fn of(
        session: &Arc<dyn AgentSession>,
        screen: &Option<ScreenHandle>,
    ) -> Option<TerminalHandle> {
        let screen = screen.as_ref()?;
        session.terminal()?;
        Some(TerminalHandle {
            session: Arc::clone(session),
            screen: screen.clone(),
        })
    }

    pub fn screen(&self) -> &ScreenHandle {
        &self.screen
    }

    fn terminal(&self) -> &dyn TerminalView {
        self.session
            .terminal()
            .expect("a handle is only built for a session that offers a terminal")
    }

    /// Tell the child its window changed. The grid is the caller's half.
    fn tell_child(&self, cols: u16, rows: u16) -> Result<(), String> {
        self.terminal()
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())
    }

    /// Match the child to the grid its clients are watching. A child that
    /// refuses the ioctl is not the caller's business: it is dying, and its
    /// clients still get the screen it dies on.
    fn fit_child(&self, cols: u16, rows: u16) {
        let _ = self.tell_child(cols, rows);
    }

    /// Match the child to the grid this screen already stands at — the one
    /// clients were carried onto it watching, or the one a retained screen was
    /// painted at before the session that replaces it started.
    pub fn fit_child_to_screen(&self) {
        let (cols, rows) = self.screen.size();
        self.fit_child(cols, rows);
    }

    /// Forward a human's keystrokes to the child, untouched.
    pub fn write_input(&self, bytes: &[u8]) -> Result<(), String> {
        self.terminal()
            .write_input(bytes)
            .map_err(|e| e.to_string())
    }

    /// Resize the child and the grid together. A TUI draws to the size it was
    /// told, so the two must never disagree.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        self.tell_child(cols, rows)?;
        self.screen.screen.lock().unwrap().set_size(cols, rows);
        Ok(())
    }

    /// Show this terminal to a client: match the child to the viewport it is
    /// looking at, register it for live output, and hand back what it should
    /// render. `viewport` is `None` for a dead tab, whose retained screen is
    /// the last thing its agent painted.
    #[cfg(test)]
    pub fn attach(&self, sender: &SessionSender, viewport: Option<(u16, u16)>) -> AttachSnapshot {
        self.attach_checked(sender, viewport).unwrap()
    }

    pub(crate) fn attach_checked(
        &self,
        sender: &SessionSender,
        viewport: Option<(u16, u16)>,
    ) -> Result<AttachSnapshot, SnapshotTooLarge> {
        let _attachment = self.screen.attachment_gate.lock().unwrap();
        // This check admits the resize. If replacement wins first, it cannot
        // start; replacement after admission does not cancel an in-flight ioctl.
        if !attach_is_live(sender) {
            return Ok(ScreenHandle::inactive_reading(
                &self.screen.screen.lock().unwrap(),
                sender,
            ));
        }
        if let Some((cols, rows)) = viewport {
            if self.screen.size() != (cols, rows) {
                self.fit_child(cols, rows);
            }
        }
        self.screen.attach_inner(sender, viewport)
    }
}

/// A screen's lock, held open by a test. The guard is the whole point: it is
/// never read, it is held.
#[cfg(test)]
pub struct HeldScreen<'a>(#[allow(dead_code)] std::sync::MutexGuard<'a, TermScreen>);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::carrier::testing::{on_each_wire, sealed_wire, Wire};

    /// Two screens are never locked at once. A spawn carries the clients that
    /// were waiting for it onto the screen it just made, and if it held the
    /// waiting screen while it waited for the new one, two spawns racing
    /// through the same pair would deadlock the daemon. The waiting screen is
    /// drained and released first.
    #[test]
    fn carrying_clients_between_two_screens_holds_one_lock_at_a_time() {
        let (sender, _pushes, _key) = SessionSender::observable("waiting-client");
        let waiting = ScreenHandle::new("agent:carried", 90, 25);
        waiting.attach(&sender, None);
        let born = ScreenHandle::new("agent:carried", 80, 24);

        // The destination is busy — a flood, a snapshot, a slow client.
        let held = born.hold();
        let carrying = {
            let born = born.clone();
            let waiting = waiting.clone();
            std::thread::spawn(move || born.carry_clients_from(&waiting))
        };

        // The drain is polled, not sampled: the carry has only been spawned,
        // so a single reading proves nothing about ordering. Every poll takes
        // the source screen's lock while the destination stays held, which is
        // the property under test — a carry that held both would wedge this
        // loop and the timeout below would fire.
        let (answered, answers) = std::sync::mpsc::channel();
        let source = waiting.clone();
        std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while source.attached() > 0 && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            let _ = answered.send(source.attached());
        });
        assert_eq!(
            answers
                .recv_timeout(Duration::from_secs(10))
                .expect("the source screen is free while the destination is waited on"),
            0,
            "the waiting screen is drained before the new one is locked"
        );

        drop(held);
        carrying.join().expect("the carry completes");
        assert_eq!(
            born.attached_sessions(),
            vec!["waiting-client".to_string()],
            "the client it was holding is on the new screen"
        );
        assert_eq!(
            born.size(),
            (90, 25),
            "at the viewport it was already rendering at"
        );
    }

    /// An attach clones its handle under the app mutex and registers with it
    /// released, so a spawn can carry that screen's clients away in between.
    /// The client that arrives late belongs with the ones it was attaching
    /// beside: left where it landed it would be on a screen nothing feeds and
    /// nothing closes, blank until the human remounted the tab.
    #[test]
    fn a_late_attach_lands_on_the_screen_its_clients_were_carried_to() {
        let waiting = ScreenHandle::new("agent:late", 90, 25);
        // What an attach already in flight is holding.
        let in_flight = waiting.clone();
        let born = ScreenHandle::new("agent:late", 80, 24);
        born.carry_clients_from(&waiting);

        let (sender, mut pushes, session_key) = SessionSender::observable("late-client");
        in_flight.attach(&sender, Some((90, 25)));

        assert_eq!(
            waiting.attached(),
            0,
            "the drained screen took a client nothing would ever feed"
        );
        assert_eq!(
            born.attached_sessions(),
            vec!["late-client".to_string()],
            "the late client is where its fellow clients went"
        );
        born.feed(b"SECOND-SESSION");
        born.flush();
        let seen = drain_pushes(&mut pushes, &session_key);
        assert!(
            output_text(&seen, "agent:late").contains("SECOND-SESSION"),
            "and hears what the new session paints: {seen:?}"
        );
    }

    /// A session ending is not a screen ending. The grid is the last thing that
    /// agent painted, the clients watching it are the ones the replacement must
    /// paint to, and a client mounting the dead tab in between is registered
    /// like any other — the restart is what wipes them all to the new session.
    #[test]
    fn a_screen_whose_session_ended_takes_the_session_that_replaces_it() {
        let (watching, mut watching_pushes, watching_key) = SessionSender::observable("watching");
        let screen = ScreenHandle::new("agent:restarted", 80, 24);
        screen.attach(&watching, None);
        screen.session_ended("agent_session_ended");
        assert_eq!(
            screen.attached(),
            1,
            "the client stays for the session that replaces this one"
        );

        let (mounting, mut mounting_pushes, mounting_key) = SessionSender::observable("mounting");
        screen.attach(&mounting, None);
        assert_eq!(
            screen.attached(),
            2,
            "and a client mounting the dead tab is taken, not refused"
        );

        screen.restart();
        screen.feed(b"SECOND-SESSION");
        screen.flush();
        for (pushes, key) in [
            (&mut watching_pushes, &watching_key),
            (&mut mounting_pushes, &mounting_key),
        ] {
            let seen = drain_pushes(pushes, key);
            assert!(
                output_text(&seen, "agent:restarted").contains("SECOND-SESSION"),
                "both hear the session that replaced it: {seen:?}"
            );
        }
    }

    /// A closed screen is finished: its tab is gone, and nothing will paint it
    /// or close it again. The client whose attach was in flight when that
    /// happened hears the same words its fellow clients heard, rather than
    /// being left holding a live-looking grid forever.
    #[test]
    fn a_client_attaching_to_a_closed_screen_is_told_it_closed() {
        let screen = ScreenHandle::new("term-1", 80, 24);
        let in_flight = screen.clone();
        screen.close("closed");

        let (sender, mut pushes, session_key) = SessionSender::observable("late-client");
        in_flight.attach(&sender, Some((80, 24)));

        assert_eq!(
            screen.attached(),
            0,
            "a screen nothing will close again took a client anyway"
        );
        let seen = drain_pushes(&mut pushes, &session_key);
        assert!(
            seen.iter()
                .any(|push| push["type"] == "term.closed" && push["reason"] == "closed"),
            "the late client is told the terminal is gone: {seen:?}"
        );
    }

    /// A waiting screen everyone has left stays in the registry for the client
    /// whose attach is already holding it, so a spawn can inherit it empty. It
    /// has no viewport to hand on then: the new screen keeps the grid it was
    /// born with, and the child is told nothing.
    #[test]
    fn carrying_from_a_screen_everyone_left_adopts_no_viewport() {
        let waiting = ScreenHandle::new("agent:unwatched", 90, 25);
        let (sender, _pushes, _key) = SessionSender::observable("left");
        waiting.attach(&sender, Some((90, 25)));
        waiting.detach("left");
        let born = ScreenHandle::new("agent:unwatched", 120, 40);

        assert!(!born.carry_clients_from(&waiting), "nobody was carried");
        assert_eq!(born.size(), (120, 40), "the grid Build chose stands");

        let (late, _pushes, _key) = SessionSender::observable("late");
        waiting.attach(&late, Some((90, 25)));
        assert_eq!(
            born.attached_sessions(),
            vec!["late".to_string()],
            "the carry still points a late attach at the screen it superseded"
        );
    }

    /// A close is the end of watching, not just a word: the clients are let go
    /// with it, and the pump that feeds the screen is told to stop. A retired
    /// tab's child may keep painting until its kill lands, and every byte it
    /// paints would otherwise be pushed to clients that were just told the
    /// terminal is gone.
    #[test]
    fn closing_a_screen_lets_its_clients_go_and_stops_its_pump() {
        let screen = ScreenHandle::new("term-1", 80, 24);
        let (sender, mut pushes, session_key) = SessionSender::observable("watching");
        screen.attach(&sender, Some((80, 24)));
        assert!(screen.feed(b"before"), "an open screen keeps its pump");

        screen.close("closed");

        assert_eq!(screen.attached(), 0, "a closed screen keeps nobody");
        assert!(
            !screen.feed(b"after"),
            "the pump is told the screen closed under it"
        );
        assert!(!screen.flush(), "and so is its tick");
        let seen = drain_pushes(&mut pushes, &session_key);
        assert!(
            seen.iter().all(|push| push["type"] != "term.output"),
            "nothing painted after the close reaches the client: {seen:?}"
        );
    }

    /// The bytes one `term.output` push carries.
    fn b64decode(data: &str) -> Vec<u8> {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD
            .decode(data)
            .expect("the bridge encodes what it pushes")
    }

    /// The concatenated bytes of every `term.output` push for `term_id`.
    fn output_text(pushes: &[Value], term_id: &str) -> String {
        let mut bytes = Vec::new();
        for push in pushes {
            if push["type"] == "term.output" && push["term_id"] == term_id {
                bytes.extend_from_slice(&b64decode(push["data"].as_str().unwrap()));
            }
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }

    /// Drain every decrypted push a test sender has captured so far.
    fn drain_pushes(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        session_key: &str,
    ) -> Vec<Value> {
        let mut seen = Vec::new();
        while let Ok(message) = rx.try_recv() {
            seen.push(SessionSender::decrypt_push(session_key, &message));
        }
        seen
    }

    /// A screen with one observable client attached, ready to flush.
    ///
    /// The rate-limit window is widened far past the production 100 ms: a debug
    /// build parsing 128 KB through vt100 on a machine running the whole suite
    /// in parallel can itself outlast the real window, which would let a test
    /// about suppression watch a legitimate snapshot go out. Every test that
    /// needs the window to reopen says so with `backdate_last_flood_snapshot`.
    const HELD_FLOOD_WINDOW: Duration = Duration::from_secs(60);

    fn flooded_screen() -> (
        TermScreen,
        tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        String,
    ) {
        flooded_screen_on(sealed_wire)
    }

    fn flooded_screen_on(
        open: fn(&str) -> Wire,
    ) -> (
        TermScreen,
        tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        String,
    ) {
        let (sender, pushes, session_key) = open("flood-client");
        let mut screen = TermScreen::new(80, 24);
        screen.snapshot_min_interval = HELD_FLOOD_WINDOW;
        screen.register("term-1", &sender);
        (screen, pushes, session_key)
    }

    /// More than one flush's worth of backlog: enough to cross the collapse
    /// threshold on its own.
    fn flood_chunk() -> Vec<u8> {
        vec![b'x'; TERM_SNAPSHOT_THRESHOLD + 1]
    }

    /// A flood produces an over-threshold backlog every 10 ms tick. Collapsing
    /// each one to a full-screen snapshot is ~100 screens/sec through the relay,
    /// which head-of-line-blocks everything behind it. The first collapse goes
    /// out; the next one inside the rate-limit window drops its backlog and
    /// sends nothing at all.
    #[test]
    fn a_second_flood_collapse_inside_the_window_sends_nothing() {
        let (mut screen, mut pushes, session_key) = flooded_screen();

        screen.process(&flood_chunk());
        screen.flush("term-1");
        let first = drain_pushes(&mut pushes, &session_key);
        assert_eq!(first.len(), 1, "the first collapse goes out: {first:?}");
        assert_eq!(first[0]["type"], "term.reset", "{first:?}");

        screen.process(&flood_chunk());
        screen.flush("term-1");
        let second = drain_pushes(&mut pushes, &session_key);
        assert!(
            second.is_empty(),
            "a collapse inside the rate-limit window sends nothing: {second:?}"
        );
        assert!(
            screen.pending.is_empty(),
            "the dropped backlog is cleared, not carried into the next flush"
        );
        assert!(
            screen.snapshot_due,
            "dropping bytes owes the client a resync snapshot"
        );
    }

    /// The tail of a flood is the part a human actually reads. Once the window
    /// reopens, the owed snapshot goes out on the next flush even if barely any
    /// bytes arrived in that tick — otherwise the last screen of a flood is the
    /// one that never ships.
    #[test]
    fn the_owed_snapshot_ships_once_the_window_reopens() {
        let (mut screen, mut pushes, session_key) = flooded_screen();

        screen.process(&flood_chunk());
        screen.flush("term-1");
        screen.process(&flood_chunk());
        screen.flush("term-1");
        drain_pushes(&mut pushes, &session_key);
        assert!(screen.snapshot_due);

        screen.backdate_last_flood_snapshot(HELD_FLOOD_WINDOW + Duration::from_millis(10));
        let cursor_before_tail = screen.total;
        screen.process(b"tail");
        screen.flush("term-1");

        let tail = drain_pushes(&mut pushes, &session_key);
        assert_eq!(tail.len(), 1, "exactly one resync frame: {tail:?}");
        assert_eq!(tail[0]["type"], "term.reset", "{tail:?}");
        assert_eq!(
            tail[0]["cursor"].as_u64().unwrap(),
            cursor_before_tail + 4,
            "the snapshot carries the live cursor: {tail:?}"
        );
        assert!(!screen.snapshot_due, "the debt is settled");

        // An empty tick after the debt is settled sends nothing.
        screen.flush("term-1");
        assert!(drain_pushes(&mut pushes, &session_key).is_empty());
    }

    /// Raw `term.output` bytes must be contiguous — the client applies them by
    /// cursor. Once a flood-collapse has dropped bytes, raw output would paint
    /// a garbled screen, so nothing but the resync snapshot may go out until the
    /// debt is settled.
    #[test]
    fn no_raw_output_ships_between_a_dropped_backlog_and_its_resync() {
        let (mut screen, mut pushes, session_key) = flooded_screen();

        screen.process(&flood_chunk());
        screen.flush("term-1");
        screen.process(&flood_chunk());
        screen.flush("term-1");
        assert!(screen.snapshot_due);
        drain_pushes(&mut pushes, &session_key);

        // Small ticks while the debt stands: each one is dropped silently.
        for _ in 0..5 {
            screen.process(b"garble");
            screen.flush("term-1");
        }
        screen.backdate_last_flood_snapshot(HELD_FLOOD_WINDOW + Duration::from_millis(10));
        screen.process(b"garble");
        screen.flush("term-1");

        let seen = drain_pushes(&mut pushes, &session_key);
        assert!(
            seen.iter().all(|push| push["type"] != "term.output"),
            "no raw output crosses a gap in the byte stream: {seen:?}"
        );
        assert_eq!(
            seen.iter()
                .filter(|push| push["type"] == "term.reset")
                .count(),
            1,
            "one resync closes the gap: {seen:?}"
        );
    }

    /// The ordinary case — a prompt, a command, some output — is untouched by
    /// the flood rate limit: raw frames with advancing cursors, no snapshots.
    #[test]
    fn small_steady_output_still_ships_raw_with_advancing_cursors() {
        let (mut screen, mut pushes, session_key) = flooded_screen();

        for line in ["one\r\n", "two\r\n", "three\r\n"] {
            screen.process(line.as_bytes());
            screen.flush("term-1");
        }

        let seen = drain_pushes(&mut pushes, &session_key);
        assert_eq!(seen.len(), 3, "one frame per flush: {seen:?}");
        assert!(
            seen.iter().all(|push| push["type"] == "term.output"),
            "small output never collapses to a snapshot: {seen:?}"
        );
        let cursors: Vec<u64> = seen
            .iter()
            .map(|push| push["cursor"].as_u64().unwrap())
            .collect();
        assert_eq!(cursors, vec![5, 10, 17], "{seen:?}");
        assert_eq!(output_text(&seen, "term-1"), "one\r\ntwo\r\nthree\r\n");
    }

    /// One chunk of output well under the flood-collapse threshold, so a flush
    /// of it ships as raw `term.output`. Sixteen of them exceed the unacked
    /// budget — the ack tests count in these.
    const ACK_TEST_CHUNK: usize = 100 * 1024;

    fn chunk_of(bytes: usize) -> Vec<u8> {
        vec![b'x'; bytes]
    }

    /// One client's capture: everything the bridge pushed to it, and the
    /// session key those pushes decrypt with.
    type ClientCapture = (
        tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        String,
    );

    /// A screen with two observable clients attached, each with its own capture.
    fn two_client_screen() -> (TermScreen, ClientCapture, ClientCapture) {
        let (first_sender, first_pushes, first_key) = SessionSender::observable("client-one");
        let (second_sender, second_pushes, second_key) = SessionSender::observable("client-two");
        let mut screen = TermScreen::new(80, 24);
        screen.snapshot_min_interval = HELD_FLOOD_WINDOW;
        screen.register("term-1", &first_sender);
        screen.register("term-1", &second_sender);
        (
            screen,
            (first_pushes, first_key),
            (second_pushes, second_key),
        )
    }

    /// Push one chunk and flush it, then have `acking` acknowledge everything
    /// the screen has produced so far.
    fn flush_chunk_acked_by(screen: &mut TermScreen, acking: &str) {
        screen.process(&chunk_of(ACK_TEST_CHUNK));
        screen.flush("term-1");
        screen.ack("term-1", acking, screen.total);
    }

    /// A client that acknowledges what it received is keeping up by definition,
    /// so nothing about flow control may interrupt its stream — however much
    /// output flows through it.
    #[test]
    fn a_client_that_keeps_acking_keeps_receiving_raw_output() {
        let (mut screen, (mut pushes, session_key), _) = two_client_screen();

        for _ in 0..16 {
            flush_chunk_acked_by(&mut screen, "client-one");
        }

        let seen = drain_pushes(&mut pushes, &session_key);
        assert_eq!(seen.len(), 16, "every flush reached the client: {seen:?}");
        assert!(
            seen.iter().all(|push| push["type"] == "term.output"),
            "an acking client is never resynced out of the raw stream: {seen:?}"
        );
        assert_eq!(
            seen.last().unwrap()["cursor"].as_u64().unwrap(),
            screen.total
        );
    }

    /// A client whose acks stop is a client that is not draining: its frames are
    /// piling up in the bridge's channel and the relay's queue, and every frame
    /// behind them — the liveness ping, the human's keystrokes — waits on the
    /// pile. Past the budget it stops being fed. The other client is a different
    /// connection and must not be slowed by its neighbour.
    #[test]
    fn a_client_that_stops_acking_stops_being_fed_and_the_other_does_not() {
        let (mut screen, (mut silent_pushes, silent_key), (mut acking_pushes, acking_key)) =
            two_client_screen();

        // Both acknowledge the first flush, so neither is exempt as never-acked.
        screen.process(&chunk_of(ACK_TEST_CHUNK));
        screen.flush("term-1");
        screen.ack("term-1", "client-one", screen.total);
        screen.ack("term-1", "client-two", screen.total);
        drain_pushes(&mut silent_pushes, &silent_key);
        drain_pushes(&mut acking_pushes, &acking_key);

        // client-one goes silent while output keeps flowing past the budget.
        for _ in 0..16 {
            flush_chunk_acked_by(&mut screen, "client-two");
        }

        // It is fed until the flush that carries it PAST the budget: ten 100 KiB
        // chunks fit inside a megabyte, the eleventh does not.
        let fits_in_budget = (TERM_UNACKED_BUDGET_BYTES / ACK_TEST_CHUNK as u64) as usize;
        let silent = drain_pushes(&mut silent_pushes, &silent_key);
        assert_eq!(
            silent.len(),
            fits_in_budget,
            "a client past its unacked budget stops being fed: {silent:?}"
        );
        let fed_bytes: u64 = silent
            .iter()
            .map(|push| b64decode(push["data"].as_str().unwrap()).len() as u64)
            .sum();
        assert!(
            fed_bytes <= TERM_UNACKED_BUDGET_BYTES,
            "nothing past the budget went out: {fed_bytes}"
        );

        let acking = drain_pushes(&mut acking_pushes, &acking_key);
        assert_eq!(
            acking.len(),
            16,
            "the client that kept acking kept receiving: {acking:?}"
        );
    }

    /// A paused client drains, acks, and comes back under budget. It missed
    /// frames while paused, so the raw stream it left is no longer contiguous
    /// with what it holds: exactly one snapshot resyncs it, and raw output
    /// resumes from there.
    #[test]
    fn an_ack_under_budget_resyncs_the_paused_client_once_then_resumes_raw_output() {
        let (mut screen, (mut pushes, session_key), _) = two_client_screen();

        screen.process(&chunk_of(ACK_TEST_CHUNK));
        screen.flush("term-1");
        screen.ack("term-1", "client-one", screen.total);
        for _ in 0..16 {
            flush_chunk_acked_by(&mut screen, "client-two");
        }
        drain_pushes(&mut pushes, &session_key);

        // It catches up on everything the bridge has produced.
        let caught_up_at = screen.total;
        screen.ack("term-1", "client-one", caught_up_at);
        let resync = drain_pushes(&mut pushes, &session_key);
        assert_eq!(resync.len(), 1, "exactly one resync frame: {resync:?}");
        assert_eq!(
            resync[0]["type"], "term.reset",
            "the resync is a snapshot, never raw bytes over a gap: {resync:?}"
        );
        assert_eq!(resync[0]["cursor"].as_u64().unwrap(), caught_up_at);

        // A second ack at the same cursor does not resync again.
        screen.ack("term-1", "client-one", caught_up_at);
        assert!(drain_pushes(&mut pushes, &session_key).is_empty());

        // And the stream is raw again.
        flush_chunk_acked_by(&mut screen, "client-one");
        let resumed = drain_pushes(&mut pushes, &session_key);
        assert_eq!(resumed.len(), 1, "{resumed:?}");
        assert_eq!(resumed[0]["type"], "term.output", "{resumed:?}");
    }

    /// Walk one client's frames as that client applies them, and return where
    /// its stream stands afterwards. A `term.reset` replaces the screen and
    /// moves the stream to its own cursor; a `term.output` must begin exactly
    /// where the stream stands, since raw bytes are applied on top of what the
    /// client already holds. A raw frame that starts behind the stream would be
    /// re-applied bytes, one that starts ahead of it a hole — both are the
    /// contiguity break the INVARIANT forbids.
    fn assert_stream_contiguous(frames: &[Value], start: u64) -> u64 {
        let mut applied = start;
        for frame in frames {
            let cursor = frame["cursor"].as_u64().unwrap();
            match frame["type"].as_str().unwrap() {
                "term.reset" => applied = cursor,
                "term.output" => {
                    let bytes = b64decode(frame["data"].as_str().unwrap()).len() as u64;
                    assert_eq!(
                        cursor - bytes,
                        applied,
                        "raw output must begin where the client's stream stands: {frame:?}"
                    );
                    applied = cursor;
                }
                other => panic!("unexpected frame while streaming: {other} in {frame:?}"),
            }
        }
        applied
    }

    /// PTY bytes arrive on their own channel, so an ack can land between a
    /// `process` and the flush that would have shipped it. The resync snapshot
    /// serializes the live screen, which already holds those bytes — so the
    /// next flush must not also hand them to the resumed client as raw output
    /// on top of the screen it just applied.
    #[test]
    fn an_ack_between_a_process_and_its_flush_does_not_replay_the_snapshotted_bytes() {
        let (mut screen, (mut resumed_pushes, resumed_key), (mut acking_pushes, acking_key)) =
            two_client_screen();

        screen.process(&chunk_of(ACK_TEST_CHUNK));
        screen.flush("term-1");
        screen.ack("term-1", "client-one", screen.total);
        screen.ack("term-1", "client-two", screen.total);
        for _ in 0..16 {
            flush_chunk_acked_by(&mut screen, "client-two");
        }
        drain_pushes(&mut resumed_pushes, &resumed_key);
        drain_pushes(&mut acking_pushes, &acking_key);
        let streams_stand_at = screen.total;

        // A chunk lands mid-cycle: processed, not yet flushed, when the paused
        // client's ack arrives and resyncs it.
        screen.process(b"mid-cycle");
        screen.ack("term-1", "client-one", screen.total);
        screen.process(b"after-resync");
        screen.flush("term-1");

        let resumed = drain_pushes(&mut resumed_pushes, &resumed_key);
        assert_eq!(
            assert_stream_contiguous(&resumed, streams_stand_at),
            screen.total,
            "the resumed client ends holding everything the bridge produced: {resumed:?}"
        );

        // The client that never paused keeps its own contiguous raw stream —
        // the mid-cycle bytes are shipped to it, not dropped on the floor.
        let acking = drain_pushes(&mut acking_pushes, &acking_key);
        assert_eq!(
            assert_stream_contiguous(&acking, streams_stand_at),
            screen.total,
            "the client that kept up misses nothing: {acking:?}"
        );
        assert!(
            output_text(&acking, "term-1").contains("mid-cycle"),
            "{acking:?}"
        );
    }

    /// A paused client receives nothing, so the highest cursor it can ever ack
    /// is the last frame it was sent before pausing. A sustained flood runs the
    /// live cursor far past that frame — measuring the resume against the live
    /// cursor would leave the client paused forever, with no frame in existence
    /// that could ever unpause it. Draining everything it was actually sent is
    /// all a paused client can do, and it must be enough: the resync snapshot
    /// covers the withheld gap by construction.
    #[test]
    fn a_paused_client_resumes_after_acking_all_it_was_sent_even_when_the_flood_ran_far_ahead() {
        let (mut screen, (mut pushes, session_key), _) = two_client_screen();

        screen.process(&chunk_of(ACK_TEST_CHUNK));
        screen.flush("term-1");
        screen.ack("term-1", "client-one", screen.total);
        screen.ack("term-1", "client-two", screen.total);

        // client-one goes silent; the flood runs 32 chunks (~3.2 MiB) — far
        // more than the unacked budget past anything client-one was sent.
        for _ in 0..32 {
            flush_chunk_acked_by(&mut screen, "client-two");
        }
        let sent = drain_pushes(&mut pushes, &session_key);
        let last_received = sent.last().unwrap()["cursor"].as_u64().unwrap();
        assert!(
            screen.total - last_received > TERM_UNACKED_BUDGET_BYTES,
            "the flood must outrun the paused client by more than the budget"
        );

        // It drains its queue and acks the last frame it was given — the
        // highest cursor it can ever report.
        screen.ack("term-1", "client-one", last_received);
        let resync = drain_pushes(&mut pushes, &session_key);
        assert_eq!(
            resync.len(),
            1,
            "draining everything sent earns the resync: {resync:?}"
        );
        assert_eq!(resync[0]["type"], "term.reset", "{resync:?}");
        assert_eq!(resync[0]["cursor"].as_u64().unwrap(), screen.total);

        // And the raw stream is back.
        flush_chunk_acked_by(&mut screen, "client-one");
        let resumed = drain_pushes(&mut pushes, &session_key);
        assert_eq!(resumed.len(), 1, "{resumed:?}");
        assert_eq!(resumed[0]["type"], "term.output", "{resumed:?}");
    }

    on_each_wire!(
        [
            terminal_eof_repairs_a_rate_limited_flood_without_another_tick,
            stalled_before_first_ack_bounds_unsent_terminal_bytes,
            stalled_terminal_resync_waits_for_the_writer_and_respects_the_first_ack,
            queued_resets_count_even_without_cursor_progress_and_reconnect_gets_the_live_screen,
            draining_a_reset_does_not_ack_it_for_a_modern_client,
            a_reset_past_the_channel_limit_closes_the_terminal_and_says_why,
        ]
        async [
            terminal_eof_repairs_a_drained_viewer_only_after_the_last_ack,
            terminal_eof_repairs_never_cross_a_restart,
            terminal_eof_repairs_stop_on_permanent_close,
        ]
    );

    fn a_reset_past_the_channel_limit_closes_the_terminal_and_says_why(open: fn(&str) -> Wire) {
        let (sender, mut pushes, key) = open("viewer");
        let mut screen = TermScreen::new(700, 700);
        screen.register("term-1", &sender);
        // A colour of its own for every cell, none of which a snapshot can merge.
        let cells = 700 * 700;
        let painted: String = (0..cells)
            .map(|cell| format!("\x1b[38;2;1{:02};1{:02};100mx", cell % 90, cell % 89))
            .collect();
        screen.process(painted.as_bytes());
        screen.flush("term-1");
        let seen = drain_pushes(&mut pushes, &key);
        assert_eq!(seen.len(), 1, "the reset itself is never queued");
        assert_eq!(seen[0]["type"], "term.closed");
        assert_eq!(seen[0]["reason"], "snapshot_too_large");
        assert!(screen.attached.is_empty());
    }

    fn terminal_eof_repairs_a_rate_limited_flood_without_another_tick(open: fn(&str) -> Wire) {
        let (sender, mut pushes, key) = open("viewer");
        let screen = ScreenHandle::new("agent:flood", 80, 24);
        screen.screen.lock().unwrap().snapshot_min_interval = HELD_FLOOD_WINDOW;
        screen.attach(&sender, None);
        screen.feed(&flood_chunk());
        screen.flush();
        drain_pushes(&mut pushes, &key);
        screen.feed(&flood_chunk());
        screen.flush();
        assert!(pushes.is_empty());
        screen.session_ended("agent_session_ended");
        let seen = drain_pushes(&mut pushes, &key);
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0]["type"], "term.reset");
        assert_eq!(seen[0]["cursor"], screen.snapshot().cursor);
        assert_eq!(seen[1]["type"], "term.closed");
    }

    fn ended_with_a_held_frame(
        open: fn(&str) -> Wire,
    ) -> (
        ScreenHandle,
        ClientCapture,
        crate::carrier::OutboundEnvelope,
    ) {
        let screen = ScreenHandle::new("agent:ending", 80, 24);
        let (sender, mut pushes, key) = open("viewer");
        screen.attach(&sender, None);
        screen.ack("viewer", 0);
        screen.feed(b"first");
        screen.flush();
        let held = pushes.try_recv().unwrap();
        screen.feed(&chunk_of(TERM_UNACKED_BUDGET_BYTES as usize));
        screen.flush();
        screen.session_ended("agent_session_ended");
        (screen, (pushes, key), held)
    }

    async fn terminal_eof_repairs_a_drained_viewer_only_after_the_last_ack(open: fn(&str) -> Wire) {
        let (screen, (mut pushes, key), held) = ended_with_a_held_frame(open);
        drop(held);
        screen.ack("viewer", 4);
        assert!(pushes.is_empty(), "a partial ACK cannot release the close");
        screen.ack("viewer", 5);
        screen.ack("viewer", 5);
        let seen = drain_pushes(&mut pushes, &key);
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0]["type"], "term.reset");
        assert_eq!(seen[0]["data"], screen.snapshot().snapshot);
        assert_eq!(seen[1]["type"], "term.closed");
    }

    async fn terminal_eof_repairs_never_cross_a_restart(open: fn(&str) -> Wire) {
        let (screen, (mut pushes, key), held) = ended_with_a_held_frame(open);
        screen.ack("viewer", 5);
        screen.restart();
        drop(held);
        screen.flush();
        let seen = drain_pushes(&mut pushes, &key);
        assert_eq!(seen.len(), 1, "only the replacement's opening reset");
        assert_eq!(seen[0]["type"], "term.reset");
        assert_eq!(seen[0]["data"], screen.snapshot().snapshot);
    }

    async fn terminal_eof_repairs_stop_on_permanent_close(open: fn(&str) -> Wire) {
        let (screen, (mut pushes, key), held) = ended_with_a_held_frame(open);
        screen.ack("viewer", 5);
        screen.close("reaped");
        drop(held);
        assert_eq!(screen.attached(), 0);
        let seen = drain_pushes(&mut pushes, &key);
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0]["reason"], "reaped");
    }

    fn stalled_before_first_ack_bounds_unsent_terminal_bytes(open: fn(&str) -> Wire) {
        let (mut screen, mut pushes, key) = flooded_screen_on(open);
        let chunk = chunk_of(TERM_SNAPSHOT_THRESHOLD);
        // Leave the real encrypted carrier receiver open but undrained, like
        // a channel writer stuck in send_text before the first ACK.
        for batch in 1..=3 {
            for _ in 0..16 {
                screen.process(&chunk);
                screen.flush("term-1");
            }
            eprintln!(
                "batch {batch}: PTY={} queued={}",
                screen.total,
                pushes.len()
            );
        }
        screen.process(b"\r\nlatest prompt");
        screen.flush("term-1");
        let mut bytes = 0;
        while let Ok(message) = pushes.try_recv() {
            bytes += message.wire_bytes();
        }
        eprintln!("unsent encrypted bytes={bytes}");
        assert!(bytes > 0 && bytes <= crate::rtc::chunk::MAX_REASSEMBLED_BYTES);

        // Even if output has stopped, the next tick after drain must repair
        // the gap. A legacy client will never send an ACK to trigger this.
        screen.flush("term-1");
        let reset = drain_pushes(&mut pushes, &key);
        assert_eq!(reset.len(), 1);
        assert_eq!(reset[0]["type"], "term.reset");
        assert_eq!(reset[0]["cursor"], screen.total);
        assert_eq!(reset[0]["data"], screen.snapshot());
        let baseline = screen.total;
        screen.process(b"next");
        screen.flush("term-1");
        let tail = drain_pushes(&mut pushes, &key);
        assert_eq!(output_text(&tail, "term-1"), "next");
        assert_eq!(assert_stream_contiguous(&tail, baseline), screen.total);
    }

    fn stalled_terminal_resync_waits_for_the_writer_and_respects_the_first_ack(
        open: fn(&str) -> Wire,
    ) {
        let (sender, mut pushes, key) = open("shared");
        let mut busy = TermScreen::new(80, 24);
        busy.register("busy", &sender);
        let budget = busy.attached[0].unsent.clone();
        // Simulate other frames already occupying all but one small push.
        let held = budget.reserve(TERM_UNSENT_BUDGET_BYTES - 1024).unwrap();
        busy.process(b"first");
        busy.flush("busy");
        let first = pushes.try_recv().unwrap();
        let cursor = busy.total;
        busy.process(&chunk_of(4096));
        busy.flush("busy");
        assert!(pushes.is_empty());
        assert!(busy.attached[0].paused);
        assert_eq!(busy.attached[0].sent_cursor, cursor);

        // A different screen on the same carrier still has its own budget.
        let mut sibling = TermScreen::new(80, 24);
        sibling.register("other", &sender);
        sibling.process(b"hello");
        sibling.flush("other");
        assert_eq!(
            output_text(&drain_pushes(&mut pushes, &key), "other"),
            "hello"
        );
        drop(held);
        busy.flush("busy");
        assert!(pushes.is_empty(), "the writer still holds the first frame");

        busy.ack("busy", "shared", cursor - 1);
        drop(first);
        busy.flush("busy");
        assert!(pushes.is_empty(), "a partial ACK cannot resume the stream");
        busy.process(b"mid-cycle");
        busy.ack("busy", "shared", cursor);
        busy.flush("busy");
        let frames = drain_pushes(&mut pushes, &key);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["type"], "term.reset");
        assert_eq!(frames[0]["cursor"], busy.total);
        assert_eq!(frames[0]["data"], busy.snapshot());
    }

    fn queued_resets_count_even_without_cursor_progress_and_reconnect_gets_the_live_screen(
        open: fn(&str) -> Wire,
    ) {
        let (sender, mut pushes, key) = open("viewer");
        let screen = ScreenHandle::new("term-1", 80, 24);
        screen.attach(&sender, None);
        let budget = screen.screen.lock().unwrap().attached[0].unsent.clone();
        screen.restart();
        let reset = pushes.try_recv().unwrap();
        let bytes = reset.wire_bytes();
        // A clear frame allows for the widest sequence its writer could give it.
        let counted = TERM_UNSENT_BUDGET_BYTES - budget.available();
        assert!(
            (bytes..bytes + 16).contains(&counted),
            "{counted} of {bytes}"
        );
        let _held = budget.reserve(budget.available()).unwrap();
        screen.attach(&sender, None);
        screen.restart();
        screen.feed(b"live screen");
        screen.flush();
        assert!(pushes.is_empty());
        let (replacement, mut new_pushes, new_key) = open("viewer");
        let attached = screen.attach(&replacement, None);
        assert_eq!(attached.cursor, 11);
        assert_eq!(attached.snapshot, screen.snapshot().snapshot);
        screen.feed(b"tail");
        screen.flush();
        assert_eq!(
            output_text(&drain_pushes(&mut new_pushes, &new_key), "term-1"),
            "tail"
        );
        assert!(drain_pushes(&mut pushes, &key).is_empty());
    }

    fn draining_a_reset_does_not_ack_it_for_a_modern_client(open: fn(&str) -> Wire) {
        let (mut screen, mut pushes, key) = flooded_screen_on(open);
        screen.snapshot_min_interval = Duration::ZERO;
        screen.process(b"start");
        screen.flush("term-1");
        drain_pushes(&mut pushes, &key);
        screen.ack("term-1", "flood-client", screen.total);

        let flood = chunk_of(TERM_UNACKED_BUDGET_BYTES as usize + 1);
        screen.process(b"next");
        screen.flush("term-1");
        drain_pushes(&mut pushes, &key);
        let last = screen.total;
        screen.process(&flood);
        screen.flush("term-1");
        screen.ack("term-1", "flood-client", last);
        let reset = drain_pushes(&mut pushes, &key);
        assert_eq!(reset.len(), 1);
        assert_eq!(reset[0]["type"], "term.reset");
        let baseline = screen.total;

        screen.process(&flood);
        screen.flush("term-1");
        screen.flush("term-1");
        screen.ack("term-1", "flood-client", last);
        assert!(pushes.is_empty(), "a stale ACK cannot pay for the reset");
        screen.ack("term-1", "flood-client", baseline);
        assert_eq!(drain_pushes(&mut pushes, &key).len(), 1);
    }

    #[test]
    fn a_legacy_client_that_drains_without_acks_keeps_receiving_raw_output() {
        let (mut screen, mut pushes, session_key) = flooded_screen();
        let chunk = chunk_of(ACK_TEST_CHUNK);
        let mut applied = 0;
        for _ in 0..50 {
            screen.process(&chunk);
            screen.flush("term-1");
            let seen = drain_pushes(&mut pushes, &session_key);
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0]["type"], "term.output");
            applied = assert_stream_contiguous(&seen, applied);
        }
        assert_eq!(applied, screen.total);
    }
}

#[cfg(test)]
mod neutral_binding_regressions {
    use super::*;
    use crate::execution::session::{
        ClientSessions, DeliveryError, EncodedEvent, EventSink, Opening, ReplySink, RequestContext,
        StreamClass, VerifiedCaller,
    };

    #[derive(Default)]
    struct Sink(Mutex<Vec<EncodedEvent>>);
    impl EventSink for Sink {
        fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
            self.0.lock().unwrap().push(event);
            Ok(())
        }
    }
    impl ReplySink for Sink {
        fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
            Ok(())
        }
    }

    fn replaced_terminal_contexts() -> (SessionSender, SessionSender, Arc<Sink>, [RequestContext; 2])
    {
        let sessions = ClientSessions::new("terminal-binding-test");
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let first = sessions
            .bind_events(&session, StreamClass::Terminal, Arc::new(Sink::default()))
            .unwrap();
        let old_request = sessions
            .request_for_stream(
                &session,
                StreamClass::Terminal,
                Arc::new(Sink::default()),
                Some(&first),
            )
            .unwrap();
        let old = SessionSender::from_request(&old_request);
        let pushed = Arc::new(Sink::default());
        let second = sessions
            .replace_events(
                &session,
                StreamClass::Terminal,
                Some(&first),
                pushed.clone(),
            )
            .unwrap();
        let new_request = sessions
            .request_for_stream(
                &session,
                StreamClass::Terminal,
                Arc::new(Sink::default()),
                Some(&second),
            )
            .unwrap();
        let current = SessionSender::from_request(&new_request);
        assert!(
            old.read_is_live(),
            "the independent old request reply remains valid"
        );
        assert!(
            !old.events_are_live(),
            "only its terminal event binding retired"
        );
        (old, current, pushed, [old_request, new_request])
    }

    #[test]
    fn retired_terminal_attach_cannot_replace_successor_or_resize_screen() {
        let (old, current, pushed, _requests) = replaced_terminal_contexts();
        let screen = ScreenHandle::new("terminal-binding-test", 80, 24);
        screen.attach(&current, Some((100, 40)));
        screen.attach(&old, Some((30, 10)));
        assert_eq!(screen.size(), (100, 40));
        {
            let held = screen.screen.lock().unwrap();
            assert_eq!(held.attached.len(), 1);
            assert_eq!(held.attached[0].sender.read_scope(), current.read_scope());
        }
        screen.feed(b"still-current");
        screen.flush();
        let received = pushed.0.lock().unwrap();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].payload()["type"], "term.output");
        assert!(received[0].is_live());
    }

    #[derive(Default)]
    struct TerminalStub(
        Mutex<Vec<(u16, u16)>>,
        Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
    );
    impl AgentSession for TerminalStub {
        fn send_turn(&self, _: &crate::harness::Turn) -> Result<(), crate::harness::HarnessError> {
            Ok(())
        }
        fn status(&self) -> crate::harness::AgentStatus {
            crate::harness::AgentStatus::Waiting
        }
        fn quiet_for(&self) -> Duration {
            Duration::ZERO
        }
        fn exited_within(&self, _: Duration) -> bool {
            false
        }
        fn end(&self) {}
        fn terminal(&self) -> Option<&dyn TerminalView> {
            Some(self)
        }
        fn backdate_last_output(&self, _: Duration) {}
    }
    impl TerminalView for TerminalStub {
        fn subscribe(&self) -> tokio::sync::broadcast::Receiver<Vec<u8>> {
            tokio::sync::broadcast::channel(1).1
        }
        fn write_input(&self, _: &[u8]) -> Result<(), crate::harness::HarnessError> {
            Ok(())
        }
        fn resize(&self, size: PtySize) -> Result<(), crate::harness::HarnessError> {
            if let Some((entered, release)) = self.1.lock().unwrap().take() {
                entered.send(()).unwrap();
                release.recv().unwrap();
            }
            self.0.lock().unwrap().push((size.cols, size.rows));
            Ok(())
        }
        fn pid(&self) -> Option<u32> {
            None
        }
    }

    #[test]
    fn replacement_after_resize_admission_allows_admitted_ioctl() {
        let sessions = ClientSessions::new("terminal-order-test");
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let first = sessions
            .bind_events(&session, StreamClass::Terminal, Arc::new(Sink::default()))
            .unwrap();
        let request = sessions
            .request_for_stream(
                &session,
                StreamClass::Terminal,
                Arc::new(Sink::default()),
                Some(&first),
            )
            .unwrap();
        let old = SessionSender::from_request(&request);
        let child = Arc::new(TerminalStub::default());
        let (entered, arrival) = std::sync::mpsc::channel();
        let (release, resumed) = std::sync::mpsc::channel();
        *child.1.lock().unwrap() = Some((entered, resumed));
        let process: Arc<dyn AgentSession> = child.clone();
        let screen = ScreenHandle::new("terminal-order-test", 80, 24);
        let terminal = TerminalHandle::of(&process, &Some(screen.clone())).unwrap();
        let worker = std::thread::spawn(move || terminal.attach(&old, Some((30, 10))));
        arrival.recv().unwrap();
        let output = Arc::new(Sink::default());
        let second = sessions
            .replace_events(
                &session,
                StreamClass::Terminal,
                Some(&first),
                output.clone(),
            )
            .unwrap();
        let successor_request = sessions
            .request_for_stream(
                &session,
                StreamClass::Terminal,
                Arc::new(Sink::default()),
                Some(&second),
            )
            .unwrap();
        let successor = SessionSender::from_request(&successor_request);
        // Model a successor already installed while the admitted ioctl waits.
        screen
            .screen
            .lock()
            .unwrap()
            .register("terminal-order-test", &successor);
        release.send(()).unwrap();
        worker.join().unwrap();
        assert_eq!(*child.0.lock().unwrap(), vec![(30, 10)]);
        {
            let model = screen.screen.lock().unwrap();
            assert_eq!(model.attached.len(), 1);
            assert_eq!(
                model.attached[0].sender.read_scope(),
                successor.read_scope()
            );
        }
        screen.feed(b"successor still receives output");
        screen.flush();
        let received = output.0.lock().unwrap();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].payload()["type"], "term.output");
        assert!(received[0].is_live());
    }

    #[test]
    fn retired_terminal_attach_cannot_resize_child_after_successor() {
        let (old, current, _, _requests) = replaced_terminal_contexts();
        let child = Arc::new(TerminalStub::default());
        let session: Arc<dyn AgentSession> = child.clone();
        let screen = ScreenHandle::new("terminal-child-test", 80, 24);
        let terminal = TerminalHandle::of(&session, &Some(screen.clone())).unwrap();
        terminal.attach(&current, Some((100, 40)));
        terminal.attach(&old, Some((30, 10)));
        assert_eq!(*child.0.lock().unwrap(), vec![(100, 40)]);
        assert_eq!(screen.size(), (100, 40));
        assert_eq!(
            screen.screen.lock().unwrap().attached[0]
                .sender
                .read_scope(),
            current.read_scope()
        );
    }

    #[test]
    fn terminal_attach_rechecks_binding_after_waiting_for_attachment_gate() {
        let sessions = ClientSessions::new("terminal-lock-test");
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let first = sessions
            .bind_events(&session, StreamClass::Terminal, Arc::new(Sink::default()))
            .unwrap();
        let old_request = sessions
            .request_for_stream(
                &session,
                StreamClass::Terminal,
                Arc::new(Sink::default()),
                Some(&first),
            )
            .unwrap();
        let old = SessionSender::from_request(&old_request);
        assert!(old.events_are_live());
        let child = Arc::new(TerminalStub::default());
        let process: Arc<dyn AgentSession> = child.clone();
        let screen = ScreenHandle::new("terminal-lock-test", 80, 24);
        let terminal = TerminalHandle::of(&process, &Some(screen.clone())).unwrap();
        let attachment = screen.attachment_gate.lock().unwrap();
        let mut model = screen.screen.lock().unwrap();
        let (started, start) = std::sync::mpsc::channel();
        let delayed = terminal.clone();
        let late = std::thread::spawn(move || {
            started.send(()).unwrap();
            delayed.attach(&old, Some((30, 10)));
        });
        start.recv().unwrap();
        let second = sessions
            .replace_events(
                &session,
                StreamClass::Terminal,
                Some(&first),
                Arc::new(Sink::default()),
            )
            .unwrap();
        let current_request = sessions
            .request_for_stream(
                &session,
                StreamClass::Terminal,
                Arc::new(Sink::default()),
                Some(&second),
            )
            .unwrap();
        let current = SessionSender::from_request(&current_request);
        // Install B while this test owns the attachment gate. The model lock
        // also prevents the unfixed old attach from registering ahead of B.
        model.set_size(100, 40);
        model.register("terminal-lock-test", &current);
        drop(model);
        drop(attachment);
        late.join().unwrap();
        assert!(
            child.0.lock().unwrap().is_empty(),
            "retired attach must not resize the child"
        );
        let model = screen.screen.lock().unwrap();
        assert_eq!((model.cols, model.rows), (100, 40));
        assert_eq!(model.attached.len(), 1);
        assert_eq!(model.attached[0].sender.read_scope(), current.read_scope());
    }
}
