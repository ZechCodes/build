use super::busy_ticks::{tick_lock, BusySkips};
use super::pumps::capture_conversation_names_within;
use super::sessions::{PublishedTab, ShellTabFact, WireLookup};
use crate::api::clients::DeclaredClient;
use crate::api::API_VERSION;
use crate::app::{
    err, off_the_workers, record_idle_in_thread, require_str, AppMutex, AppState, HarnessExit,
    IdleObservation, TabKey,
};
use crate::changes::{Kind, ANNOUNCED_EVENTS, MAX_BATCH_MS, MIN_BATCH_MS};
use crate::encoding::b64decode;
use crate::execution::{AfterReply, CallContext as SessionSender};
use crate::models::AgentProvider;
use crate::pty::HarnessSpec;
use crate::screen::{AttachSnapshot, SnapshotTooLarge, TerminalHandle};
use crate::timing::FrameTimer;
use portable_pty::PtySize;
use serde_json::{json, Value};
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;
use std::time::Duration;

mod cleanup;
mod create;
mod holds;
mod lookup;
mod scope;
mod scope_resolution;

pub(in crate::app) use lookup::{adopt_listed_workspace, term_close};
pub(in crate::app) use scope_resolution::{
    CapturedScope, ScopeInputs, ScopeProject, ScopeRoots, ScopeRun, ScopeUse, Selector,
};

use scope::resolve_terminal_scope;

pub(in crate::app) fn terminal_scope_root(
    state: &mut AppState,
    params: &Value,
) -> Result<std::path::PathBuf, String> {
    Ok(resolve_terminal_scope(state, params)?.root)
}
pub(in crate::app) use scope::source_scope_requested;
pub(in crate::app) use scope::{TermScope, TerminalScope};
pub(crate) use scope::{MOVED_TERMINAL_SOURCE, SOURCE_SHELLS_LIVE, SOURCE_TERMINAL_BUSY};

#[derive(Debug)]
pub(in crate::app) enum TerminalAttachError {
    Domain(String),
    SnapshotTooLarge,
}

impl From<String> for TerminalAttachError {
    fn from(error: String) -> Self {
        Self::Domain(error)
    }
}

impl From<SnapshotTooLarge> for TerminalAttachError {
    fn from(_: SnapshotTooLarge) -> Self {
        Self::SnapshotTooLarge
    }
}

/// What a client is told about the tab it just attached to.
pub(in crate::app) struct TabFacts {
    pub(in crate::app) term_id: String,
    pub(in crate::app) live: bool,
    pub(in crate::app) provider: Option<AgentProvider>,
}

/// One tab's client-facing surface, taken out of the registry together: what
/// the reply says about the tab, and the terminal the client attaches to.
pub(in crate::app) struct TabAttachment {
    pub(in crate::app) facts: TabFacts,
    pub(in crate::app) terminal: TerminalHandle,
}

/// The one kind of program a user terminal runs, on the wire. `term.create`
/// echoes it and `term.list` carries it, so a reloaded client still labels the
/// tab by what is actually in it.
pub(in crate::app) const SHELL_TAB_KIND: &str = "shell";

/// At most this many user terminals daemon-wide, all worktrees combined. An
/// agent tab never counts against it — there is at most one per worktree, and
/// it must stay reachable however many shells are open.
pub(in crate::app) const MAX_USER_TERMINALS: usize = 16;

/// Refuse a `term.create` that asks for anything but the user's shell.
///
/// A user terminal used to be able to spawn `claude`/`codex` directly — the
/// provider's CLI with its approvals bypass and NO `done` MCP server. That was
/// an agent in a worktree Build could not talk to, could not route a report
/// from, and did not count as the worktree's one agent: the only way to get a
/// second agent into a directory. It is gone, so "one worktree, one agent,
/// Build owns it" is a structural property rather than an intention.
///
/// An old client that asks for one is told loudly where the agent lives.
/// Falling back to a shell would run a different program than was asked for,
/// silently, which is the failure mode this refusal exists to prevent.
pub(in crate::app) fn require_shell_kind(params: &Value) -> Result<(), String> {
    match params.get("kind").and_then(Value::as_str) {
        None | Some("") | Some(SHELL_TAB_KIND) => Ok(()),
        // Any provider Build knows how to dispatch, not a list kept here: a
        // client asking for a harness by name gets the same answer whichever
        // one it named, including one added after this client shipped.
        Some(named_agent) if AgentProvider::from_wire(named_agent).is_some() => Err(format!(
            "a user terminal cannot run {named_agent} — an agent is created with \
             agent.add and lives in the agent rail, which is what makes every \
             agent in a worktree Build-owned"
        )),
        Some(other) => Err(format!(
            "unknown terminal kind {other:?} — a user terminal is always the shell"
        )),
    }
}

/// Refuse a terminal call on an agent whose session has no terminal.
///
/// The terminal is the escape hatch into a harness Build can only see the
/// outside of. A harness that reports its own reasoning and tool calls is not
/// opaque, so it has nothing to escape to and offers no basement to drop into
/// — and a client that asks anyway is told where that agent's work actually is.
///
/// Same precedent as [`require_shell_kind`], for the same reason: falling back
/// would attach a grid nothing paints into, or answer `ok` to keystrokes no
/// process will ever read, which is the silent-wrong-thing failure loud
/// refusals exist to prevent.
pub(in crate::app) fn no_terminal_here(term_id: &str) -> String {
    format!(
        "{term_id} has no terminal — this agent reports its reasoning, tool calls and \
         messages into its conversation, which is where its work is read"
    )
}

/// The harness a shell tab spawns in its worktree root: `-i -l`, so the user
/// gets their own rc files and prompt — their machine, shown honestly.
pub(in crate::app) fn shell_harness_spec(shell: &str) -> HarnessSpec {
    HarnessSpec::new(shell)
        .arg("-i")
        .arg("-l")
        .env("TERM", "xterm-256color")
        .as_terminal()
}

