//! The contract the daemon holds with one live agent session.
//!
//! [`AgentSession`] is what Build needs from an agent, and every session
//! implements it: hand it a turn, ask what it is doing, end it. [`TerminalView`]
//! is a capability on top of that — full access to a harness Build can only see
//! the outside of — and [`AgentSession::terminal`] is the one place the question
//! "does this agent have a basement?" is asked. **The terminal is a capability,
//! not a guarantee.**
//!
//! Together they are the daemon's whole vocabulary for a running agent. The
//! terminal mechanics a full PTY ([`crate::pty::PtySession`]) answers in —
//! paint-settled readiness, a framed paste plus a trailing submit key, the age
//! of the last byte — are that implementation's own business: they are how the
//! PTY *satisfies* [`AgentSession`], and no caller above it names them.

use std::time::Duration;

use portable_pty::PtySize;
use tokio::sync::{broadcast, watch};

use crate::harness::adk::bounded_activity_text;
#[cfg(test)]
use crate::harness::adk::ACTIVITY_TEXT_LIMIT;
use crate::harness::surfaces::{AgentSurfaces, SurfaceActivity};
use crate::models::ModelChoice;

/// Things that can go wrong starting or driving a harness session.
#[derive(Debug, thiserror::Error)]
pub enum HarnessError {
    #[error("harness setup error: {0}")]
    Setup(String),
    /// The harness could not open with the requested choice. It could not
    /// accept a turn, and the fixed reason can be shown to the user.
    #[error("{0}")]
    StartRefused(&'static str),
    #[error("harness session error: {0}")]
    Session(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("harness {binary:?} not found in PATH {path:?} — install it, or restart the daemon from a shell that can see it")]
    NotFound { binary: String, path: String },
    /// This carrier cannot do the thing that was asked, and the sentence says
    /// where the thing actually lives. Never a fallback to something different
    /// — the `require_shell_kind` manner: refuse loudly, point at the real
    /// door.
    #[error("{0}")]
    Unsupported(String),
}

/// One turn handed to an agent.
///
/// A value, not keystrokes. A PTY can only take text, so text is all this
/// carries; a session protocol that accepts structured content (attachments,
/// tool results) grows this struct rather than every caller that builds one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Turn {
    /// What the agent is being asked. Whether it is framed as a paste, spoken
    /// over a protocol or written to a pipe is the session's business.
    pub text: String,
    /// Recordings the agent is asked to listen to, as files on this machine.
    /// Only a carrier whose protocol takes audio hands them over; the text
    /// names every attachment either way.
    pub audio: Vec<std::path::PathBuf>,
    /// The agent settings captured when this turn was accepted by Build.
    /// `None` is the compatibility shape for callers that have no addressed
    /// choice; new addressed delivery freezes both the value and its revision.
    pub choice: Option<FrozenTurnChoice>,
    /// The delivery operation this turn belongs to, when its caller needs a
    /// protocol-native consumption receipt.
    pub operation_id: Option<String>,
}

/// An immutable agent-choice snapshot carried with exactly one turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrozenTurnChoice {
    pub model_choice: ModelChoice,
    pub revision: u64,
}

/// Whether a live session can apply a frozen choice without being replaced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnChoiceSupport {
    Native,
    RestartRequired,
}

impl Turn {
    /// The turn saying `text`.
    pub fn new(text: impl Into<String>) -> Turn {
        Turn {
            text: text.into(),
            audio: Vec::new(),
            choice: None,
            operation_id: None,
        }
    }

    /// A turn with the exact agent choice that governed its acceptance.
    pub fn with_choice(text: impl Into<String>, model_choice: ModelChoice, revision: u64) -> Turn {
        Turn {
            text: text.into(),
            audio: Vec::new(),
            choice: Some(FrozenTurnChoice {
                model_choice,
                revision,
            }),
            operation_id: None,
        }
    }

    pub fn with_audio(mut self, audio: Vec<std::path::PathBuf>) -> Turn {
        self.audio = audio;
        self
    }

    pub fn with_operation_id(mut self, operation_id: impl Into<String>) -> Turn {
        self.operation_id = Some(operation_id.into());
        self
    }
}

/// The strongest delivery receipt a session can produce.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnReceiptSupport {
    /// The carrier can only confirm that it accepted the turn for sending.
    Sent,
    /// The carrier observes protocol evidence that the model consumed the turn.
    Seen,
}

/// Cumulative consumed-turn receipts. The cumulative shape makes a watch
/// channel safe even when several receipts arrive before a subscriber polls.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TurnReceiptSnapshot {
    pub seen_operation_ids: Vec<String>,
    /// Turns accepted by the session whose consumption could not be observed
    /// before the session ended.
    pub uncertain_operation_ids: Vec<String>,
    /// Turns rejected before dispatch, with a fixed user-visible reason.
    pub refused_operations: Vec<(String, &'static str)>,
}