pub(in crate::app) fn terminal_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Greet a browser session: announce what this bridge pushes, and subscribe the
/// session to the update-status and models pushes.
///
/// Every session speaks the subscriptions contract: it hears no change until
/// it calls `changes.subscribe`. The `"changes"` param a client greets with is
/// still accepted and changes nothing — the legacy `board.changed` /
/// `entity.changed` contract it once chose between was cut (#207). A tab still
/// running an older SPA greets without it first, reads `changes.subscriptions`
/// off the answer, and greets again asking for subscriptions.
///
/// `push_events: true` is the feature detection. A bridge that predates push
/// invalidation answers `unknown method: session.hello`, and a client that
/// predates it never asks — so a new SPA against an old bridge, and an old SPA
/// against this one, both fall back to polling with nothing to configure.
///
/// Idempotent: a client may greet again after a reconnect.
pub(in crate::app) fn session_hello(
    state: &Arc<AppMutex>,
    sender: &SessionSender,
    params: &Value,
    timer: &FrameTimer,
) -> Result<Value, String> {
    // The client record happens with the app mutex released — it takes its
    // own leaf lock, and nothing in this daemon may nest one lock inside
    // another it did not have to. The greeting and the pushes come from the
    // handler's capture when it has one, so a greeting never queues behind
    // a device writer.
    let greeting = match state.session_leaves() {
        Some(leaves) => leaves.greet(sender),
        None => {
            let app = timer.lock(state);
            let mut greeting = app.session_greeting(sender.bridge_epoch());
            let peers = app.peers_slot();
            drop(app);
            peers.get().advertise_peer_features(sender, &mut greeting);
            if sender.has_events() {
                timer.lock(state).subscribe_session_pushes(sender);
            }
            greeting
        }
    };
    timer.clock().clients().record(
        sender.session_id(),
        DeclaredClient::from_hello_params(params),
    );
    sender.opening().mark_greeted();
    Ok(greeting)
}

impl AppState {
    /// Authoritative hello metadata without capturing an application event sink.
    pub(crate) fn session_greeting(&self, bridge_epoch: &str) -> Value {
        let changes = self.changes();
        let mut capabilities = crate::api::capabilities(self.qa_agent);
        if self.cli_readings.dynamic_picker_enabled() {
            capabilities.push(crate::api::DYNAMIC_MODEL_CATALOG_CAPABILITY);
        }
        #[cfg(test)]
        let capabilities: Vec<_> = capabilities
            .into_iter()
            .filter(|name| {
                *name != crate::api::SECRETS_MANAGEMENT_CAPABILITY
                    || self.secret_management.is_enabled()
            })
            .collect();
        let advertised = |name: &&str| crate::changes::event_is_advertised(name, &capabilities);
        let events: Vec<_> = ANNOUNCED_EVENTS.into_iter().filter(advertised).collect();
        let kinds: Vec<_> = Kind::ALL
            .into_iter()
            .map(Kind::as_str)
            .filter(advertised)
            .collect();
        let journal_incarnation = self
            .store
            .as_ref()
            .map(|store| store.journal_incarnation().to_owned());
        json!({
            "api_version": API_VERSION,
            "bridge_epoch": bridge_epoch,
            "journal_incarnation": journal_incarnation,
            "capabilities": capabilities,
            "ack_confirm_methods": crate::api::writes::ACK_CONFIRM_METHODS,
            "push_events": true,
            "events": events,
            "coalesce_window_ms": changes.window().as_millis() as u64,
            // What a Part 1 adapter reads instead of probing for
            // `changes.subscribe`: whether this bridge serves subscriptions, the
            // kinds it filters on, whether an item carries what moved or only
            // its name, and the clamp on a batch interval.
            "changes": {
                "subscriptions": true,
                "mode": "subscriptions",
                "kinds": kinds,
                // `"bodies"`: every item carries the shape it names, so a client
                // paints from the push instead of refetching after it. The one
                // older answer this replaces is `"names"`, which no bridge that
                // reports this field ever sends.
                "items": "bodies",
                "batch_ms": { "min": MIN_BATCH_MS, "max": MAX_BATCH_MS },
            },
            // Whether this bridge can carry files on a task (spec: Tasks →
            // Attachments). Stated outright rather than left to the minor, because
            // a composer that offers a paperclip against a bridge with no
            // `tasks.attach` offers a press that cannot work.
            // `watching`: the watch verbs, the read marks, and `tracker_task`
            // rows on the inbox. Stated beside `attachments` rather than left to
            // the minor, for the same reason — an inbox that offers a Done press
            // against a bridge that cannot clear watched task rows offers one that cannot
            // work.
            "tasks": { "attachments": true, "watching": true },
            "thread_post_operations": {
                "version": 1,
                "status_method": "thread.operation",
                "states": ["queued", "claimed", "delivered", "uncertain"],
            },
            "message_context": { "version": 1 },
        })
    }
}

/// The numeric suffix of a minted `term-<n>` id — the `term.list` sort key.
pub(in crate::app) fn term_id_suffix(term_id: &str) -> u64 {
    term_id
        .strip_prefix("term-")
        .and_then(|n| n.parse::<u64>().ok())
        .unwrap_or(u64::MAX)
}

/// Create one of the human's shells: parse + resolve the scope server-side
/// (never a client path), enforce the cap, spawn their login shell in the
/// worktree root, and start its pump immediately — the screen model
/// accumulates even before the first attach.
///
/// Only a shell. A worktree's agent is not created here; it is
/// [`ensure_agent_tab`]'s, and it is the only agent the worktree gets.
pub(in crate::app) fn term_create(
    state: &Arc<AppMutex>,
    sender: Option<&SessionSender>,
    params: &Value,
    timer: &FrameTimer,
    after_reply: &mut AfterReply,
) -> Result<Value, String> {
    create::create(state, sender, params, timer, after_reply)
}

/// Attach this client to a tab by its wire id — `term-<n>` or
/// `agent:<worktree_id>`, one verb over one id space.
///
/// Registers the caller's [`SessionSender`] for live output and returns the
/// current **screen snapshot** + cursor. Reconnect is just another attach: a
/// new session re-registers and gets a fresh snapshot. Creation is
/// `term.create`'s (a shell) or a delivery's (the agent) job.
pub(in crate::app) fn term_attach(
    state: &Arc<AppMutex>,
    sender: &SessionSender,
    params: &Value,
    timer: &FrameTimer,
    after_reply: &mut AfterReply,
) -> Result<Value, crate::api::ApiError> {
    let cols = params.get("cols").and_then(Value::as_u64).unwrap_or(80) as u16;
    let rows = params.get("rows").and_then(Value::as_u64).unwrap_or(24) as u16;
    let attachment = lookup::attachment(state, sender, params, timer, after_reply)?;
    attach_to_tab(attachment, sender, cols, rows)
        .map_err(|error| crate::app::rpc::terminal_attach_refusal("term.attach", params, error))
}

/// Write client keystrokes (base64) to a tab's PTY, by id. Input to the agent
/// tab is allowed by design — its PTY is a full terminal on the user's machine
/// and the terminal is the basement — and an agent whose process has ended
/// surfaces "no active agent session" rather than swallowing the keystrokes.
///
/// An agent with no terminal has no basement to type into, and hears about it
/// ([`no_terminal_here`]) before its state is consulted: that is a property of
/// the session, not of whether it happens to be running.
///
/// The handle is read from the published tab index, so the write never waits
/// for the app mutex, and is written to with no lock held. A child that has
/// stopped draining its pty blocks the write for as long as it likes; under
/// the mutex that one child wedges the whole daemon, and off it, one worker.
pub(in crate::app) fn term_input(
    state: &Arc<AppMutex>,
    sender: &SessionSender,
    params: &Value,
    timer: &FrameTimer,
) -> Result<Value, String> {
    let term_id = require_str(params, "term_id")?;
    let data = b64decode(&require_str(params, "data")?)?;
    let (live, terminal) = terminal_access(state, sender, &term_id, timer)?;
    if !live {
        return Err("no active agent session".to_string());
    }
    if !sender.execution_is_live() {
        return Err("request authorization has ended".into());
    }
    terminal.write_input(&data)?;
    Ok(json!({ "ok": true }))
}

/// Resize a tab's PTY and screen model, by id. The resize only applies while
/// the session is live; a dead resize is a no-op `live: false` so a retained
/// last screen is never garbled.
///
/// A session with no terminal refuses instead, live or not: a viewport means
/// nothing to a session with no grid, so `live: false` there would be a quiet
/// "nothing to do" in place of a reason.
///
/// Off the lock for the same reason as [`term_input`]: the ioctl goes to a
/// child that may not answer.
pub(in crate::app) fn term_resize(
    state: &Arc<AppMutex>,
    sender: &SessionSender,
    params: &Value,
    timer: &FrameTimer,
) -> Result<Value, String> {
    let term_id = require_str(params, "term_id")?;
    let cols = params.get("cols").and_then(Value::as_u64).unwrap_or(80) as u16;
    let rows = params.get("rows").and_then(Value::as_u64).unwrap_or(24) as u16;
    let (live, terminal) = terminal_access(state, sender, &term_id, timer)?;
    if live {
        if !sender.execution_is_live() {
            return Err("request authorization has ended".into());
        }
        terminal.resize(cols, rows)?;
    }
    Ok(json!({ "ok": true, "live": live }))
}

/// Report how far this client has applied a tab's output — the client half of
/// terminal flow control, on the same id space as every other `term.*` verb
/// (`term-<n>` or `agent:<worktree_id>`).
///
/// Advisory by design: it moves one number and may push one resync snapshot to
/// the caller. An unknown id errors like the rest of the family, so a stale
/// client drops the tab rather than acking into a terminal that is gone.
pub(in crate::app) fn term_ack(
    state: &Arc<AppMutex>,
    sender: &SessionSender,
    params: &Value,
    timer: &FrameTimer,
) -> Result<Value, String> {
    let term_id = require_str(params, "term_id")?;
    let cursor = params
        .get("cursor")
        .and_then(Value::as_u64)
        .ok_or("missing cursor")?;
    // A client that was never allowed to attach has nothing to acknowledge,
    // so it hears the same refusal rather than acking into a screen that is
    // not there.
    let screen = match published_tab(state, &term_id) {
        Some(tab) => tab?.terminal_handle()?.screen().clone(),
        None => {
            let s = timer.lock(state);
            let key = s.tab_key_of_wire_id(&term_id)?;
            s.session_registry.terminal_screen(&key)?
        }
    };
    // The ack may push one resync snapshot to the caller, so it happens with the
    // app mutex released like every other write to a screen.
    if !sender.terminal_effect_is_live() {
        return Err("request authorization has ended".into());
    }
    screen.ack(sender.terminal_client_id(), cursor);
    Ok(json!({ "ok": true }))
}

/// One tab by wire id from the published index, which every registry write
/// republishes before it releases the app mutex. `None` when several tabs
/// answer to the id: the registry's own pick among them follows its map
/// order, so the caller asks it under the lock.
fn published_tab(state: &AppMutex, term_id: &str) -> Option<Result<Arc<PublishedTab>, String>> {
    match state.tabs().load().by_wire_id(term_id) {
        WireLookup::Unknown => Some(Err("unknown term_id".into())),
        WireLookup::One(tab) => Some(Ok(tab)),
        WireLookup::Ambiguous => None,
    }
}

/// Whether a tab's session is live, and its terminal, for input and resize.
fn terminal_access(
    state: &AppMutex,
    sender: &SessionSender,
    term_id: &str,
    timer: &FrameTimer,
) -> Result<(bool, TerminalHandle), String> {
    let Some(tab) = published_tab(state, term_id) else {
        let s = timer.lock(state);
        if !sender.execution_is_live() {
            return Err("request authorization has ended".into());
        }
        let key = s.tab_key_of_wire_id(term_id)?;
        return s.session_registry.terminal_access(&key);
    };
    if !sender.execution_is_live() {
        return Err("request authorization has ended".into());
    }
    let tab = tab?;
    let terminal = tab.terminal_handle()?;
    Ok((tab.session_is_live(), terminal))
}

/// The attach reply, written in one place so both verbs answer in one shape.
pub(in crate::app) fn attach_view(facts: TabFacts, screen: AttachSnapshot) -> Value {
    json!({
        "term_id": facts.term_id,
        "live": facts.live,
        "provider": facts.provider,
        "snapshot": screen.snapshot,
        "cursor": screen.cursor,
        "cols": screen.cols,
        "rows": screen.rows,
    })
}

/// Register `sender` on a tab's screen and describe what it should render.
///
/// The one attach body both verbs run: match the PTY to this client's viewport
/// (a TUI draws to the size it was told, so a mismatch garbles), then hand back
/// the snapshot and the monotonic cursor the pump will push from. A DEAD tab is
/// never resized — its retained screen is the last thing its agent painted and
/// must stay legible.
///
/// Called with the app mutex RELEASED. What makes the snapshot and the
/// registration atomic is the screen's OWN lock, which the pump feeds through:
/// no byte can land between them.
pub(in crate::app) fn attach_to_tab(
    attachment: TabAttachment,
    sender: &SessionSender,
    cols: u16,
    rows: u16,
) -> Result<Value, TerminalAttachError> {
    let viewport = attachment.facts.live.then_some((cols, rows));
    let reading = attachment
        .terminal
        .attach_checked(&sender.for_terminal_screen(), viewport)?;
    Ok(attach_view(attachment.facts, reading))
}