/// What an agent is doing right now.
///
/// A PTY synthesizes this from the age of its last paint; a session protocol
/// reports it from its own turn boundaries. The distinction the enum exists to
/// preserve is [`Working`](AgentStatus::Working) versus
/// [`Waiting`](AgentStatus::Waiting): a terminal can only guess at it, and a
/// harness that knows must be allowed to say so.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentStatus {
    /// Starting, and not yet able to take a turn.
    Starting,
    /// Mid-turn. The rail dot pulses.
    Working,
    /// Idle at a prompt, waiting for the human.
    Waiting,
    /// Over. The code is `None` for a session with no process behind it.
    Ended { code: Option<i32> },
}

/// What the last completed turn cost in context, as the harness reported it.
///
/// Only a session protocol that reports token usage publishes one; a terminal
/// has no usage stream to read it from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TurnContext {
    /// Tokens in the model's context on the turn's last top-level request.
    pub context_tokens: u64,
    /// Cache-read tokens summed over every turn this session process has run.
    pub cache_read_tokens: u64,
}

/// Cumulative protocol status. A watch receiver may coalesce intermediate
/// values, so `last_worked_at` preserves the newest completed-turn boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionStatusSnapshot {
    pub status: AgentStatus,
    pub changed_at: String,
    /// Native carriers observe parent turns separately from session activity.
    pub turn_open: Option<bool>,
    /// The start of the continuous working interval for those carriers.
    pub working_since: Option<String>,
    pub last_worked_at: Option<String>,
    /// Cumulative limit conclusions in this session. Identical refusals still
    /// count as separate events after a retry.
    pub usage_limit_count: u64,
    /// Cumulative successful model responses in this session. A watch receiver
    /// can miss intermediate statuses, but cannot miss this count increasing.
    pub successful_response_count: u64,
    /// Successful terminal results for open turns, distinct from partial model
    /// responses. Carriers publish each completed turn at most once.
    pub successful_turn_count: u64,
    /// Parent turns that have closed, regardless of outcome or background work.
    pub ended_turn_count: u64,
    /// The newest turn context the harness reported, carried across status
    /// changes; `None` until it reports one.
    pub context: Option<TurnContext>,
    /// Cumulative explicit invalidations; survives coalesced watch updates.
    pub context_reset_count: u64,
    /// Why this session is idle, when the reason is that its harness has run out
    /// of usage (task #58).
    ///
    /// Carried beside the status rather than as a status of its own: the agent
    /// genuinely IS idle, and every reader that only asks "is it working" is
    /// right to go on asking that. What was missing was the reason — a limited
    /// harness looked exactly like an agent waiting for the human, which is how
    /// one sat with an uncommitted tree for fifty-five minutes and nothing said
    /// why. Cleared when the harness reports a successful response.
    pub usage_limit: Option<crate::harness::usage_limit::UsageLimited>,
}

impl SessionStatusSnapshot {
    pub fn new(status: AgentStatus) -> Self {
        let changed_at = status_time();
        let last_worked_at = None;
        Self {
            status,
            changed_at,
            turn_open: None,
            working_since: None,
            last_worked_at,
            usage_limit_count: 0,
            successful_response_count: 0,
            successful_turn_count: 0,
            ended_turn_count: 0,
            context: None,
            context_reset_count: 0,
            usage_limit: None,
        }
    }

    pub fn transition(&self, status: AgentStatus) -> Option<Self> {
        (status != self.status).then(|| {
            let changed_at = status_time();
            let last_worked_at = match (self.status, status) {
                (AgentStatus::Working, AgentStatus::Waiting | AgentStatus::Ended { .. }) => {
                    Some(changed_at.clone())
                }
                _ => self.last_worked_at.clone(),
            };
            Self {
                status,
                changed_at,
                last_worked_at,
                ..self.clone()
            }
        })
    }

    /// Wake observers when the parent turn changes, even across two Working
    /// states. Keep the timer anchored across that boundary and later receipts.
    pub(crate) fn observe_turn(&mut self, status: AgentStatus, turn_open: bool) -> bool {
        let next = self.transition(status);
        let changed = next.is_some() || self.turn_open != Some(turn_open);
        if let Some(next) = next {
            *self = next;
            self.working_since = (status == AgentStatus::Working).then(|| self.changed_at.clone());
        }
        self.turn_open = Some(turn_open);
        changed
    }

    /// Record that this session is idle because its harness has no usage left.
    ///
    /// Every call is a new concluded refusal, even if the harness used the
    /// same words and reset time as before. The counter survives coalesced
    /// watch updates and lets the bridge restore a report cleared by another
    /// agent's success.
    pub fn limited(&self, limit: crate::harness::usage_limit::UsageLimited) -> Self {
        Self {
            changed_at: status_time(),
            usage_limit_count: self.usage_limit_count.saturating_add(1),
            usage_limit: Some(limit),
            ..self.clone()
        }
    }