impl AppState {
    /// How many of the human's own shells the tab registry holds. The
    /// daemon-wide terminal cap counts these and never an agent tab: an agent
    /// is Build's, always reachable, and must not be crowded out by shells.
    pub(in crate::app) fn shell_tab_count(&self) -> usize {
        self.session_registry.shell_count()
    }

    /// The registry key a wire id addresses — `term-<n>` for a shell,
    /// `agent:<worktree_id>` for a worktree's agent.
    ///
    /// One id space, one resolver. Every wire-facing verb funnels through here,
    /// so a stale client holding a tab that no longer exists gets one
    /// consistent "unknown term_id" and drops the tab — rather than a tab that
    /// attaches and then silently swallows every keystroke, which is what a
    /// second, half-migrated `starts_with("agent:")` branch would produce.
    ///
    /// A scan, not a map hit: the registry is keyed by worktree and there are
    /// only ever a handful of live tabs.
    pub(in crate::app) fn tab_key_of_wire_id(&self, wire_id: &str) -> Result<TabKey, String> {
        self.session_registry.key_for_wire_id(wire_id)
    }

    /// The same rows, for a root already resolved: what `term.list` answers
    /// with, and what a `terminals` push item carries.
    pub(in crate::app) fn shell_tabs_for(&self, scope: &TerminalScope) -> Vec<Value> {
        shell_tab_rows(&self.session_registry.shell_tabs(), scope)
    }

    /// What one tab hands a client that attaches to it, taken out of the
    /// registry so the attach itself runs with the app mutex released.
    pub(in crate::app) fn attachment(&self, key: &TabKey) -> Result<TabAttachment, String> {
        self.session_registry.attachment(key)
    }

    /// A session ended: detach it from every tab so the pumps stop encrypting
    /// (and serializing) output frames into a session the relay will just drop.
    ///
    /// Its peer connection goes the same way: an ICE negotiation belongs to the
    /// session that offered it, and this runs only on a real session end — the
    /// teardown rule (`carrier.rs`), never a bare relay-socket loss.
    ///
    /// A screen waiting for its first spawn is a tab one step early and follows
    /// the same rule: [`ensure_agent_tab`] carries its clients onto the real
    /// screen, so a session left behind here would be pushed to for the life of
    /// that tab. The screen itself stays in the registry however empty it is:
    /// an attach clones it under the app mutex and registers on it with the
    /// mutex released, so the client arriving as the last one leaves must
    /// still find it where the spawn will look. Emptied, it carries no
    /// viewport — the spawn is sized the way an unwatched spawn always was —
    /// and the next attach's viewport resizes it. It is bounded at one per
    /// agent key and leaves with the spawn that inherits it, the agent's
    /// retirement, or the reaper.
    pub(in crate::app) fn drop_session(&mut self, session_id: &str) {
        self.drop_ended_session_uploads(session_id);
        self.peers().end_session(session_id);
        for screen in self.session_registry.screen_handles() {
            screen.detach(session_id);
        }
    }

    /// Periodically close tabs whose worktree vanished out-of-band (nothing
    /// went through `finish_*_mutation` — e.g. the user deleted a worktree by
    /// hand). Runs beside `spawn_idle_monitor`.
    pub fn spawn_terminal_reaper(state: Arc<AppMutex>, interval: Duration) {
        tokio::spawn(async move {
            let mut skips = BusySkips::default();
            loop {
                tokio::time::sleep(interval).await;
                let reaping = Arc::clone(&state);
                let wait = skips.wait();
                let reaped = off_the_workers(move || {
                    Self::reap_orphaned_terminals_within(&reaping, std::path::Path::exists, wait)
                })
                .await;
                skips.record(reaped.is_some());
            }
        });
    }

    /// Demote every working plan/run whose harness has crashed/exited or gone
    /// quiet without a `done` to `idle_unreported`, persisting the transition.
    /// Returns the demoted ids. The scope's quiescence rule: silence is an
    /// anomaly signal, never a completion — without this a crashed agent would
    /// leave its entity stuck in drafting/building for the daemon's whole life.
    pub(in crate::app) fn mark_idle_tasks(&mut self, quiet_threshold: Duration) -> Vec<String> {
        // For each demoted entity, remember whether its harness *exited* (with
        // which code) versus merely fell silent — an exited harness gets the
        // "agent exited unexpectedly (exit code N)" last_error so the crash is
        // legible; a quiet-but-alive one does not.
        //
        // The signal comes from the worktree's agent TAB, and silence is
        // measured from the last turn Build submitted there. A tab's agent
        // survives every phase boundary, so raw PTY silence would demote a run
        // the moment it was re-dispatched after a long quiet review.
        //
        // NO tab at all is the loudest anomaly of the three, not a reason to
        // look away: Build owns every agent and keeps it as a tab for the life
        // of its worktree, so a working entity without one has a delivery that
        // failed or a worktree that was reaped out from under it. Only a turn
        // still on its way (`turn_undelivered`) explains a missing tab
        // innocently, and it explains it for seconds, not for the daemon's
        // life. A tabless demotion claims no exit code — nothing exited.
        let idle_check =
            |observation: Option<IdleObservation>, turn_undelivered: bool| match observation {
                None if turn_undelivered => None,
                None => Some(None),
                Some(IdleObservation::Active) => None,
                Some(IdleObservation::Idle {
                    exit_code: Some(code),
                    epitaph,
                }) => Some(Some(HarnessExit { code, epitaph })),
                Some(IdleObservation::Idle {
                    exit_code: None, ..
                }) => Some(None),
            };
        let idle_plans: Vec<_> = self
            .plans
            .iter()
            .filter(|(_, a)| a.plan.state.is_working())
            .filter(|(id, _)| self.refuse_archived_entity(id).is_ok())
            .filter(|(id, _)| !self.run_recovery_reserved(id))
            .filter(|(id, a)| !self.stopped_at_usage_limit(id, &a.agents))
            .filter_map(|(id, a)| {
                let root = a
                    .workspace
                    .as_ref()
                    .map(|workspace| Self::canonical_root(&workspace.checkout))?;
                idle_check(
                    self.session_registry.idle_observation(
                        &TabKey::agent(&root, &a.agents.primary()?.id),
                        quiet_threshold,
                    ),
                    self.agent_turn_is_undelivered(id),
                )
                .map(|exit| (id.clone(), root, exit))
            })
            .collect();
        let idle_runs: Vec<_> = self
            .runs
            .iter()
            .filter(|(_, a)| a.run.state.is_working())
            .filter(|(id, _)| self.refuse_archived_entity(id).is_ok())
            .filter(|(id, _)| !self.run_recovery_reserved(id))
            .filter(|(id, a)| !self.stopped_at_usage_limit(id, &a.agents))
            .filter_map(|(id, a)| {
                let root = Self::canonical_root(&a.worktree.path);
                idle_check(
                    self.session_registry.idle_observation(
                        &TabKey::agent(&root, &a.agents.primary()?.id),
                        quiet_threshold,
                    ),
                    self.agent_turn_is_undelivered(id),
                )
                .map(|exit| (id.clone(), root, exit))
            })
            .collect();

        let mut idle_ids: Vec<String> = Vec::new();
        for (plan_id, root, exit_code) in idle_plans {
            idle_ids.push(plan_id.clone());
            let Some(mut active) = self.plans.remove(&plan_id) else {
                continue;
            };
            let outcome = match self.project_of(&plan_id).and_then(|pid| {
                self.orch_for(&pid)
                    .and_then(|orch| orch.on_plan_idle(&mut active).map_err(err))
            }) {
                Ok(()) => Ok(()),
                Err(e) => Err(e),
            };
            if let Err(e) = outcome {
                eprintln!("idle monitor {plan_id}: {e}");
            }
            if let Some(exit) = &exit_code {
                active.last_error = Some(exit.describe());
            }
            record_idle_in_thread(active.agents.sole_thread_mut(), exit_code.as_ref());
            self.retire_idle_clock(&plan_id, &root, &mut active.agents);
            let persisted = self.finish_plan_mutation(plan_id.clone(), active);
            if let Err(e) = persisted {
                eprintln!("idle monitor {plan_id}: {e}");
            }
        }
        for (run_id, root, exit_code) in idle_runs {
            idle_ids.push(run_id.clone());
            let Some(mut active) = self.runs.remove(&run_id) else {
                continue;
            };
            let outcome = self.project_of(&run_id).and_then(|pid| {
                self.project_for(&pid)?
                    .orch
                    .on_run_idle(&mut active)
                    .map_err(err)
            });
            if let Err(e) = outcome {
                eprintln!("idle monitor {run_id}: {e}");
            }
            if let Some(exit) = &exit_code {
                active.last_error = Some(exit.describe());
            }
            if let Err(e) = self.record_on_run_conversation(&mut active, |thread| {
                record_idle_in_thread(thread, exit_code.as_ref())
            }) {
                eprintln!("idle monitor {run_id}: {e}");
            }
            self.retire_idle_clock(&run_id, &root, &mut active.agents);
            let persisted = self.finish_run_mutation(run_id.clone(), active);
            if let Err(e) = persisted {
                eprintln!("idle monitor {run_id}: {e}");
            }
        }
        idle_ids
    }

    fn retire_idle_clock(
        &self,
        owner: &str,
        root: &std::path::Path,
        agents: &mut crate::agent::AgentRoster,
    ) {
        if let Some(agent) = agents.primary_mut().filter(|agent| {
            agent.working_since.is_some()
                && !self.agent_clock_has_session(owner, &agent.id, Some(root))
        }) {
            agent.working_since = None;
        }
    }

    /// Whether an entity's agent went quiet because its harness ran out of
    /// usage (task #58). That is not an agent walking off without reporting:
    /// it is idle with the limit as its reason, which the wire already says,
    /// and it is started again when the limit lifts.
    fn stopped_at_usage_limit(&self, entity_id: &str, agents: &crate::agent::AgentRoster) -> bool {
        agents
            .primary()
            .is_some_and(|agent| self.usage_limits.stopped(entity_id, &agent.id))
    }

    /// Watch every working task's harness and demote crashed/quiet ones to
    /// `idle_unreported` — the daemon-side driver for [`Self::mark_idle_tasks`].
    pub fn spawn_idle_monitor(
        state: Arc<AppMutex>,
        quiet_threshold: Duration,
        poll_interval: Duration,
    ) {
        tokio::spawn(async move {
            let mut sweep_skips = BusySkips::default();
            let mut capture_skips = BusySkips::default();
            loop {
                tokio::time::sleep(poll_interval).await;
                let sweeping = Arc::clone(&state);
                (sweep_skips, capture_skips) = off_the_workers(move || {
                    AppState::idle_monitor_tick(
                        &sweeping,
                        quiet_threshold,
                        &mut sweep_skips,
                        &mut capture_skips,
                    );
                    (sweep_skips, capture_skips)
                })
                .await;
            }
        });
    }

    /// One tick of [`Self::spawn_idle_monitor`], recording its outcome in
    /// the loop's run counters. The sweep and the name capture each keep
    /// their own: a sweep that runs says nothing about whether the capture
    /// after it did. A skipped sweep never reached the capture, so the
    /// capture's counter is left as it was.
    fn idle_monitor_tick(
        state: &Arc<AppMutex>,
        quiet_threshold: Duration,
        sweep_skips: &mut BusySkips,
        capture_skips: &mut BusySkips,
    ) {
        let captured = Self::sweep_idle_within(
            state,
            quiet_threshold,
            sweep_skips.wait(),
            capture_skips.wait(),
        );
        sweep_skips.record(captured.is_some());
        if let Some(captured) = captured {
            capture_skips.record(captured);
        }
    }

    /// One tick of the idle monitor that skips a busy device.
    #[cfg(test)]
    fn sweep_idle(state: &Arc<AppMutex>, quiet_threshold: Duration) -> bool {
        Self::sweep_idle_within(state, quiet_threshold, false, false).is_some()
    }

    /// One tick of the idle monitor: demote, reap finished routers, then ask
    /// the live agents their conversations' names. Unless `wait`, a sweep
    /// whose guard would queue is skipped and answers `None`; otherwise the
    /// answer is whether the capture ran, which unless `capture_wait` skips
    /// a busy guard of its own ([`super::busy_ticks`]).
    fn sweep_idle_within(
        state: &Arc<AppMutex>,
        quiet_threshold: Duration,
        wait: bool,
        capture_wait: bool,
    ) -> Option<bool> {
        let (demoted, routers) = {
            let mut app = tick_lock(state, "agent.idle_monitor.sweep", wait)?;
            // A router process that died mid-decision told nobody, and its
            // capture would otherwise read as being routed forever.
            let demoted = app.mark_idle_tasks(quiet_threshold);
            let routers = app.reap_finished_router_sessions();
            for owner in &demoted {
                app.publish_owner_snapshot_projection(owner);
            }
            if !routers.is_empty() {
                app.publish_snapshot_projection();
            }
            (demoted, routers)
        };
        for task_id in demoted {
            eprintln!("idle monitor: {task_id} went idle without a done report");
        }
        for capture_id in routers {
            eprintln!("idle monitor: the router on {capture_id} stopped");
        }
        #[cfg(test)]
        AFTER_IDLE_SWEEP.with(|hook| {
            if let Some(hook) = hook.borrow().as_ref() {
                hook();
            }
        });
        // Asked with the lock RELEASED: a terminal answers this off its
        // harness's transcript tree, which is a filesystem read. A busy
        // device skips it; the next tick asks again.
        Some(capture_conversation_names_within(state, capture_wait))
    }
}