    /// Evidence that an open turn reached a successful terminal result. This
    /// does not change response/usage accounting or the current live status.
    pub fn completed_turn(&self) -> Self {
        let mut completed = self.clone();
        completed.changed_at = status_time();
        completed.successful_turn_count = self.successful_turn_count.saturating_add(1);
        completed
    }

    /// Evidence that the harness answered a request. This is separate from
    /// `Working`, which reports active work without proving a model answered.
    pub fn successful_response(&self) -> Self {
        Self {
            changed_at: status_time(),
            successful_response_count: self.successful_response_count.saturating_add(1),
            usage_limit: None,
            ..self.clone()
        }
    }
}

/// Record the harness's newest turn context on its status watch. Watchers wake
/// only when the context differs, and the status is left as it is.
pub(crate) fn publish_context(
    updates: &watch::Sender<SessionStatusSnapshot>,
    context: TurnContext,
) {
    updates.send_if_modified(|snapshot| {
        let changed = snapshot.context != Some(context);
        snapshot.context = Some(context);
        changed
    });
}

fn status_time() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .expect("UTC always formats as RFC 3339")
}

/// What Build needs from an agent. Every session implements this.
pub trait AgentSession: Send + Sync {
    /// A native ID already verified during opening and safe to save with the lineage.
    fn verified_opening_id(&self) -> Option<&str> {
        None
    }

    /// Exact model this provider refused at prompt time in the live session.
    fn rejected_model(&self) -> Option<String> {
        None
    }
    /// Whether the provider accepted the fresh start or exact resume. Protocol
    /// carriers override this: sending a turn can report Working before init.
    fn opening_succeeded(&self) -> bool {
        matches!(self.status(), AgentStatus::Waiting | AgentStatus::Working)
            && self.start_refused().is_none()
    }

    /// Admission identity is available even while protocol startup is pending.
    fn compaction_launch_identity(&self) -> Option<&super::compaction::CompactionLaunchIdentity> {
        self.compaction_policy()
            .map(|policy| &policy.launch_identity)
    }

    /// Applied only after a successful opening. None means legacy/unknown;
    /// a current setting must never be manufactured into an active snapshot.
    fn compaction_policy(&self) -> Option<&super::compaction::AppliedCompactionPolicy> {
        None
    }

    /// Immutable launch policy, available before protocol startup. This is
    /// admission intent, not evidence that the child applied its settings.
    fn admitted_compaction_policy(&self) -> Option<&super::compaction::AppliedCompactionPolicy> {
        self.compaction_policy()
    }

    /// A carrier's observed capability can withdraw its launch qualification
    /// when an extension fails. Static policy decorators are not observations.
    fn observed_compaction_policy(&self) -> Option<&super::compaction::AppliedCompactionPolicy> {
        None
    }

    /// The activity stream reports compaction starts, including commands sent
    /// by Build. Delivery must not synthesize a second start for those commands.
    fn observes_compaction_start(&self) -> bool {
        false
    }

    /// The wrapper owns the threshold decision; delivery owns eligibility,
    /// queues and receipts. Working or starting sessions cannot compact here.
    fn automatic_compaction_due(&self, context_tokens: Option<u64>) -> bool {
        self.status() == AgentStatus::Waiting
            && self
                .compaction_policy()
                .is_some_and(|policy| policy.automatic_due(context_tokens))
    }

    /// Hand the agent one turn. Returns when the turn is accepted, not when it
    /// is finished.
    ///
    /// **Must return promptly: an implementation writes the turn out and
    /// returns, never sleeping out a delay and never waiting on the model.**
    /// Build's main delivery path (`deliver`) takes the session handle out of
    /// the tab registry and hands the turn over with the app-wide state lock
    /// released, but the in-place nudge (`nudge_live_agent_tab`) speaks to a
    /// live tab from under it — so a carrier that blocks here stalls every RPC,
    /// every terminal pump and the idle sweep along with it.
    ///
    /// Both carriers can hold that honestly. The PTY implementation writes the
    /// framed paste and returns, leaving the harness's submit key to be written
    /// off-thread [`REAL_TUI_SUBMIT_DELAY`] later; a protocol implementation
    /// returns as soon as the turn is written to the child's stdin. It is
    /// written down here so an implementer does not learn it from a daemon that
    /// has gone quiet.
    ///
    /// [`REAL_TUI_SUBMIT_DELAY`]: crate::harness::REAL_TUI_SUBMIT_DELAY
    fn send_turn(&self, turn: &Turn) -> Result<(), HarnessError>;

    /// Whether this carrier has a structured per-turn settings channel at all.
    /// A `false` answer means a frozen choice requires a safe session boundary.
    fn accepts_turn_choice(&self) -> bool {
        false
    }