#[cfg(test)]
thread_local! {
    /// Runs on the sweeping thread between the idle sweep's guard and the
    /// name capture's.
    static AFTER_IDLE_SWEEP: std::cell::RefCell<Option<Box<dyn Fn()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Live reads sample the latest completed resize.
pub(in crate::app) fn shell_tab_rows(tabs: &[ShellTabFact], scope: &TerminalScope) -> Vec<Value> {
    let sized = tabs
        .iter()
        .filter(|tab| tab_matches_scope(tab, scope))
        .filter_map(|tab| Some((tab, tab.screen.as_ref()?.size())));
    render_shell_tab_rows(sized)
}

/// A candidate owns one observation of membership and dimensions for all
/// its aliases. Drop the screen handles before passing work to assembly.
pub(in crate::app) fn capture_shell_tab_rows(
    tabs: Vec<ShellTabFact>,
) -> impl Fn(&TerminalScope) -> Vec<Value> + Send + 'static {
    let sized = tabs
        .into_iter()
        .filter_map(|mut tab| {
            let size = tab.screen.take()?.size();
            Some((tab, size))
        })
        .collect::<Vec<_>>();
    move |scope| {
        render_shell_tab_rows(
            sized
                .iter()
                .filter(|(tab, _)| tab_matches_scope(tab, scope))
                .map(|(tab, size)| (tab, *size)),
        )
    }
}

fn tab_matches_scope(tab: &ShellTabFact, scope: &TerminalScope) -> bool {
    tab.key.root == scope.root && scope.accepts(tab.project_source.as_ref())
}

fn render_shell_tab_rows<'a>(
    tabs: impl Iterator<Item = (&'a ShellTabFact, (u16, u16))>,
) -> Vec<Value> {
    #[cfg(test)]
    crate::app::snapshot_projection::work_counts::install::charge("terminal rows");
    let mut terminals: Vec<(u64, Value)> = tabs
        .map(|(tab, (cols, rows))| {
            (
                term_id_suffix(&tab.key.tab_id),
                json!({
                    "term_id": tab.tab_id,
                    "kind": SHELL_TAB_KIND,
                    "cols": cols,
                    "rows": rows,
                    "created_at": tab.created_at,
                }),
            )
        })
        .collect();
    terminals.sort_by_key(|(suffix, _)| *suffix);
    terminals.into_iter().map(|(_, entry)| entry).collect()
}

#[test]
fn captured_shell_tab_rows_keep_dimensions_and_scope_across_a_resize() {
    let source = |id: &str| {
        crate::changes::ProjectSourceScope::new("project".into(), id.into(), "/root".into())
    };
    let tab = |id: &str, project_source| ShellTabFact {
        key: TabKey {
            root: "/root".into(),
            tab_id: id.into(),
        },
        tab_id: id.into(),
        created_at: "now".into(),
        project_source,
        screen: Some(crate::screen::ScreenHandle::new(id, 80, 24)),
    };
    let tabs = vec![
        tab("term-10", None),
        tab("term-2", Some(source("a"))),
        tab("term-1", Some(source("b"))),
    ];
    let scope = TerminalScope {
        root: "/root".into(),
        source: Some(source("a")),
    };
    let before = shell_tab_rows(&tabs, &scope);
    assert_eq!(before.len(), 2);
    assert_eq!(before[0]["term_id"], "term-2");
    assert_eq!(before[1]["term_id"], "term-10");
    let render = capture_shell_tab_rows(tabs.clone());
    let (sender, _pushes, _key) = SessionSender::observable("resizing");
    tabs[1]
        .screen
        .as_ref()
        .unwrap()
        .attach(&sender, Some((110, 40)));
    assert_eq!(shell_tab_rows(&tabs, &scope)[0]["cols"], 110);
    assert_eq!(render(&scope), before);
}

#[cfg(test)]
mod greeting_tests {
    use super::*;
    use crate::execution::session::{
        ClientSessions, DeliveryError, EncodedEvent, EventSink, Opening, ReplySink, RequestContext,
        StreamClass, VerifiedCaller,
    };
    use crate::execution::{ExecutionService, Invocation};

    struct Reply;
    impl ReplySink for Reply {
        fn try_send(&self, _event: EncodedEvent) -> Result<(), DeliveryError> {
            Ok(())
        }
    }
    impl EventSink for Reply {
        fn try_send(&self, _event: EncodedEvent) -> Result<(), DeliveryError> {
            Ok(())
        }
    }