    /// Whether `choice` can be applied by this particular live session.
    ///
    /// This is choice-specific because a structured protocol may support new
    /// explicit overrides but have no operation that clears a sticky override
    /// back to the provider-configured default. Callers must replace the
    /// session before delivery when this returns `RestartRequired`.
    fn turn_choice_support(&self, _choice: &ModelChoice) -> TurnChoiceSupport {
        TurnChoiceSupport::RestartRequired
    }

    /// Whether delivering this choice now would change settings during an
    /// open turn. An ordinary delivery can wait for the status pump to wake it
    /// at the boundary. Carriers with per-turn settings can queue it directly.
    fn waits_for_turn_choice(&self, _choice: &ModelChoice) -> bool {
        false
    }

    /// What the agent is doing right now.
    fn status(&self) -> AgentStatus;

    /// Read aggregate status and the parent turn together. Terminal carriers
    /// without a separate parent-turn signal use their existing work estimate.
    fn work_state(&self) -> (AgentStatus, bool) {
        let status = self.status();
        (status, status == AgentStatus::Working)
    }

    /// The durable failure episode this live session still owns. Startup
    /// recovery must not abandon its pending or in-flight continuation.
    fn provider_recovery_episode(&self) -> Option<String> {
        None
    }

    /// Exact turn-boundary updates for protocols that expose them.
    fn status_changed(&self) -> Option<watch::Receiver<SessionStatusSnapshot>> {
        None
    }

    /// Whether this session reports where its turns end: only then does a
    /// status pump run on it. Derived from [`Self::status_changed`], never
    /// overridden, so the two cannot disagree.
    fn reports_turn_ends(&self) -> bool {
        self.status_changed().is_some()
    }

    fn turn_receipt_support(&self) -> TurnReceiptSupport {
        TurnReceiptSupport::Sent
    }

    fn turn_receipts(&self) -> Option<watch::Receiver<TurnReceiptSnapshot>> {
        None
    }

    /// How long since the session last showed evidence of work — bytes painted
    /// for a PTY, protocol events read for a session protocol.
    ///
    /// Not [`status`](AgentSession::status) restated: that is a 30-second
    /// judgement about whether to pulse a rail dot, while this is the
    /// minutes-scale anomaly clock the idle sweep demotes on. Both carriers
    /// can hold one honestly.
    fn quiet_for(&self) -> Duration;

    /// Whether the session ends within `timeout`. A single status poll is
    /// racy: a dying harness closes its pipes BEFORE its exit status is
    /// reapable, so a caller deciding whether a failed [`send_turn`] means
    /// "crashed" rather than "wedged" waits the lag out here.
    ///
    /// [`send_turn`]: AgentSession::send_turn
    fn exited_within(&self, timeout: Duration) -> bool;

    /// Has this carrier seen the provider process exit independently of
    /// Build's teardown? A reaped exit, including a signal death, is
    /// evidence. An ended watch status or pipe closure alone is insufficient.
    /// Consult only outside application locks.
    fn confirmed_provider_exit(&self) -> bool {
        false
    }

    /// End the session and release whatever it holds.
    ///
    /// For a subprocess carrier that includes the process-table entry: killing
    /// without reaping leaks a zombie per session on a daemon that never
    /// restarts.
    fn end(&self);

    /// Build-owned artifacts carried by this exact process, eligible for
    /// removal only after it has ended and been reaped.
    fn conversation_artifacts(&self) -> Vec<std::path::PathBuf> {
        Vec::new()
    }

    /// The session's last words, once it has ended. `None` for a session that
    /// left none worth repeating.
    ///
    /// A PTY answers `None`: its last words are on the screen, which belongs to
    /// the tab and is read there. A session protocol has no screen and answers
    /// with the last error it was *told* — the final result's error text, or
    /// the last line of stderr. Reported, never scraped.
    fn epitaph(&self) -> Option<String> {
        None
    }

    /// Why Build ended this session before it could run a turn, as the plain
    /// sentence the agent's `start_error` shows. `None` for a session Build
    /// did not refuse: one that ended on its own is explained by its
    /// [`epitaph`](AgentSession::epitaph) and the idle sweep instead.
    fn start_refused(&self) -> Option<String> {
        None
    }

    /// The terminal, if this session has one. `None` is a normal answer.
    ///
    /// An `Option` rather than a second trait object stored beside the session:
    /// it makes the capability a question with one answer, asked in one place,
    /// instead of a flag that can disagree with reality.
    fn terminal(&self) -> Option<&dyn TerminalView> {
        None
    }

    /// The session's own account of what it is doing, if it keeps one. `None`
    /// is a normal answer.
    ///
    /// The mirror of [`terminal`](AgentSession::terminal), and the two are
    /// alternatives rather than extras: a CLI wrapper is opaque and offers the
    /// escape hatch, a session protocol reports its reasoning and tool calls
    /// and offers this. A session that answers `None` to BOTH is refused at
    /// the spawn — Build would have no way to see it working and, worse, no
    /// stream whose close performs the death rites, so its tab would read as
    /// live until the idle sweep explained the exit as silence.
    ///
    /// Every subscriber sees each event from the moment it subscribes and
    /// observes `Closed` once the session's stream ends.
    fn activity(&self) -> Option<broadcast::Receiver<ActivityReport>> {
        None
    }

    /// Whether the activity pump must finish draining before an observed
    /// process exit can become a crash report. Sessions that opt in close
    /// their activity stream within a bounded time after the process exits.
    fn may_report_after_exit(&self) -> bool {
        false
    }

    fn surfaces(&self) -> Option<AgentSurfaces> {
        None
    }

    /// Copy cached activity for roster reads without walking or cloning surfaces.
    fn surface_activity(&self) -> SurfaceActivity {
        SurfaceActivity::default()
    }

    /// Providers with mutable activity capture both values from the same state.
    fn surfaces_with_activity(&self) -> (Option<AgentSurfaces>, SurfaceActivity) {
        (self.surfaces(), self.surface_activity())
    }

    fn surfaces_changed(&self) -> Option<watch::Receiver<u64>> {
        None
    }

    /// Whether this session can be told to stop the turn it is running.
    ///
    /// Asked without performing it: the agent digest answers the SPA with this
    /// before anyone presses anything. An implementation must answer it from
    /// the same value [`interrupt`](AgentSession::interrupt) refuses on, so the
    /// two cannot disagree — a control the client offers and the session then
    /// refuses is worse than no control at all.
    ///
    /// The rule runs ONE way, and the second half of the question is why: this
    /// asks whether the carrier can stop a turn AND whether there is a turn to
    /// stop. A refusal always means `false`; a `false` may instead mean there
    /// was nothing running, which [`interrupt`](AgentSession::interrupt)
    /// answers with the satisfied no-op rather than a refusal. So a session
    /// reported working with no turn of its own open — background work
    /// outliving the turn that started it — is `working: true` with
    /// `can_interrupt: false`, which the composer renders as the plain Send.
    ///
    /// A defaulted method rather than [`terminal`](AgentSession::terminal)'s
    /// `Option` capability, because this one is announced at RUNTIME — a
    /// protocol carrier learns it from the child's own `init` line, so the same
    /// provider answers differently on two versions of the same CLI.
    fn can_interrupt(&self) -> bool {
        false
    }

    /// Stop the turn the agent is running now, and return.
    ///
    /// **Never kills.** [`end`](AgentSession::end) is the kill and it is a
    /// different verb with a different lifetime: a session that answered
    /// `interrupt` is the SAME session afterwards, still holding its
    /// conversation, ready for the turn Build hands it next.
    ///
    /// Returns promptly, for the reason [`send_turn`](AgentSession::send_turn)
    /// does: the in-place nudge speaks from under the app-wide state lock.
    ///
    /// The default is the terminal carrier's answer, and it is a refusal. ESC
    /// is a keystroke whose meaning belongs to the harness rather than to
    /// Build, a terminal reports no turn boundary — so Build could write the
    /// bytes and never learn whether anything stopped — and the basement is
    /// always accessible, so the human who wants a full harness stopped drops
    /// in and presses Esc with the screen in front of them.
    fn interrupt(&self) -> Result<(), HarnessError> {
        Err(HarnessError::Unsupported(
            "this agent has no interrupt — open its terminal and press Esc".to_string(),
        ))
    }

    /// The id the harness gave the conversation this session is having, once it
    /// has announced one. What a respawn resumes BY NAME.
    ///
    /// `None` for a carrier that names no conversation, and for one that has
    /// not announced yet. Reported, never scraped: it is read off the protocol
    /// line the child sent, never out of a transcript directory.
    fn session_id(&self) -> Option<String> {
        None
    }

    fn active_model(&self) -> Option<String> {
        None
    }

    /// The reasoning effort reported by the running conversation.
    fn active_effort(&self) -> Option<String> {
        None
    }

    /// A consistent snapshot of the running model and reasoning effort.
    fn active_choice(&self) -> (Option<String>, Option<String>) {
        (self.active_model(), self.active_effort())
    }

    /// Age the evidence-of-work stamp, so a live session reports the silence of
    /// one that has been sitting idle for `ago`.
    ///
    /// Test-only, and it travels with [`quiet_for`](AgentSession::quiet_for):
    /// the windows that clock feeds are minutes long, and a suite that waited
    /// them out in real time would be unrunnable.
    #[cfg(test)]
    fn backdate_last_output(&self, ago: Duration);
}