    struct Capture(tokio::sync::mpsc::UnboundedSender<EncodedEvent>);
    impl ReplySink for Capture {
        fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
            self.0.send(event).map_err(|_| DeliveryError::Closed)
        }
    }

    fn producer_state(root: &std::path::Path) -> Arc<crate::app::AppMutex> {
        AppState::new_unrooted(root, "main", true, "unused.sock")
            .with_update_service(Arc::new(crate::update::UpdateService::disabled(
                "0.2.0".into(),
                "test".into(),
            )))
            .shared()
    }

    fn producer_tasks(
        app: &AppState,
        session_id: &str,
        scope: (u64, Option<u64>),
    ) -> [tokio::task::AbortHandle; 3] {
        let pushes = &app.session_pushes;
        let subscriptions = [&pushes.update, &pushes.models, &pushes.harnesses];
        std::array::from_fn(|index| {
            let subscriptions = subscriptions[index].lock().unwrap();
            assert_eq!(subscriptions.len(), 1);
            let (context, task) = subscriptions.get(session_id).unwrap();
            assert_eq!(context.read_scope(), scope);
            assert!(context.events_are_live());
            assert!(!task.is_finished());
            task.abort_handle()
        })
    }

    async fn shared_hello(
        service: &ExecutionService,
        request: RequestContext,
        mut output: tokio::sync::mpsc::UnboundedReceiver<EncodedEvent>,
    ) -> Value {
        let mut call = tokio::time::timeout(
            Duration::from_secs(5),
            service.submit(
                request,
                Invocation::decode("session.hello", &json!({})).unwrap(),
            ),
        )
        .await
        .expect("hello admission must settle")
        .unwrap();
        tokio::time::timeout(Duration::from_secs(5), call.reply())
            .await
            .expect("hello execution must settle")
            .unwrap();
        let event = output.recv().await.unwrap();
        assert!(event.is_live());
        event.payload().clone()
    }

    async fn retired(tasks: &[tokio::task::AbortHandle]) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while tasks.iter().any(|task| !task.is_finished()) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("replaced producer tasks must finish after cancellation");
    }

    #[tokio::test]
    async fn execution_greeting_before_application_binding_registers_no_producers() {
        let temp = tempfile::tempdir().unwrap();
        let state = producer_state(temp.path());
        let service = ExecutionService::new(AppState::handler(state.clone()));
        let session = service
            .sessions()
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        for _ in 0..2 {
            let greeting = service.greeting(&session).unwrap();
            assert_eq!(greeting["bridge_epoch"], crate::bridge_epoch::current());
            assert_eq!(greeting["api_version"], API_VERSION);
            let app = state.lock().unwrap();
            assert!(app.session_pushes.update.lock().unwrap().is_empty());
            assert!(app.session_pushes.models.lock().unwrap().is_empty());
            assert!(app.session_pushes.harnesses.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn application_hello_upserts_and_ignores_retired_binding_requests_and_cleanup() {
        let temp = tempfile::tempdir().unwrap();
        let state = producer_state(temp.path());
        let handler = AppState::handler(state.clone());
        let service = ExecutionService::new(handler.clone());
        let sessions = service.sessions();
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let old = sessions
            .bind_events(&session, StreamClass::Application, Arc::new(Reply))
            .unwrap();
        let (sink, output) = tokio::sync::mpsc::unbounded_channel();
        let request = sessions
            .request(&session, Arc::new(Capture(sink)), Some(&old))
            .unwrap();
        assert_eq!(shared_hello(&service, request, output).await["ok"], true);
        let first = producer_tasks(
            &state.lock().unwrap(),
            session.id(),
            old.events().read_scope(),
        );

        let (sink, output) = tokio::sync::mpsc::unbounded_channel();
        let request = sessions
            .request(&session, Arc::new(Capture(sink)), Some(&old))
            .unwrap();
        assert_eq!(shared_hello(&service, request, output).await["ok"], true);
        retired(&first).await;
        let repeated = producer_tasks(
            &state.lock().unwrap(),
            session.id(),
            old.events().read_scope(),
        );

        let (sink, delayed_output) = tokio::sync::mpsc::unbounded_channel();
        let delayed = sessions
            .request(&session, Arc::new(Capture(sink)), Some(&old))
            .unwrap();
        let successor = sessions
            .replace_events(
                &session,
                StreamClass::Application,
                Some(&old),
                Arc::new(Reply),
            )
            .unwrap();
        let (sink, output) = tokio::sync::mpsc::unbounded_channel();
        let request = sessions
            .request(&session, Arc::new(Capture(sink)), Some(&successor))
            .unwrap();
        assert_eq!(shared_hello(&service, request, output).await["ok"], true);
        retired(&repeated).await;
        let current = producer_tasks(
            &state.lock().unwrap(),
            session.id(),
            successor.events().read_scope(),
        );

        let _stale_reply = shared_hello(&service, delayed, delayed_output).await;
        old.close();
        handler.cleanup_outputs();
        let retained = producer_tasks(
            &state.lock().unwrap(),
            session.id(),
            successor.events().read_scope(),
        );
        assert!(current.iter().all(|task| !task.is_finished()));
        assert!(retained.iter().all(|task| !task.is_finished()));
        assert!(successor.is_live());

        successor.close();
        handler.cleanup_outputs();
        retired(&retained).await;
        let app = state.lock().unwrap();
        assert!(app.session_pushes.update.lock().unwrap().is_empty());
        assert!(app.session_pushes.models.lock().unwrap().is_empty());
        assert!(app.session_pushes.harnesses.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn greeting_without_events_registers_no_producers() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(temp.path(), "main", true, "unused.sock").shared();
        let sessions = ClientSessions::new(crate::bridge_epoch::current());
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let request = sessions.request(&session, Arc::new(Reply), None).unwrap();
        let sender = SessionSender::from_request(&request);
        assert!(!sender.has_events());
        let timer = crate::timing::FrameClock::new().frame("session.hello");
        session_hello(&state, &sender, &json!({}), &timer).unwrap();
        let app = state.lock().unwrap();
        assert!(app.session_pushes.update.lock().unwrap().is_empty());
        assert!(app.session_pushes.models.lock().unwrap().is_empty());
        assert!(app.session_pushes.harnesses.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn greeting_with_events_registers_application_producers() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(temp.path(), "main", true, "unused.sock").shared();
        let sender = SessionSender::legacy(
            "events-client",
            crate::execution::session::Opening::new(),
            Arc::new(|_| true),
        );
        assert!(sender.has_events());
        let timer = crate::timing::FrameClock::new().frame("session.hello");
        session_hello(&state, &sender, &json!({}), &timer).unwrap();
        let app = state.lock().unwrap();
        assert!(app
            .session_pushes
            .models
            .lock()
            .unwrap()
            .contains_key(sender.session_id()));
        assert!(app
            .session_pushes
            .harnesses
            .lock()
            .unwrap()
            .contains_key(sender.session_id()));
        app.session_pushes.unsubscribe(sender.session_id());
    }

    #[tokio::test]
    async fn replacement_producer_cleanup_preserves_successor_binding() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(temp.path(), "main", true, "unused.sock").shared();
        let opening = Opening::new();
        let old_live = Arc::new(AtomicBool::new(true));
        let check = old_live.clone();
        let old = SessionSender::legacy("replaced-client", opening.clone(), Arc::new(|_| true))
            .bound(
                1,
                Arc::new(move || check.load(Ordering::Acquire)),
                Arc::new(Mutex::new(())),
            );
        let new = SessionSender::legacy("replaced-client", opening, Arc::new(|_| true)).bound(
            2,
            Arc::new(|| true),
            Arc::new(Mutex::new(())),
        );
        let timer = crate::timing::FrameClock::new().frame("session.hello");
        session_hello(&state, &old, &json!({}), &timer).unwrap();
        let old_task = state
            .lock()
            .unwrap()
            .session_pushes
            .models
            .lock()
            .unwrap()
            .get(old.session_id())
            .unwrap()
            .1
            .abort_handle();
        old_live.store(false, Ordering::Release);
        session_hello(&state, &new, &json!({}), &timer).unwrap();
        let new_task = state
            .lock()
            .unwrap()
            .session_pushes
            .models
            .lock()
            .unwrap()
            .get(new.session_id())
            .unwrap()
            .1
            .abort_handle();
        let removed = state.lock().unwrap().prune_output_resources();
        assert!(removed.is_empty());
        tokio::task::yield_now().await;
        assert!(
            old_task.is_finished(),
            "replacement retires the old producer"
        );
        assert!(
            !new_task.is_finished(),
            "old cleanup cannot abort its successor"
        );
        let app = state.lock().unwrap();
        assert_eq!(
            app.session_pushes
                .models
                .lock()
                .unwrap()
                .get(new.session_id())
                .unwrap()
                .0
                .read_scope(),
            new.read_scope()
        );
        app.session_pushes.unsubscribe(new.session_id());
    }

    #[test]
    fn authoritative_greeting_matches_legacy_hello_without_a_sink() {
        let temp = tempfile::tempdir().unwrap();
        let app = AppState::new_unrooted(temp.path(), "main", true, "unused.sock");
        let sender = SessionSender::detached("greeting-client");
        let expected = app.session_greeting(sender.bridge_epoch());
        let state = app.shared();
        let timer = crate::timing::FrameClock::new().frame("session.hello");
        let actual = session_hello(&state, &sender, &json!({}), &timer).unwrap();
        assert_eq!(actual, expected);
        assert_eq!(expected["bridge_epoch"], sender.bridge_epoch());
        assert_eq!(
            expected["ack_confirm_methods"],
            json!(crate::api::writes::ACK_CONFIRM_METHODS)
        );
    }
}

#[cfg(test)]
mod idle_monitor_tests {
    use super::*;

    /// A tick that would queue behind a device writer is skipped instead;
    /// the next tick demotes what this one did not.
    #[test]
    fn idle_sweep_returns_while_a_device_writer_waits() {
        let home = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(home.path(), "main", true, "unused").shared();
        let sweeping = Arc::clone(&state);
        crate::app::scopes::legacy_waiter::with_device_waiter_behind_narrow(&state, move || {
            AppState::sweep_idle(&sweeping, Duration::from_secs(600));
        });
    }

    #[test]
    fn idle_monitor_logs_its_appstate_hold() {
        let home = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(home.path(), "main", true, "unused").shared();
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            AppState::sweep_idle(&state, Duration::from_secs(600));
        });
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("app_lock_hold=agent.idle_monitor.sweep/250.0 cpu_ms="));
        assert!(lines[1].starts_with("app_lock_hold=agent.self_report.capture/250.0 cpu_ms="));
    }

    /// A narrow hold with a whole-device writer queued behind it, so a guard
    /// asked for now would queue. The hold ends on `release`, or after a
    /// second so a capture that waits is granted.
    struct Contention {
        release: std::sync::mpsc::Sender<()>,
        holder: std::thread::JoinHandle<()>,
        waiter: std::thread::JoinHandle<()>,
    }

    impl Contention {
        fn start(state: &Arc<AppMutex>) -> Self {
            use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
            let (held_tx, held) = std::sync::mpsc::channel();
            let (release, released) = std::sync::mpsc::channel::<()>();
            let holding = Arc::clone(state);
            let holder = std::thread::spawn(move || {
                let hold = ScopeSet::builder()
                    .exclusive(
                        &OwnerChain::project("idle-monitor-hold"),
                        ScopeLevel::Project,
                    )
                    .build();
                let reservation = holding
                    .scopes()
                    .try_reserve("idle-monitor.hold", hold)
                    .expect("the narrow hold is free");
                held_tx.send(()).unwrap();
                let _ = released.recv_timeout(Duration::from_secs(1));
                drop(reservation);
            });
            held.recv().unwrap();
            let waiting = Arc::clone(state);
            let waiter = std::thread::spawn(move || {
                drop(waiting.lock().unwrap_or_else(|error| error.into_inner()));
            });
            state.scopes().wait_for_queue_len(1);
            Self {
                release,
                holder,
                waiter,
            }
        }

        fn end(self) {
            let _ = self.release.send(());
            self.holder.join().unwrap();
            self.waiter.join().unwrap();
        }
    }

    /// The name capture keeps its own run of skips: while the sweep's guard
    /// is granted every tick and the capture's keeps coming back busy, the
    /// capture waits on the tick after its fifth skip.
    #[test]
    fn name_capture_waits_after_its_own_skip_limit_while_the_sweep_runs() {
        use crate::app::runtime::busy_ticks::SKIP_LIMIT;
        let home = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(home.path(), "main", true, "unused").shared();
        let contentions = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let contending = Arc::clone(&state);
        let started = std::rc::Rc::clone(&contentions);
        AFTER_IDLE_SWEEP.with(|hook| {
            hook.replace(Some(Box::new(move || {
                started.borrow_mut().push(Contention::start(&contending));
            })));
        });
        let (mut sweep_skips, mut capture_skips) = (BusySkips::default(), BusySkips::default());
        let mut swept = Vec::new();
        let mut captured = Vec::new();
        for _ in 0..=SKIP_LIMIT + 1 {
            let lines = crate::timing::capture_raw_holds_for_test(|| {
                AppState::idle_monitor_tick(
                    &state,
                    Duration::from_secs(600),
                    &mut sweep_skips,
                    &mut capture_skips,
                );
            });
            for contention in contentions.borrow_mut().drain(..) {
                contention.end();
            }
            let held = |callsite: &str| {
                lines
                    .iter()
                    .any(|line| line.starts_with(&format!("app_lock_hold={callsite}/")))
            };
            swept.push(held("agent.idle_monitor.sweep"));
            captured.push(held("agent.self_report.capture"));
        }
        AFTER_IDLE_SWEEP.with(|hook| hook.replace(None));
        assert!(swept.iter().all(|ran| *ran), "every sweep ran: {swept:?}");
        let mut expected = vec![false; SKIP_LIMIT as usize];
        expected.extend([true, false]);
        assert_eq!(
            captured, expected,
            "the capture waits on the tick after its fifth skip"
        );
    }
}