/// One thing an agent reported doing, on its way to the conversation.
///
/// Reasoning, tool calls, narration and background work are conversation,
/// classed `Status`, so none of them pulls the human in. A terminal provider
/// failure travels on this same stream and becomes a failed report, with the
/// attention and task handoff an agent that stopped cannot write itself.
///
/// Each carries the summary the timeline shows. What it costs to build one is
/// the reporting session's business: a protocol carrier renders a tool call as
/// its name plus a one-line input, and never mints the call a human would then
/// read twice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentActivity {
    /// The provider is compacting, or has finished compacting, its context.
    Compaction { completed: bool },
    /// The agent thought out loud.
    Reasoning { summary: String },
    /// The agent called a tool. `call_id` is the protocol's own id for the
    /// call — the name its answer will arrive under.
    ToolUse { call_id: String, summary: String },
    /// A tool answered: the completion signal for the [`ToolUse`] carrying the
    /// same id, rather than an event of its own. `summary` is the one-line
    /// answer text, which is empty when the tool said nothing and when no
    /// answer ever came.
    ///
    /// [`ToolUse`]: AgentActivity::ToolUse
    ToolResult {
        call_id: String,
        outcome: ToolOutcome,
        summary: String,
    },
    /// The agent narrated. Distinct from a `post_thread_message`, which is the
    /// agent deliberately addressing the human.
    Narration { summary: String },
    /// Background work the harness runs beyond the turn moved — started,
    /// finished, failed, or said something worth reading.
    TaskUpdate { summary: String },
    /// A turn failed after provider recovery was exhausted or refused. Its
    /// exact operation survives a newer turn starting before the app pump
    /// records this failure.
    TurnFailed {
        summary: String,
        operation_id: Option<String>,
        /// The fsynced provider-recovery outbox this activity settles.
        episode_id: Option<String>,
    },
}

/// How a tool call ended, as the harness saw it.
///
/// `Unanswered` is what a boundary reports rather than what a tool did: the
/// turn ended, or the session did, over a call whose answer never came. It is
/// terminal like the other two — a call that closed this way is not still
/// running and never will be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolOutcome {
    Ok,
    Error,
    Unanswered,
}

impl AgentActivity {
    /// The line the timeline shows for this event.
    pub fn summary(&self) -> &str {
        match self {
            AgentActivity::Compaction { completed: false } => "Compacting",
            AgentActivity::Compaction { completed: true } => "Compacted",
            AgentActivity::Reasoning { summary }
            | AgentActivity::ToolUse { summary, .. }
            | AgentActivity::ToolResult { summary, .. }
            | AgentActivity::Narration { summary }
            | AgentActivity::TaskUpdate { summary }
            | AgentActivity::TurnFailed { summary, .. } => summary,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivityReport {
    pub activity: AgentActivity,
    pub parent_call_id: Option<String>,
}

impl ActivityReport {
    pub fn own_work(activity: AgentActivity) -> ActivityReport {
        ActivityReport {
            activity,
            parent_call_id: None,
        }
    }

    /// Operational text about the work, preserving its shape and clipped to
    /// the expanded activity bound. Every carrier that narrates its own
    /// machinery — a declined approval, an error the session survived, a
    /// review-mode transition — builds its row here, so the bound and the
    /// report kind have one owner.
    pub fn bounded_task_update(summary: &str) -> ActivityReport {
        ActivityReport::own_work(AgentActivity::TaskUpdate {
            summary: bounded_activity_text(summary),
        })
    }
}

/// What a session says about itself, subscribed at the moment it opened.
///
/// One stream per capability and never both: an opaque CLI wrapper paints
/// bytes, and a session protocol reports activity. Subscribed at the open
/// rather than at the pump because a harness's first words — its startup paint,
/// or a protocol child's `init` — can arrive before the pump is ever spawned.
pub struct SessionOutput {
    /// The terminal's bytes, for a session that offers one.
    pub bytes: Option<broadcast::Receiver<Vec<u8>>>,
    /// The session's own account of its work, for one that keeps it.
    pub activity: Option<broadcast::Receiver<ActivityReport>>,
    /// The session's notice that its surfaces moved, for one that keeps them
    /// ([`AgentSession::surfaces_changed`]). Carried here so the pump that
    /// watches it never has to read the session back off a registry.
    pub surfaces: Option<watch::Receiver<u64>>,
}

impl SessionOutput {
    /// The output of a session that paints.
    pub fn painting(bytes: broadcast::Receiver<Vec<u8>>) -> SessionOutput {
        SessionOutput {
            bytes: Some(bytes),
            activity: None,
            surfaces: None,
        }
    }

    pub fn painting_with_activity(
        bytes: broadcast::Receiver<Vec<u8>>,
        activity: Option<broadcast::Receiver<ActivityReport>>,
    ) -> SessionOutput {
        SessionOutput {
            bytes: Some(bytes),
            activity,
            surfaces: None,
        }
    }

    /// The output of a session that reports what it is doing.
    pub fn reporting(
        activity: broadcast::Receiver<ActivityReport>,
        surfaces: Option<watch::Receiver<u64>>,
    ) -> SessionOutput {
        SessionOutput {
            bytes: None,
            activity: Some(activity),
            surfaces,
        }
    }

    /// Neither stream — what a session Build cannot watch at all would hand
    /// back. [`open_session`](crate::harness::open_session) refuses one.
    pub fn silent() -> SessionOutput {
        SessionOutput {
            bytes: None,
            activity: None,
            surfaces: None,
        }
    }
}

/// Full access to a harness Build can only see the outside of.
///
/// A CLI wrapper is opaque: Build knows what it launched and what it reported,
/// and everything in between is paint. The terminal is the escape hatch for
/// exactly that — the human drops in and sees what Build cannot. A harness that
/// reports its own reasoning and tool calls is not opaque, so it has nothing to
/// escape to, and offers none of this.
pub trait TerminalView: Send + Sync {
    /// Subscribe to the session's output. Every subscriber sees each chunk from
    /// the moment it subscribes and observes `Closed` once the session ends.
    fn subscribe(&self) -> broadcast::Receiver<Vec<u8>>;

    /// Forward raw bytes from a human at an attached terminal, untouched.
    fn write_input(&self, bytes: &[u8]) -> Result<(), HarnessError>;

    /// Tell the session the human's viewport changed.
    fn resize(&self, size: PtySize) -> Result<(), HarnessError>;

    /// The OS process id behind the session, while it is still running.
    fn pid(&self) -> Option<u32>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_snapshots_remember_only_departures_from_working() {
        let starting = SessionStatusSnapshot::new(AgentStatus::Starting);
        let waiting = starting.transition(AgentStatus::Waiting).unwrap();
        assert_eq!(waiting.last_worked_at, None);
        let working = waiting.transition(AgentStatus::Working).unwrap();
        let ended = working
            .transition(AgentStatus::Ended { code: Some(0) })
            .unwrap();
        assert!(ended.last_worked_at.is_some());
        let resumed = ended.transition(AgentStatus::Working).unwrap();
        assert_eq!(resumed.last_worked_at, ended.last_worked_at);
    }

    #[test]
    fn a_turn_context_rides_every_later_status_transition() {
        let context = TurnContext {
            context_tokens: 120_000,
            cache_read_tokens: 4_000,
        };
        let starting = SessionStatusSnapshot::new(AgentStatus::Starting);
        assert_eq!(starting.context, None);
        let working = SessionStatusSnapshot {
            context: Some(context),
            ..starting.transition(AgentStatus::Working).unwrap()
        };
        let waiting = working.transition(AgentStatus::Waiting).unwrap();
        assert_eq!(waiting.context, Some(context));
    }

    #[test]
    fn successful_turn_count_survives_status_response_and_limit_updates() {
        let completed = SessionStatusSnapshot::new(AgentStatus::Working).completed_turn();
        assert_eq!(completed.successful_turn_count, 1);
        assert_eq!(completed.successful_response_count, 0);
        let waiting = completed.transition(AgentStatus::Waiting).unwrap();
        assert_eq!(waiting.successful_turn_count, 1);
        let answered = waiting.successful_response();
        assert_eq!(answered.successful_turn_count, 1);
        let limited = answered.limited(crate::harness::usage_limit::UsageLimited {
            said: "usage exhausted".into(),
            resets_at: None,
        });
        assert_eq!(limited.successful_turn_count, 1);
        assert_eq!(limited.completed_turn().successful_turn_count, 2);
    }

    #[test]
    fn a_sent_turn_preserves_its_limit_until_the_harness_answers() {
        let limit = crate::harness::usage_limit::UsageLimited {
            said: "usage exhausted".to_string(),
            resets_at: None,
        };
        let limited = SessionStatusSnapshot::new(AgentStatus::Waiting).limited(limit.clone());
        let sent = limited.transition(AgentStatus::Working).unwrap();
        assert_eq!(sent.usage_limit, Some(limit));
        assert_eq!(sent.usage_limit_count, 1);
        assert_eq!(sent.successful_response_count, 0);

        let answered = sent.successful_response();
        assert!(answered.usage_limit.is_none());
        assert_eq!(answered.successful_response_count, 1);
        assert_eq!(
            answered
                .transition(AgentStatus::Waiting)
                .unwrap()
                .successful_response_count,
            1
        );
    }

    #[test]
    fn an_identical_limit_after_a_retry_is_a_new_event() {
        let limit = crate::harness::usage_limit::UsageLimited {
            said: "usage exhausted".to_string(),
            resets_at: None,
        };
        let first = SessionStatusSnapshot::new(AgentStatus::Waiting).limited(limit.clone());
        let second = first.limited(limit);
        assert_eq!(second.usage_limit_count, 2);
    }

    #[test]
    fn publishing_a_turn_context_wakes_watchers_only_when_it_changes() {
        let (updates, mut changed) =
            watch::channel(SessionStatusSnapshot::new(AgentStatus::Working));
        let context = TurnContext {
            context_tokens: 9,
            cache_read_tokens: 3,
        };
        publish_context(&updates, context);
        assert!(changed.has_changed().unwrap());
        assert_eq!(changed.borrow_and_update().context, Some(context));
        assert_eq!(changed.borrow().status, AgentStatus::Working);
        publish_context(&updates, context);
        assert!(!changed.has_changed().unwrap());
    }

    /// A session that reports its own turn boundaries and has nothing to escape
    /// to — the shape [`AgentSession`] exists for.
    struct ProtocolSession;

    impl AgentSession for ProtocolSession {
        fn send_turn(&self, _turn: &Turn) -> Result<(), HarnessError> {
            Ok(())
        }
        fn status(&self) -> AgentStatus {
            AgentStatus::Working
        }
        fn quiet_for(&self) -> Duration {
            Duration::ZERO
        }
        fn exited_within(&self, _timeout: Duration) -> bool {
            false
        }
        fn end(&self) {}
        fn backdate_last_output(&self, _ago: Duration) {}
    }

    /// Both capabilities default to absent, so each carrier declares only the
    /// one it has: an opaque CLI wrapper offers the terminal, a session that
    /// reports its own reasoning and tool calls offers the activity stream.
    #[test]
    fn a_session_that_says_nothing_about_its_capabilities_offers_neither() {
        let session: Box<dyn AgentSession> = Box::new(ProtocolSession);
        assert!(session.terminal().is_none());
        assert!(session.activity().is_none());
    }

    #[test]
    fn a_session_that_says_nothing_about_surfaces_has_none() {
        let session: Box<dyn AgentSession> = Box::new(ProtocolSession);
        assert!(session.surfaces().is_none());
        assert!(session.surfaces_changed().is_none());
    }

    #[test]
    fn turns_freeze_an_addressed_choice_without_changing_legacy_construction() {
        let legacy = Turn::new("legacy");
        assert_eq!(legacy.text, "legacy");
        assert_eq!(legacy.choice, None);

        let choice = ModelChoice::default();
        let frozen = Turn::with_choice("addressed", choice.clone(), 7);
        assert_eq!(frozen.text, "addressed");
        assert_eq!(
            frozen.choice,
            Some(FrozenTurnChoice {
                model_choice: choice,
                revision: 7,
            })
        );
    }

    #[test]
    fn sessions_require_restart_for_frozen_choices_unless_they_opt_in() {
        let session: Box<dyn AgentSession> = Box::new(ProtocolSession);
        assert!(!session.accepts_turn_choice());
        assert_eq!(
            session.turn_choice_support(&ModelChoice::default()),
            TurnChoiceSupport::RestartRequired
        );
    }

    /// Stopping a turn defaults to "no", and the refusal says where the thing
    /// actually lives instead of falling back to something different — the
    /// `require_shell_kind` manner. Naming the conversation defaults to "no"
    /// the same way.
    #[test]
    fn a_session_that_says_nothing_about_stopping_a_turn_refuses_and_says_where_to_go() {
        let session: Box<dyn AgentSession> = Box::new(ProtocolSession);
        assert!(!session.can_interrupt());
        assert!(session.session_id().is_none());

        let refused = session.interrupt().expect_err("the default is a refusal");
        assert!(
            matches!(&refused, HarnessError::Unsupported(said) if said.contains("terminal")
                && said.contains("Esc")),
            "the refusal carries the sentence a bare `None` could not: {refused}"
        );
    }

    /// A refusal implies the flag was false, so the SPA can never offer a
    /// control the session then refuses.
    ///
    /// One way only: a false flag does NOT imply a refusal, because it also
    /// covers a session with no turn to stop — which the call answers with the
    /// satisfied no-op.
    #[test]
    fn a_session_that_refuses_an_interrupt_never_offered_one() {
        let session: Box<dyn AgentSession> = Box::new(ProtocolSession);
        assert!(session.interrupt().is_err());
        assert!(!session.can_interrupt());
    }

    /// Every carrier that reports operational text builds the same bounded row
    /// through one constructor, so the clip rule has one owner.
    #[test]
    fn a_bounded_task_update_preserves_shape_and_clips_at_the_expanded_bound() {
        let sprawling = format!("operational\n text {}", "x".repeat(ACTIVITY_TEXT_LIMIT));
        let report = ActivityReport::bounded_task_update(&sprawling);
        assert_eq!(report.parent_call_id, None);
        assert!(matches!(report.activity, AgentActivity::TaskUpdate { .. }));
        assert_eq!(
            report.activity.summary().chars().count(),
            ACTIVITY_TEXT_LIMIT + 1,
            "the clipped summary keeps the ellipsis the bound adds"
        );
        assert!(report.activity.summary().contains('\n'));
    }

    /// The capability defaults to absent, so a harness that is not opaque gets
    /// a terminal-free session without writing a line about terminals.
    #[test]
    fn a_session_that_says_nothing_about_terminals_has_none() {
        let session: Box<dyn AgentSession> = Box::new(ProtocolSession);
        assert!(session.terminal().is_none());
        assert_eq!(session.status(), AgentStatus::Working);
        session.send_turn(&Turn::new("take this turn")).unwrap();
    }
}
