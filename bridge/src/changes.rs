//! Push invalidation: the bridge telling every connected browser that
//! something changed, instead of waiting to be polled.
//!
//! A session subscribes (`changes.subscribe`) to the entities and kinds it is
//! showing, and hears `changes` frames for exactly those: one item per entity
//! that moved, carrying the body of what moved (its row, its conversation
//! since the last frame, its git shapes, the files that changed), so a client
//! paints from the push rather than refetching after it. A session that
//! subscribes to nothing hears nothing.
//!
//! **Terminal output is not a change.** It has its own push path
//! (`term.output` / `term.reset`), and routing a byte storm through here would
//! turn a repainting TUI into an invalidation storm.
//!
//! # The two halves, and why they are separate
//!
//! Noting a change happens deep inside mutations that run holding the app
//! mutex. Sending one encrypts a frame per subscription. So a note only
//! inserts into a subscription's pending map behind a leaf mutex — no I/O, no
//! encryption, nothing that can block on anything but itself — and
//! [`ChangeBus::flush`], driven by a task that holds no app lock, does the
//! sending.
//!
//! That split is also the coalescer. A flush collapses everything noted since
//! the last one into ONE item per entity, and the driver
//! ([`ChangeBus::spawn_flusher`]) flushes at most once per
//! [`ChangeBus::window`]: the first change on an idle bus goes out at once,
//! and a burst behind it costs one frame per window rather than one per
//! mutation.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{json, Map, Value};
use tokio::time::Instant;

use crate::carrier::SessionSender;

/// How long changes collapse together before the next flush. Short enough that
/// a browser reacts as if it were watching, long enough that a mutation storm
/// (a stage sweep, an agent writing a file a second) costs a handful of frames.
pub const DEFAULT_COALESCE_WINDOW: Duration = Duration::from_millis(250);

/// How long one entity's worktree item waits before it may be repeated.
///
/// The bus's window collapses a burst of notes into one item; this bounds how
/// often the SAME entity's `git` and `files` items go out at all, for the
/// origin that fires on every file an agent writes. A browser repaints a git
/// surface off it, and a second is as often as a human reads one: the floor
/// under a realtime subscription's worktree items (wire spec, step 1.3).
pub const ENTITY_SETTLE_WINDOW: Duration = Duration::from_secs(1);

/// The most keys one un-flushed window holds before it gives up on precision.
///
/// Applies to each subscription's pending map. Past the cap the whole batch
/// collapses to a bare board item, which already tells a client to refetch
/// everything.
const PENDING_KEY_CAP: usize = 512;

/// How many entities one subscription remembers conversation cursors for.
///
/// The same ceiling [`PENDING_KEY_CAP`] puts on the entities one flush can
/// name, so the table can never outgrow what a flush could fill it with.
/// Past it the coldest entity is dropped, which costs that conversation one
/// tip-only item and the `thread.page` a client answers that with.
const THREAD_CURSOR_ENTITIES: usize = PENDING_KEY_CAP;

/// The most paths one `files` item names before it stops naming them. Past
/// this the item is `truncated`, which means "refetch the tree", not "these
/// paths".
pub const FILES_PER_FLUSH: usize = 200;

/// The most working-tree diff one `git` item carries.
///
/// A quarter of a megabyte is a large review diff and a small cache write.
/// Past it the item says how big the diff is and carries none of it, and the
/// client reads it when a reviewer opens the changes.
pub const WORKING_TREE_DIFF_MAX_BYTES: usize = 262_144;

/// The most unpublished commits one `git` item names.
///
/// A checkout with no publication base — a repository with no remote, or one
/// whose history is unrelated to its push target — has its WHOLE history
/// standing above that base, so the list is capped at what a client keeps
/// (`UNPUSHED_COMMITS_MAX` in the SPA, the commits whose patches it syncs).
/// Newest first, so the cap drops the oldest. A reviewer wanting further
/// back pages `git.log`.
pub const UNPUSHED_COMMITS_MAX: usize = 20;

/// The most conversation items one `thread` item carries.
///
/// A push is a cache write, and past a hundred rows the write is bigger than
/// the read that would replace it: the tip alone goes out, and the client
/// pages forward from the sequence it holds. An agent that says a hundred
/// things between two flushes is a harness in a storm, not a conversation.
pub const THREAD_PUSH_MAX_ITEMS: usize = 100;
/// The same, for the task ids one `tasks` item names. Past it the item is
/// `truncated`, which means "refetch the list", not "these tasks".
pub const TASKS_PER_FLUSH: usize = 200;

/// The clamp on a `{"batch_ms": N}` mode, as the greeting advertises it.
pub const MIN_BATCH_MS: u64 = 1_000;
/// The upper end of that clamp: ten minutes.
pub const MAX_BATCH_MS: u64 = 600_000;

/// The entity id the feed itself takes in a `changes` frame's items. Not an
/// entity: the board's own row, carrying [`ChangeBus::board_revision`].
pub const BOARD_ITEM_ID: &str = "board";

/// Keep periodic observation available after a board or workspace snapshot read.
const BOARD_READ_GRACE: Duration = Duration::from_secs(30);

/// The event type a subscription's frames carry.
pub const CHANGES_EVENT: &str = "changes";

/// The change events a browser session can be told about, announced in the
/// `session.hello` greeting after capability filtering so a client knows what
/// it may hear. `changes` is what a subscription delivers.
pub const ANNOUNCED_EVENTS: [&str; 15] = [
    CHANGES_EVENT,
    "bridge.restarting",
    "writes.confirmed",
    "writes.progress",
    "bridge.update_status",
    MODELS_CHANGED_EVENT,
    SPACE_CHANGED_EVENT,
    ICONS_CHANGED_EVENT,
    "rtc.diagnostics",
    HARNESSES_CHANGED_EVENT,
    COMPACTION_CHANGED_EVENT,
    SECRETS_CHANGED_EVENT,
    WEBHOOKS_CHANGED_EVENT,
    LIBRARY_CHANGED_EVENT,
    ALERTS_CHANGED_EVENT,
];

/// Feature events and their subscription kinds share the capability gate.
/// Known internal kinds remain available for explicit subscriptions and tests.
pub(crate) fn event_is_advertised(name: &str, capabilities: &[&str]) -> bool {
    let required = match name {
        SPACE_CHANGED_EVENT => crate::api::v1::spaces::CAPABILITY,
        ICONS_CHANGED_EVENT => crate::api::v1::icons::CAPABILITY,
        SECRETS_CHANGED_EVENT => "secrets.metadataEvents",
        "comment_reads" => "tasks.commentReads",
        WEBHOOKS_CHANGED_EVENT => crate::api::v1::webhooks::WEBHOOKS_CAPABILITY,
        ALERTS_CHANGED_EVENT => crate::api::v1::alerts::ALERTS_CAPABILITY,
        _ => return true,
    };
    capabilities.contains(&required)
}

/// A CLI on this machine changed what it runs, so `models.list` would answer
/// differently now (#203). Carries nothing else: the catalog is asked again.
pub const MODELS_CHANGED_EVENT: &str = "models.changed";

/// The whole of a [`MODELS_CHANGED_EVENT`] push.
pub fn models_changed_payload() -> serde_json::Value {
    serde_json::json!({ "type": MODELS_CHANGED_EVENT })
}

/// The harness inventory moved to `revision` (#434): installed, version or
/// sign-in facts, so `harnesses.list` would answer differently now. A
/// device-level invalidation carrying nothing but the revision to fence by.
pub const HARNESSES_CHANGED_EVENT: &str = "harnesses.changed";

/// The whole of a [`HARNESSES_CHANGED_EVENT`] push.
pub fn harnesses_changed_payload(revision: u64) -> serde_json::Value {
    serde_json::json!({ "type": HARNESSES_CHANGED_EVENT, "revision": revision })
}

/// Invalidate scoped policy and affected held agent observations.
pub const COMPACTION_CHANGED_EVENT: &str = "compaction.changed";

pub fn compaction_changed_payload(scope: &str, owner_id: Option<&str>) -> Value {
    json!({"type": COMPACTION_CHANGED_EVENT, "scope": scope, "owner_id": owner_id})
}

/// Device-wide invalidation. Clients refresh icon.list without any owner activity.
pub const ICONS_CHANGED_EVENT: &str = "icons.changed";

pub const SPACE_CHANGED_EVENT: &str = "project.space_changed";
pub const SECRETS_CHANGED_EVENT: &str = "secrets.changed";

/// This device's webhook registry moved (#1519): which project's hooks, at
/// what registry revision. Carries no hook contents; a client re-reads.
pub const WEBHOOKS_CHANGED_EVENT: &str = "webhooks.changed";

/// A project's pages or assets moved to `revision` (#410). No project means
/// this session missed some: every library it holds may be behind.
pub const LIBRARY_CHANGED_EVENT: &str = "project.library_changed";

/// The whole of a [`LIBRARY_CHANGED_EVENT`] push.
pub fn library_changed_payload(change: &crate::project_library::LibraryChange) -> Value {
    json!({
        "type": LIBRARY_CHANGED_EVENT,
        "project_id": change.project_id,
        "revision": change.revision,
    })
}

/// Alerts in one project were raised, moved, changed hands or ended (#423).
/// Carries them in full: [`crate::api::v1::alerts::AlertsChanged`].
pub const ALERTS_CHANGED_EVENT: &str = "alerts.changed";

mod secrets;
pub(crate) use secrets::{SecretPublication, SecretPublicationSource};

// ------------------------------------------------------------ the wire ---

/// What moved about an entity, at the grain a subscription filters on.
///
/// Declaration order is the wire order of a `kinds` list, and `Ord` is what
/// makes [`KindSet`] deterministic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Lifecycle, agent liveness, attention — what a row shows.
    State,
    /// Conversation items.
    Thread,
    /// Status, index, HEAD, refs.
    Git,
    /// Working-tree paths.
    Files,
    /// Confined path invalidations, without a root listing (wire 3.35).
    #[serde(rename = "files.hints")]
    FilesHints,
    /// The tabs open in a checkout — the human's shells, coming and going.
    Terminals,
    /// One project's task tracker: a create, an update, a comment, a move
    /// (spec: Tasks → Push).
    ///
    /// Both task kinds use the project as their entity.
    Tasks,
    /// Cache patches for comments, independent of task invalidations.
    #[serde(rename = "comment_reads")]
    CommentReads,
    #[serde(rename = "compaction.changed")]
    CompactionChanged,
    #[serde(rename = "secrets.changed")]
    SecretsChanged,
}

impl Kind {
    /// Every kind, in wire order.
    pub const ALL: [Kind; 10] = [
        Kind::State,
        Kind::Thread,
        Kind::Git,
        Kind::Files,
        Kind::FilesHints,
        Kind::Terminals,
        Kind::Tasks,
        Kind::CommentReads,
        Kind::CompactionChanged,
        Kind::SecretsChanged,
    ];

    /// How the wire spells it.
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::State => "state",
            Kind::Thread => "thread",
            Kind::Git => "git",
            Kind::Files => "files",
            Kind::FilesHints => "files.hints",
            Kind::Terminals => "terminals",
            Kind::Tasks => "tasks",
            Kind::CommentReads => "comment_reads",
            Kind::CompactionChanged => COMPACTION_CHANGED_EVENT,
            Kind::SecretsChanged => SECRETS_CHANGED_EVENT,
        }
    }

    /// Whether this kind comes from the worktree — the two the settle window
    /// paces, and the two that need a filesystem watcher.
    pub fn is_worktree(self) -> bool {
        matches!(self, Kind::Git | Kind::Files | Kind::FilesHints)
    }
}

/// The kinds one subscription asked for. A set, so a client that names `git`
/// twice asked for it once.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(transparent)]
pub struct KindSet(BTreeSet<Kind>);

impl KindSet {
    /// Every kind — what a focus-tier subscription asks for.
    pub fn all() -> KindSet {
        Kind::ALL.into_iter().collect()
    }

    pub fn contains(&self, kind: Kind) -> bool {
        self.0.contains(&kind)
    }

    pub fn insert(&mut self, kind: Kind) -> bool {
        self.0.insert(kind)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = Kind> + '_ {
        self.0.iter().copied()
    }

    /// Whether any of these come from the worktree — whether this
    /// subscription is a reason to watch a checkout.
    pub fn needs_worktree(&self) -> bool {
        self.iter().any(Kind::is_worktree)
    }
}

impl FromIterator<Kind> for KindSet {
    fn from_iter<I: IntoIterator<Item = Kind>>(kinds: I) -> KindSet {
        KindSet(kinds.into_iter().collect())
    }
}

/// What a subscription is about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    /// The feed itself: `state` only, carrying the board revision.
    Board,
    /// One task, run, or worktree.
    Entity(String),
    /// One environment, identified independently of its projects.
    Environment(String),
    /// Every entity the board currently lists, tracked as the board changes.
    All,
    /// One original project source, where the client opened it
    /// (`changes.projectSources`, #529).
    ProjectSource(ProjectSourceScope),
}

/// What every project source's entity id starts with: never an id the board
/// mints, so `all` can leave sources to the subscriptions that name them.
pub const PROJECT_SOURCE_ENTITY_PREFIX: &str = "project-source:";

/// The entity a project source's facts are noted and looked up under: one
/// per project, source and captured folder, so a source moved to another
/// folder is another entity and its old subscription hears nothing more.
pub fn project_source_entity_id(project_id: &str, source_id: &str, source_path: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::new()
        .chain_update(project_id)
        .chain_update([0])
        .chain_update(source_id)
        .chain_update([0])
        .chain_update(source_path)
        .finalize();
    let hex: String = digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("{PROJECT_SOURCE_ENTITY_PREFIX}{hex}")
}

/// Whether `entity_id` names a project source rather than a board entity.
pub fn is_project_source_entity(entity_id: &str) -> bool {
    entity_id.starts_with(PROJECT_SOURCE_ENTITY_PREFIX)
}

/// One original project source as a subscription names it, and as each of
/// its items carries it back under `project_source`: the project, the
/// source's registered id and the `path` its row carried when the client
/// opened it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ProjectSourceScope {
    pub project_id: String,
    pub source_id: String,
    pub source_path: String,
    #[serde(skip)]
    entity_id: String,
}

impl ProjectSourceScope {
    pub fn new(project_id: String, source_id: String, source_path: String) -> Self {
        let entity_id = project_source_entity_id(&project_id, &source_id, &source_path);
        Self {
            project_id,
            source_id,
            source_path,
            entity_id,
        }
    }

    pub fn entity_id(&self) -> &str {
        &self.entity_id
    }
}

/// `{"kind": "...", "id": "..."}` — the wire form of a [`Scope`]; a project
/// source names itself by its three fields instead of an `id`. A tagged enum
/// with a newtype variant is not something serde can derive, so the two
/// halves are written out.
#[derive(Debug, Default, Deserialize, Serialize)]
struct ScopeWire {
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_path: Option<String>,
}

impl ScopeWire {
    fn project_source<E: serde::de::Error>(self) -> Result<Scope, E> {
        let field = |value: Option<String>, name: &str| {
            value
                .filter(|value| !value.is_empty())
                .ok_or_else(|| E::custom(format!("missing required param: scope.{name}")))
        };
        Ok(Scope::ProjectSource(ProjectSourceScope::new(
            field(self.project_id, "project_id")?,
            field(self.source_id, "source_id")?,
            field(self.source_path, "source_path")?,
        )))
    }
}

impl Scope {
    /// Whether an item about `entity_id` belongs in this scope. `All` covers
    /// anything noted rather than consulting the board on the note path: a
    /// note takes a leaf lock and returns, and an entity nobody notes is not
    /// one the board is waiting on. The board list is read where it has to be
    /// exact — [`ChangeBus::covered_worktrees`].
    fn covers(&self, entity_id: &str) -> bool {
        match self {
            Scope::Board => entity_id == BOARD_ITEM_ID,
            Scope::Entity(id) | Scope::Environment(id) => id == entity_id,
            Scope::All => !is_project_source_entity(entity_id),
            Scope::ProjectSource(source) => source.entity_id == entity_id,
        }
    }

    /// The one entity whose worktree this scope watches, if it names one.
    fn watched_entity(&self) -> Option<&str> {
        match self {
            Scope::Entity(id) => Some(id),
            Scope::ProjectSource(source) => Some(source.entity_id()),
            Scope::Board | Scope::All | Scope::Environment(_) => None,
        }
    }
}

impl Serialize for Scope {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let wire = match self {
            Scope::Board => ScopeWire {
                kind: "board".into(),
                ..ScopeWire::default()
            },
            Scope::Entity(id) => ScopeWire {
                kind: "entity".into(),
                id: Some(id.clone()),
                ..ScopeWire::default()
            },
            Scope::Environment(id) => ScopeWire {
                kind: "environment".into(),
                id: Some(id.clone()),
                ..ScopeWire::default()
            },
            Scope::All => ScopeWire {
                kind: "all".into(),
                ..ScopeWire::default()
            },
            Scope::ProjectSource(source) => ScopeWire {
                kind: "project_source".into(),
                project_id: Some(source.project_id.clone()),
                source_id: Some(source.source_id.clone()),
                source_path: Some(source.source_path.clone()),
                ..ScopeWire::default()
            },
        };
        wire.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Scope {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Scope, D::Error> {
        let wire = ScopeWire::deserialize(deserializer)?;
        match (wire.kind.as_str(), &wire.id) {
            ("board", _) => Ok(Scope::Board),
            ("all", _) => Ok(Scope::All),
            ("entity", Some(id)) => Ok(Scope::Entity(id.clone())),
            ("environment", Some(id)) => Ok(Scope::Environment(id.clone())),
            ("entity" | "environment", None) => {
                Err(serde::de::Error::custom("missing required param: scope.id"))
            }
            ("project_source", _) => wire.project_source(),
            (other, _) => Err(serde::de::Error::custom(format!(
                "unknown scope kind {other:?} — board, entity, environment, all, or project_source"
            ))),
        }
    }
}

/// How often a subscription hears.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    /// Flushed on the bus's own window; the first change on an idle
    /// subscription goes at once.
    #[default]
    Realtime,
    /// A cooldown, not an interval clock: what moves is pushed at once, and
    /// that push holds the next one back for the interval. Anything noted
    /// inside the cooldown rides the push that ends it, so a subscription
    /// quiet for an hour hears the next change on the bus's own window
    /// rather than an interval later. Clamped to
    /// [`MIN_BATCH_MS`]..=[`MAX_BATCH_MS`].
    Batch(Duration),
    /// Kept, delivers nothing. Still accumulates, so the upsert that turns it
    /// back on has no gap in what it will report.
    Off,
}

/// `"realtime"` / `"off"` / `{"batch_ms": N}`.
#[derive(Debug, Deserialize, Serialize)]
#[serde(untagged)]
enum ModeWire {
    Named(String),
    Batch { batch_ms: u64 },
}

impl Serialize for Mode {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let wire = match self {
            Mode::Realtime => ModeWire::Named("realtime".into()),
            Mode::Off => ModeWire::Named("off".into()),
            Mode::Batch(every) => ModeWire::Batch {
                batch_ms: every.as_millis() as u64,
            },
        };
        wire.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Mode {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Mode, D::Error> {
        match ModeWire::deserialize(deserializer)? {
            ModeWire::Named(name) if name == "realtime" => Ok(Mode::Realtime),
            ModeWire::Named(name) if name == "off" => Ok(Mode::Off),
            ModeWire::Named(other) => Err(serde::de::Error::custom(format!(
                "unknown mode {other:?} — realtime, off, or {{\"batch_ms\": N}}"
            ))),
            // Clamped here rather than refused: a client asking for a faster
            // batch than the bridge serves gets the fastest it serves.
            ModeWire::Batch { batch_ms } => Ok(Mode::Batch(Duration::from_millis(
                batch_ms.clamp(MIN_BATCH_MS, MAX_BATCH_MS),
            ))),
        }
    }
}

/// Which flush a subscription rides in — the same type the dispatch queues are
/// keyed by, so a subscription's priority and the priority of the pulls a
/// client makes in response are one word. `Ord` is the flush order: foreground
/// never waits behind background.
pub use crate::timing::Priority;

/// Whether a subscription's worktree kinds come from a filesystem watcher or
/// from the TTL refresh.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WatchState {
    /// A watcher is on every worktree in scope.
    #[default]
    Live,
    /// At least one worktree could not get one; its `git`/`files` items come
    /// from the TTL refresh instead.
    Polled,
}

/// The kinds a `changes.subscribe` names, as the words it sent. The verb
/// reads them as words before it reads them as kinds, so its refusal can name
/// every one this bridge does not know rather than the first serde met.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(transparent)]
pub struct KindNames(Vec<String>);

impl KindNames {
    /// The kinds these name, or every name that is not one — in the order
    /// asked, each once.
    pub fn known(&self) -> Result<KindSet, Vec<String>> {
        let mut kinds = KindSet::default();
        let mut unknown: Vec<String> = Vec::new();
        for name in &self.0 {
            match Kind::ALL.into_iter().find(|kind| kind.as_str() == name) {
                Some(kind) => {
                    kinds.insert(kind);
                }
                None if !unknown.contains(name) => unknown.push(name.clone()),
                None => {}
            }
        }
        if unknown.is_empty() {
            Ok(kinds)
        } else {
            Err(unknown)
        }
    }
}

impl<'a> FromIterator<&'a str> for KindNames {
    fn from_iter<I: IntoIterator<Item = &'a str>>(names: I) -> KindNames {
        KindNames(names.into_iter().map(str::to_string).collect())
    }
}

/// One subscription, exactly as `changes.subscribe` states it. `K` is how its kinds are held: a [`KindSet`]
/// once read, [`KindNames`] while the verb is still reading them.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct SubscriptionSpec<K = KindSet> {
    #[serde(rename = "subscription_id")]
    pub id: String,
    pub scope: Scope,
    pub kinds: K,
    #[serde(default)]
    pub mode: Mode,
    #[serde(default)]
    pub priority: Priority,
}

// The SPA upserts this one id when the mounted conversation changes. A
// bounded event binding has one such slot in addition to its ordinary slots.
const MOUNTED_THREAD_SUBSCRIPTION: &str = "s-thread";

impl SubscriptionSpec<KindNames> {
    /// The same spec with its kinds read, or every name among them that is
    /// not a kind this bridge knows.
    pub fn known(self) -> Result<SubscriptionSpec, Vec<String>> {
        let kinds = self.kinds.known()?;
        Ok(SubscriptionSpec {
            id: self.id,
            scope: self.scope,
            kinds,
            mode: self.mode,
            priority: self.priority,
        })
    }
}

/// What [`ChangeBus::subscribe`] answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SubscribeOutcome {
    pub watch: WatchState,
}

// ------------------------------------------------------- injected reads ---

/// Which of the lists a client caches whole a board change moved.
///
/// A row moving moves neither: the row rides its own `state` item, and the
/// board item says only that the feed's revision advanced. A project added
/// or a workspace created moves one of them, and the board item then carries
/// that list in full — the same answer `project.list` and `workspace.list`
/// give, because a list small enough to re-send whole is not worth a delta.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BoardLists {
    pub projects: bool,
    pub environments: bool,
    pub workspaces: bool,
    /// The harnesses out of usage on this device (task #58).
    pub usage_limits: bool,
}

impl BoardLists {
    /// The project list moved: one was added, hidden, deleted, or renamed.
    pub const PROJECTS: BoardLists = BoardLists {
        projects: true,
        environments: true,
        workspaces: false,
        usage_limits: false,
    };
    /// Environment membership, settings or source observations moved.
    pub const ENVIRONMENTS: BoardLists = BoardLists {
        projects: false,
        environments: true,
        workspaces: false,
        usage_limits: false,
    };
    /// The workspace list and its projects' workspace counts moved.
    pub const WORKSPACES: BoardLists = BoardLists {
        projects: true,
        environments: false,
        workspaces: true,
        usage_limits: false,
    };
    /// A harness on this device ran out of usage, or a turn ran on one that
    /// had.
    pub const USAGE_LIMITS: BoardLists = BoardLists {
        projects: false,
        environments: false,
        workspaces: false,
        usage_limits: true,
    };

    pub fn is_empty(self) -> bool {
        !self.projects && !self.environments && !self.workspaces && !self.usage_limits
    }

    pub(crate) fn merge(&mut self, other: BoardLists) {
        self.projects |= other.projects;
        self.environments |= other.environments;
        self.workspaces |= other.workspaces;
        self.usage_limits |= other.usage_limits;
    }

    /// The wire keys this set names — what a board item may carry, and the
    /// filter a frame applies to a lookup answered for several frames at
    /// once.
    fn names(self) -> impl Iterator<Item = &'static str> {
        [
            ("projects", self.projects),
            ("environments", self.environments),
            ("workspaces", self.workspaces),
            ("usage_limits", self.usage_limits),
        ]
        .into_iter()
        .filter_map(|(name, wanted)| wanted.then_some(name))
    }
}

/// The board's current entity list, injected at construction so this module
/// never reaches into `AppState`. Only [`ChangeBus::covered_worktrees`] calls
/// it — the note path must stay a leaf-lock insert.
pub type BoardEntities = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

/// What one flush needs looked up for one entity.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FactsRequest {
    pub entity_id: String,
    /// `status_key` and `head`.
    pub git: bool,
    /// Each conversation's `last_sequence`.
    pub thread: bool,
    /// The row's lifecycle, agents and attention.
    pub state: bool,
    /// The checkout's open tabs.
    pub terminals: bool,
    /// The worktree's root listing.
    pub files: bool,
    /// Which whole lists the board item is to carry. Only ever set on a
    /// request for [`BOARD_ITEM_ID`].
    pub lists: BoardLists,
    /// The last sequence already sent for each agent, so a thread item
    /// carries what was said after it. An agent named here is one some
    /// subscription has heard about; one that is not gets its tip alone.
    pub thread_after: Vec<(String, u64)>,
}

/// One conversation's tail, as a `thread` item carries it: where the
/// conversation now stands, and what was said to get there.
///
/// `items` is empty and `since_sequence` null on the first flush a
/// subscription makes for an agent — the client's own sync has just read that
/// conversation — and again when a burst since the last flush is wider than
/// [`THREAD_PUSH_MAX_ITEMS`], which the client answers by paging forward from
/// the sequence it holds.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct ThreadTip {
    pub agent_id: String,
    /// Canonical conversation identity, which can differ from `agent_id`
    /// when an implementation agent continues a task agent's conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_generation_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice_revision: Option<u64>,
    pub last_sequence: u64,
    /// Nothing below this creation sequence exists in this thread generation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_start_sequence: Option<u64>,
    /// The inbox row this conversation belongs to, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_session: Option<crate::session_summary::SessionSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_session: Option<crate::session_summary::SessionSummary>,
    /// The conversation items after [`since_sequence`](Self::since_sequence),
    /// in the order they happened.
    #[serde(default)]
    pub items: Vec<Value>,
    /// The sequence `items` runs from, exclusive. `None` says the item
    /// carries no items to run from anything.
    #[serde(default)]
    pub since_sequence: Option<u64>,
}

/// What a flush learned about one entity, off the app lock.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EntityFacts {
    pub entity_id: String,
    pub status_key: Option<String>,
    pub head: Option<String>,
    pub threads: Vec<ThreadTip>,
    /// The row's own state, as the board reads it — the same lifecycle,
    /// agent count and attention its board row carries. `None` (an entity the
    /// board has no row for) leaves the item's `state` an empty object, which
    /// still says "this moved, refetch".
    pub state: Option<Value>,
    /// The checkout's tab list, as `term.list` reads it. `None` leaves the
    /// item's `terminals` an empty object, which says the same.
    pub terminals: Option<Value>,
    /// The whole `git.status` shape the key was taken from.
    pub status: Option<Value>,
    /// The latest commits, as `git.log` answers them.
    pub log: Option<Value>,
    /// What this checkout holds that its publication base does not, as a
    /// commit list and a `diff_key` — never a patch.
    pub unpushed: Option<Value>,
    /// The working tree's own diff, the body `run.diff` / `worktree.diff`
    /// answers with. `None` beside a [`diff_bytes`](Self::diff_bytes) is a
    /// diff past [`WORKING_TREE_DIFF_MAX_BYTES`] — too big to push.
    pub diff: Option<Value>,
    /// How big that diff's patch is. `None` when the diff could not be read
    /// at all, which leaves both fields off the item.
    pub diff_bytes: Option<u64>,
    /// The worktree's top level, as `fs.tree` lists it for `path: ""`.
    /// Deeper directories are re-listed by the client: the bridge cannot know
    /// which ones a reader has walked into.
    pub root_listing: Option<Value>,
    /// The entity stopped being one while its facts were read: a project
    /// source moved or removed in settings. Its item is dropped from the
    /// frame instead of going out under a folder the source no longer is.
    pub withdrawn: bool,
}

/// How a flush answers a batch of [`FactsRequest`]s. Runs on the flusher's
/// own `spawn_blocking`: a status walk per moved worktree and a short app-lock
/// lookup for the thread tails, never on the flusher's async worker and never
/// under a lock this module holds.
pub type FactsSource = Arc<dyn Fn(&[FactsRequest]) -> Vec<EntityFacts> + Send + Sync>;

// ------------------------------------------------------- subscriptions ---

/// The names one kind carries on an item — a `files` item's paths, an
/// `tasks` item's task ids — with the cap that turns naming them into
/// "refetch".
///
/// One type for both, because they are one idea: a bounded list of what moved,
/// which past its cap stops being a list and becomes a flag.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct NameSet {
    names: BTreeSet<String>,
    truncated: bool,
}

impl NameSet {
    fn add(&mut self, names: &[String], cap: usize) {
        for name in names {
            if self.names.len() >= cap && !self.names.contains(name) {
                self.truncated = true;
                break;
            }
            self.names.insert(name.clone());
        }
    }
}

/// One entity's un-flushed item, for one subscription.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct PendingItem {
    // The overflow fallback is a resynchronization obligation, not a requested kind.
    overflow_resync: bool,
    compaction: Vec<Value>,
    secrets: secrets::SecretHints,
    kinds: KindSet,
    files: NameSet,
    tasks: NameSet,
    comment_reads: Vec<Value>,
}

impl PendingItem {
    /// A device invalidation subsumes every scoped invalidation. Keep the
    /// union when old taken work is requeued beside newer pending edits.
    fn merge_compaction(&mut self, payloads: &[Value], collapsed: bool) {
        let device = compaction_changed_payload("device", None);
        if collapsed
            || self
                .compaction
                .iter()
                .chain(payloads)
                .any(|value| *value == device)
        {
            self.compaction = vec![device];
            return;
        }
        for payload in payloads {
            if !self.compaction.contains(payload) {
                self.compaction.push(payload.clone());
            }
            if self.compaction.len() > PENDING_KEY_CAP {
                self.compaction = vec![device];
                return;
            }
        }
    }

    // Bound pending receipts even on an off/cooling subscription. An
    // overflow uses the existing task invalidation recovery path.
    fn add_reads(&mut self, batches: &[Value], tasks: bool) {
        if self.tasks.truncated || batches.is_empty() {
            return;
        }
        let count = self
            .comment_reads
            .iter()
            .chain(batches)
            .filter_map(|batch| batch["comment_ids"].as_array())
            .map(Vec::len)
            .sum::<usize>();
        if count > 1024 {
            self.comment_reads.clear();
            if tasks {
                self.kinds.insert(Kind::Tasks);
                self.tasks.truncated = true;
            }
        } else {
            self.comment_reads.extend_from_slice(batches);
        }
    }

    fn is_empty(&self) -> bool {
        self.kinds.is_empty()
    }

    /// Split into (what the settle window holds back, what may go now): the
    /// worktree kinds wait, `state`, `thread` and `tasks` never do.
    fn split_worktree(self) -> (PendingItem, PendingItem) {
        let mut held = PendingItem {
            files: self.files,
            ..PendingItem::default()
        };
        let mut due = PendingItem {
            overflow_resync: self.overflow_resync,
            compaction: self.compaction,
            secrets: self.secrets,
            tasks: self.tasks,
            comment_reads: self.comment_reads,
            ..PendingItem::default()
        };
        for kind in self.kinds.iter() {
            if kind.is_worktree() {
                held.kinds.insert(kind);
            } else {
                due.kinds.insert(kind);
            }
        }
        (held, due)
    }
}

/// What one subscription has already sent for one entity's conversations,
/// and when it last sent any of it — the order the table is evicted in when
/// it is full.
struct ThreadCursors {
    sent: Vec<(String, u64)>,
    at: Instant,
}

/// One live subscription: what it asked for, and what is waiting for it.
struct Subscription {
    spec: SubscriptionSpec,
    session: SessionSender,
    pending: BTreeMap<String, PendingItem>,
    application: Option<crate::application_events::rtc::Projection>,
    collapsed: bool,
    created: Instant,
    last_flush: Option<Instant>,
    /// When `pending` last went from empty to holding something — the
    /// leading edge of a batch window, and `None` while it holds nothing.
    /// A batch subscription that has been quiet longer than its interval is
    /// pushed from here, so the first change after the quiet costs the
    /// coalesce window rather than another whole interval.
    first_pending_at: Option<Instant>,
    /// When each entity's worktree kinds last went out on THIS subscription —
    /// the settle floor, pruned on every flush so it never grows with the
    /// entities a bridge has seen.
    emitted_at: HashMap<String, Instant>,
    /// What this subscription has sent of each entity's conversations, so
    /// its next thread item carries what was said after it. Per
    /// subscription, because two subscriptions over one conversation have
    /// heard different amounts of it; keyed by entity, so a flush reads the
    /// cursors of what moved and not of the whole device. An entity that
    /// leaves the board takes its cursors with it, and
    /// [`THREAD_CURSOR_ENTITIES`] caps the rest.
    emitted_tips: HashMap<String, ThreadCursors>,
    /// Which whole lists have moved since THIS subscription's last board
    /// item. Per subscription, because two subscriptions watch the board at
    /// two cadences: the one that flushes first must not swallow the news
    /// for the one still waiting out its batch. A subscription that is
    /// `off` holds its latch until it wakes.
    pending_lists: BoardLists,
    /// Which entities the board listed the last time this subscription was
    /// sent a board item — what the next one's `removed` is measured against.
    /// `None` until the first board item goes out: a subscription with no
    /// before has nothing to say about what left.
    covered_last: Option<BTreeSet<String>>,
    /// Bumped whenever the scope changes. A frame remembers the epoch it was
    /// taken in and is dropped at send time if the scope has moved since.
    scope_epoch: u64,
    /// Which subscription this is, unique for the life of the process. A
    /// client may unsubscribe an id and subscribe it again over another
    /// scope; the new one starts at epoch zero too, so the epoch alone would
    /// let a frame the old one took go out under the new one's id.
    instance: u64,
}

/// Where [`Subscription::instance`] is minted from.
static NEXT_SUBSCRIPTION_INSTANCE: AtomicU64 = AtomicU64::new(0);

impl Subscription {
    fn new(spec: SubscriptionSpec, session: SessionSender, now: Instant) -> Subscription {
        Subscription {
            spec,
            session,
            pending: BTreeMap::new(),
            application: None,
            collapsed: false,
            created: now,
            last_flush: None,
            first_pending_at: None,
            emitted_at: HashMap::new(),
            emitted_tips: HashMap::new(),
            pending_lists: BoardLists::default(),
            covered_last: None,
            scope_epoch: 0,
            instance: NEXT_SUBSCRIPTION_INSTANCE.fetch_add(1, Ordering::Relaxed),
        }
    }

    /// A subscription given a new scope forgets what it held for the old
    /// one: a source re-pointed at the folder its source moved to, or moved
    /// to `all`, must never send an old folder's item under its id. A frame
    /// already taken is fenced by `scope_epoch` instead.
    fn rescope(&mut self, scope: &Scope) {
        if *scope == self.spec.scope {
            return;
        }
        self.scope_epoch += 1;
        self.pending.retain(|id, item| {
            if id == SECRETS_CHANGED_EVENT {
                item.secrets.retain_scope(scope);
                return !item.secrets.is_empty();
            }
            id == BOARD_ITEM_ID || scope.covers(id)
        });
        if self.pending.is_empty() {
            self.first_pending_at = None;
        }
    }

    /// Revoking a device-event kind fences already taken frames as well as queued ones.
    fn rekind(&mut self, kinds: &KindSet) {
        if self.spec.kinds == *kinds {
            return;
        }
        self.scope_epoch += 1;
        self.pending.retain(|_, item| {
            item.kinds.0.retain(|kind| {
                kinds.contains(*kind) || (item.overflow_resync && *kind == Kind::State)
            });
            if !kinds.contains(Kind::CompactionChanged) {
                item.compaction.clear();
            }
            if !kinds.contains(Kind::CommentReads) {
                item.comment_reads.clear();
            }
            if !kinds.contains(Kind::SecretsChanged) {
                item.secrets = secrets::SecretHints::default();
            }
            !item.is_empty()
        });
        if self.pending.is_empty() {
            self.first_pending_at = None;
        }
    }

    /// Take back a frame fenced by a re-scope: what the new scope still
    /// covers is noted again, and the board lists it was to carry stay owed.
    fn requeue(&mut self, frame: &DueFrame, now: Instant) {
        self.pending_lists.merge(frame.lists);
        self.restore_departures(&frame.removed);
        let covered = frame
            .items
            .iter()
            .filter(|(id, _)| {
                *id == BOARD_ITEM_ID || *id == SECRETS_CHANGED_EVENT || self.spec.scope.covers(id)
            })
            .collect::<Vec<_>>();
        for (id, item) in covered {
            if item.overflow_resync {
                self.first_pending_at.get_or_insert(now);
                self.collapse();
                continue;
            }
            for kind in item
                .kinds
                .iter()
                .filter(|kind| {
                    !matches!(*kind, Kind::CompactionChanged | Kind::SecretsChanged)
                        && self.spec.kinds.contains(*kind)
                })
                .collect::<Vec<_>>()
            {
                let names = match kind {
                    Kind::Files | Kind::FilesHints => &item.files,
                    Kind::Tasks => &item.tasks,
                    _ => &NameSet::default(),
                };
                let names = names.names.iter().cloned().collect::<Vec<_>>();
                self.note(id, kind, &names, now);
            }
            if let Some(held) = self.pending.get_mut(id) {
                held.files.truncated |= item.files.truncated;
                held.tasks.truncated |= item.tasks.truncated;
                if held.kinds.contains(Kind::CommentReads) {
                    held.add_reads(&item.comment_reads, self.spec.kinds.contains(Kind::Tasks));
                }
            }
            if self.accepts_compaction() {
                self.note_compaction(&item.compaction, now);
            }
            self.requeue_secret_hints(&item.secrets, now);
        }
    }

    /// Taking a board frame advances `covered_last` before delivery. Put its
    /// unsent departures back so the next board frame still owes them. Compare
    /// against current membership on retry: an entity that returned must not
    /// be removed alongside its fresh upsert. Set union also makes repeated
    /// requeue of a frame's separate payloads idempotent.
    fn restore_departures(&mut self, removed: &[String]) {
        if self.spec.scope == Scope::All {
            if let Some(covered) = &mut self.covered_last {
                covered.extend(removed.iter().cloned());
            }
        }
    }

    fn accepts_compaction(&self) -> bool {
        self.spec.scope == Scope::All && self.spec.kinds.contains(Kind::CompactionChanged)
    }

    fn note_compaction(&mut self, payloads: &[Value], now: Instant) {
        if payloads.is_empty() {
            return;
        }
        self.note(COMPACTION_CHANGED_EVENT, Kind::CompactionChanged, &[], now);
        let item = self
            .pending
            .entry(COMPACTION_CHANGED_EVENT.into())
            .or_default();
        item.kinds.insert(Kind::CompactionChanged);
        item.merge_compaction(payloads, self.collapsed);
    }

    fn wants(&self, entity_id: &str, kind: Kind) -> bool {
        self.spec.scope.covers(entity_id) && self.spec.kinds.contains(kind)
    }

    /// Insert into this subscription's own pending map. Coalescing is per
    /// subscription: a thousand notes of one entity are one item, and an
    /// hour spent `off` holds one item per entity, not an hour of history.
    fn note(&mut self, entity_id: &str, kind: Kind, names: &[String], now: Instant) {
        if self.collapsed {
            return;
        }
        if self.pending.is_empty() {
            self.first_pending_at = Some(now);
        }
        if self.pending.len() >= PENDING_KEY_CAP && !self.pending.contains_key(entity_id) {
            self.collapse();
            return;
        }
        let item = self.pending.entry(entity_id.to_string()).or_default();
        item.kinds.insert(kind);
        match kind {
            Kind::Files => item.files.add(names, FILES_PER_FLUSH),
            Kind::FilesHints => {
                item.files.add(names, FILES_PER_FLUSH);
                item.files.truncated |= names.is_empty();
            }
            Kind::Tasks => item.tasks.add(names, TASKS_PER_FLUSH),
            _ => {}
        }
    }

    fn note_file_hint(&mut self, entity: &str, names: &[String], truncated: bool, now: Instant) {
        self.note(entity, Kind::FilesHints, names, now);
        if truncated {
            if let Some(item) = self.pending.get_mut(entity) {
                item.files.truncated = true;
            }
        }
    }

    /// Past the cap: one bare board item, which says refetch everything.
    fn collapse(&mut self) {
        let compaction = self
            .pending
            .values()
            .any(|item| !item.compaction.is_empty());
        let secret_hints = self.pending.remove(SECRETS_CHANGED_EVENT);
        self.collapsed = true;
        self.pending.clear();
        if let Some(item) = secret_hints {
            self.pending.insert(SECRETS_CHANGED_EVENT.into(), item);
        }
        if compaction {
            let mut item = PendingItem::default();
            item.kinds.insert(Kind::CompactionChanged);
            item.compaction
                .push(compaction_changed_payload("device", None));
            self.pending.insert(COMPACTION_CHANGED_EVENT.into(), item);
        }
        let mut board = PendingItem {
            overflow_resync: true,
            ..PendingItem::default()
        };
        board.kinds.insert(Kind::State);
        self.pending.insert(BOARD_ITEM_ID.to_string(), board);
    }

    /// The earliest instant this subscription may send what it holds; `None`
    /// when it holds nothing or is `off`.
    ///
    /// A batch subscription is a cooldown, not an interval clock: what it
    /// holds goes out as soon as it arrives unless the last push is still
    /// inside the window, in which case it goes out when that window ends —
    /// never an interval after the note itself.
    fn due_at(&self, window: Duration, now: Instant) -> Option<Instant> {
        if self.pending.is_empty() {
            return None;
        }
        match self.spec.mode {
            Mode::Off => None,
            Mode::Batch(every) => Some(self.cooldown_ends(every).max(self.leading_edge(now))),
            Mode::Realtime => {
                let cadence = self.last_flush.map_or(now, |at| at + window);
                Some(cadence.max(self.earliest_release(now)))
            }
        }
    }

    /// When the cooldown this subscription's last push started ends. A
    /// subscription that has pushed nothing yet is in no cooldown, so its
    /// first item is bounded by the leading edge alone.
    fn cooldown_ends(&self, every: Duration) -> Instant {
        match self.last_flush {
            Some(at) => at + every,
            None => self.created,
        }
    }

    /// When what this subscription holds first arrived — `now` for a map
    /// that somehow holds something nothing noted, which is due at once.
    fn leading_edge(&self, now: Instant) -> Instant {
        self.first_pending_at.unwrap_or(now)
    }

    /// When the settle floor stops holding every pending item back.
    fn earliest_release(&self, now: Instant) -> Instant {
        self.pending
            .iter()
            .map(|(id, item)| self.release_at(id, item, now))
            .min()
            .unwrap_or(now)
    }

    fn release_at(&self, entity_id: &str, item: &PendingItem, now: Instant) -> Instant {
        if item.kinds.iter().any(|kind| !kind.is_worktree()) {
            return now;
        }
        match self.emitted_at.get(entity_id) {
            Some(at) => *at + ENTITY_SETTLE_WINDOW,
            None => now,
        }
    }

    /// Take what may go out now, leaving what the settle floor holds back.
    /// `None` means nothing goes out on this turn.
    fn take_due(
        &mut self,
        window: Duration,
        now: Instant,
    ) -> Option<BTreeMap<String, PendingItem>> {
        if self.due_at(window, now)? > now {
            return None;
        }
        let paced = matches!(self.spec.mode, Mode::Realtime);
        let mut due = BTreeMap::new();
        for (id, item) in std::mem::take(&mut self.pending) {
            let (held, sending) = if paced && self.held_by_settle(&id, now) {
                item.split_worktree()
            } else {
                (PendingItem::default(), item)
            };
            if !held.is_empty() {
                self.pending.insert(id.clone(), held);
            }
            if !sending.is_empty() {
                due.insert(id, sending);
            }
        }
        if due.is_empty() {
            return None;
        }
        self.stamp(&due, now);
        Some(due)
    }

    /// Which entities have left the board since this subscription's last
    /// board item — and the note of what it covers now.
    ///
    /// `all` scope only: it is the only scope that hears every row, so it is
    /// the only one whose client holds rows that can go stale without a word.
    /// Empty until a first board item has gone out, because a subscription
    /// with no before cannot say what left.
    fn board_departures(
        &mut self,
        due: &BTreeMap<String, PendingItem>,
        covered: &BTreeSet<String>,
    ) -> Vec<String> {
        if self.spec.scope != Scope::All || !due.contains_key(BOARD_ITEM_ID) {
            return Vec::new();
        }
        let Some(before) = self.covered_last.replace(covered.clone()) else {
            return Vec::new();
        };
        let removed: Vec<String> = before.difference(covered).cloned().collect();
        // The client drops a departed entity's conversation, so what this
        // subscription remembered having sent for it is worth nothing.
        for entity_id in &removed {
            self.emitted_tips.remove(entity_id);
        }
        removed
    }

    /// What this subscription has already been sent for each entity whose
    /// conversation is going out — its own cursors and nobody else's, so a
    /// flush costs the entities that moved rather than every entity the
    /// subscription has ever carried.
    fn thread_cursors(
        &self,
        due: &BTreeMap<String, PendingItem>,
    ) -> BTreeMap<String, Vec<(String, u64)>> {
        due.iter()
            .filter(|(_, item)| item.kinds.contains(Kind::Thread))
            .filter_map(|(id, _)| Some((id.clone(), self.emitted_tips.get(id)?.sent.clone())))
            .collect()
    }

    /// Record what one entity's item just carried.
    fn record_thread_tips(&mut self, entity_id: &str, tips: &[ThreadTip], now: Instant) {
        let cursors = self
            .emitted_tips
            .entry(entity_id.to_string())
            .or_insert_with(|| ThreadCursors {
                sent: Vec::new(),
                at: now,
            });
        cursors.at = now;
        for tip in tips {
            match cursors.sent.iter_mut().find(|(id, _)| *id == tip.agent_id) {
                Some((_, sequence)) => *sequence = tip.last_sequence,
                None => cursors.sent.push((tip.agent_id.clone(), tip.last_sequence)),
            }
        }
        self.evict_cold_cursors();
    }

    /// Hold the cursor table to [`THREAD_CURSOR_ENTITIES`], coldest entity
    /// first. One dropped entity costs its conversation a tip-only item and
    /// the `thread.page` the client answers that with.
    fn evict_cold_cursors(&mut self) {
        while self.emitted_tips.len() > THREAD_CURSOR_ENTITIES {
            let coldest = self
                .emitted_tips
                .iter()
                .min_by_key(|(_, cursors)| cursors.at)
                .map(|(entity_id, _)| entity_id.clone());
            match coldest {
                Some(entity_id) => self.emitted_tips.remove(&entity_id),
                None => return,
            };
        }
    }

    /// The whole lists this flush's board item carries, taken off the
    /// subscription's own latch — and only when a board item is actually
    /// going out, so a list that moved while this subscription was `off` is
    /// still carried by the flush that wakes it.
    fn take_board_lists(&mut self, due: &BTreeMap<String, PendingItem>) -> BoardLists {
        match due.contains_key(BOARD_ITEM_ID) {
            true => std::mem::take(&mut self.pending_lists),
            false => BoardLists::default(),
        }
    }

    fn held_by_settle(&self, entity_id: &str, now: Instant) -> bool {
        self.emitted_at
            .get(entity_id)
            .is_some_and(|at| now.duration_since(*at) < ENTITY_SETTLE_WINDOW)
    }

    /// Record the flush: the cadence clock, the settle floor, and the
    /// collapse latch, which the drained map releases.
    fn stamp(&mut self, due: &BTreeMap<String, PendingItem>, now: Instant) {
        self.last_flush = Some(now);
        for (id, item) in due {
            if item.kinds.needs_worktree() {
                self.emitted_at.insert(id.clone(), now);
            }
        }
        self.emitted_at
            .retain(|_, at| now.duration_since(*at) < ENTITY_SETTLE_WINDOW);
        if self.pending.is_empty() {
            self.collapsed = false;
            self.first_pending_at = None;
        }
    }
}

/// One subscription's frame, ready to encrypt.
struct DueFrame {
    /// Oldest pending subscription batch at capture, before stamp clears it.
    pending_since: Option<Instant>,
    session: SessionSender,
    subscription_id: String,
    application: Option<crate::application_events::rtc::Projection>,
    priority: Priority,
    items: BTreeMap<String, PendingItem>,
    /// What this subscription has already sent for each agent of each entity
    /// whose conversation is in the frame. Empty when no item carries the
    /// `thread` kind.
    thread_after: BTreeMap<String, Vec<(String, u64)>>,
    /// The entities that have left the board since this subscription's last
    /// board item. Empty when nothing left, and when the frame carries no
    /// board item at all.
    removed: Vec<String>,
    /// The whole lists THIS frame's board item is to carry, taken off the
    /// subscription's own latch. The lookup answers the union across every
    /// due frame; this says which of it is this one's.
    lists: BoardLists,
    /// The project source this subscription names, which its source's item
    /// carries back as `project_source`.
    source: Option<ProjectSourceScope>,
    /// The subscription's scope epoch when this frame was taken: a re-scope
    /// while the frame is in flight keeps it from going out.
    scope_epoch: u64,
    /// The subscription instance that took this frame: one recreated under
    /// the same id while the frame is in flight is not sent it.
    instance: u64,
}

impl DueFrame {
    fn payloads(&self, facts: &BTreeMap<&str, &EntityFacts>, revision: u64) -> Vec<Value> {
        self.items
            .values()
            .flat_map(|item| {
                item.compaction
                    .iter()
                    .cloned()
                    .chain(item.secrets.payloads())
            })
            .chain(self.payload(facts, revision))
            .collect()
    }

    /// What this frame has already sent for ONE entity's conversations.
    fn cursors_for(&self, entity_id: &str) -> &[(String, u64)] {
        self.thread_after
            .get(entity_id)
            .map_or(&[][..], Vec::as_slice)
    }

    /// The frame's wire payload, less every item the facts source withdrew;
    /// `None` when none is left to send.
    fn payload(&self, facts: &BTreeMap<&str, &EntityFacts>, board_revision: u64) -> Option<Value> {
        let items: Vec<Value> = self
            .items
            .iter()
            .filter(|(_, item)| {
                !item.kinds.contains(Kind::CompactionChanged)
                    && !item.kinds.contains(Kind::SecretsChanged)
            })
            .filter(|(id, _)| !facts.get(id.as_str()).is_some_and(|fact| fact.withdrawn))
            .map(|(id, item)| {
                item_payload(
                    id,
                    item,
                    facts.get(id.as_str()).copied(),
                    board_revision,
                    self,
                )
            })
            .collect();
        (!items.is_empty()).then(|| {
            json!({
                "type": CHANGES_EVENT,
                "subscription_id": self.subscription_id,
                "items": items,
            })
        })
    }
}

/// One item of a `changes` frame: only the kinds that moved.
fn item_payload(
    entity_id: &str,
    item: &PendingItem,
    facts: Option<&EntityFacts>,
    board_revision: u64,
    frame: &DueFrame,
) -> Value {
    let mut out = Map::new();
    out.insert("entity_id".into(), json!(entity_id));
    if let Some(source) = frame.source.as_ref().filter(|s| s.entity_id == entity_id) {
        out.insert("project_source".into(), json!(source));
    }
    if item.kinds.contains(Kind::State) {
        out.insert(
            "state".into(),
            state_payload(entity_id, facts, board_revision, frame),
        );
    }
    if item.kinds.contains(Kind::Thread) {
        out.insert(
            "thread".into(),
            thread_payload(facts, frame.cursors_for(entity_id)),
        );
    }
    if item.kinds.contains(Kind::Git) {
        out.insert("git".into(), git_payload(facts));
    }
    if item.kinds.contains(Kind::Files) || item.kinds.contains(Kind::FilesHints) {
        out.insert("files".into(), files_payload(item, facts));
    }
    if item.kinds.contains(Kind::Terminals) {
        out.insert("terminals".into(), terminals_payload(facts));
    }
    if !item.comment_reads.is_empty() {
        out.insert("comment_reads".into(), json!(item.comment_reads));
    }
    if item.kinds.contains(Kind::Tasks) {
        out.insert(
            "tasks".into(),
            json!({ "task_ids": item.tasks.names, "truncated": item.tasks.truncated }),
        );
    }
    Value::Object(out)
}

/// One subscription's view of each conversation's tail.
///
/// The lookup read one window per entity, from the oldest cursor any due
/// subscription holds; this cuts that window down to what THIS subscription
/// has not been sent. A subscription with no cursor for an agent — its first
/// flush for that conversation — gets the tip alone, because the client has
/// just read the conversation for itself and the bridge has no idea how much
/// of it that read carried.
fn thread_payload(facts: Option<&EntityFacts>, thread_after: &[(String, u64)]) -> Value {
    let tips = facts.map(|f| f.threads.clone()).unwrap_or_default();
    let cut: Vec<ThreadTip> = tips
        .into_iter()
        .map(|tip| {
            let held = thread_after
                .iter()
                .find(|(agent_id, _)| *agent_id == tip.agent_id)
                .map(|(_, sequence)| *sequence);
            thread_tip_for_cursor(tip, held)
        })
        .collect();
    json!(cut)
}

fn thread_tip_for_cursor(mut tip: ThreadTip, held: Option<u64>) -> ThreadTip {
    if let Some(since) = held.filter(|_| tip.since_sequence.is_some()) {
        tip.items.retain(|item| !sent(item, since));
        if !tip
            .items
            .iter()
            .any(|item| item["data"]["delivery_status"] == "dismissed")
        {
            tip.since_sequence = Some(since);
            return tip;
        }
    }
    // The existing tip-only form asks the client to page from its cache.
    // A partial body could let it advance the cursor past the dismissal.
    tip.items.clear();
    tip.since_sequence = None;
    tip
}

/// Whether this conversation item is one the subscription already has.
///
/// An item carries its sequence under `data`, the shape `thread.page`
/// answers in. One whose sequence cannot be read is kept: a duplicate the
/// client writes twice costs a write, and a hole costs it the conversation.
/// Whether this subscription has already been sent this item AS IT STANDS.
///
/// The item's own later of the two columns, because an item that was mutated
/// after it was sent — a delivery status moving, an edit — is news to a
/// subscription holding the copy from before, and its `sequence` says nothing
/// about that.
fn sent(item: &Value, since: u64) -> bool {
    let data = &item["data"];
    let latest = data["sequence"]
        .as_u64()
        .max(data["updated_sequence"].as_u64());
    latest.is_some_and(|sequence| sequence <= since)
}

/// The board item carries the revision a client compares against, which
/// entities have left the board since this subscription's last one, and the
/// whole lists when the change that noted it moved one. An entity carries
/// whatever the facts source knew, and an empty object where it knew nothing
/// — which still says "this moved".
fn state_payload(
    entity_id: &str,
    facts: Option<&EntityFacts>,
    board_revision: u64,
    frame: &DueFrame,
) -> Value {
    if entity_id != BOARD_ITEM_ID {
        return facts
            .and_then(|f| f.state.clone())
            .unwrap_or_else(|| json!({}));
    }
    let mut state = Map::new();
    state.insert("revision".into(), json!(board_revision));
    if !frame.removed.is_empty() {
        state.insert("removed".into(), json!(frame.removed));
    }
    let looked_up = facts
        .and_then(|f| f.state.as_ref())
        .and_then(Value::as_object);
    for list in frame.lists.names() {
        if let Some(value) = answered_list(looked_up, list) {
            state.insert(list.into(), value.clone());
        }
    }
    Value::Object(state)
}

/// The list this lookup answered under `name`, when it answered one.
///
/// The board item's lists are arrays by contract. A key the lookup could not
/// fill — and a key it filled with a null, which is what a failed
/// `workspace.list` reads as — is not an answer: the client is left holding
/// the list it has rather than handed something it cannot iterate.
fn answered_list<'a>(answer: Option<&'a Map<String, Value>>, name: &str) -> Option<&'a Value> {
    answer?.get(name).filter(|value| value.is_array())
}

/// Which of the lists a frame was owed its lookup did not answer with one.
fn unanswered_lists(owed: BoardLists, answer: Option<&Map<String, Value>>) -> BoardLists {
    BoardLists {
        projects: owed.projects && answered_list(answer, "projects").is_none(),
        environments: owed.environments && answered_list(answer, "environments").is_none(),
        workspaces: owed.workspaces && answered_list(answer, "workspaces").is_none(),
        usage_limits: owed.usage_limits && answered_list(answer, "usage_limits").is_none(),
    }
}

/// The paths that moved, and the worktree's top level as the lookup listed
/// it. A root the lookup could not read is left off, which a client answers
/// the way it always has — by listing the tree itself.
fn files_payload(item: &PendingItem, facts: Option<&EntityFacts>) -> Value {
    let mut files = Map::new();
    files.insert("paths".into(), json!(item.files.names));
    files.insert("truncated".into(), json!(item.files.truncated));
    // A mixed flush may have root facts for a legacy subscriber. Hints must
    // remain root-free even when those facts are already available.
    if item.kinds.contains(Kind::Files) {
        if let Some(root) = facts.and_then(|f| f.root_listing.clone()) {
            files.insert("root".into(), root);
        }
    }
    Value::Object(files)
}

fn file_hint_paths(paths: &[String]) -> (Vec<String>, bool) {
    let confined =
        |path: &&String| path.len() <= 4096 && crate::fs_scope::is_worktree_contained_path(path);
    let inspected = &paths[..paths.len().min(FILES_PER_FLUSH + 1)];
    let truncated = paths.is_empty()
        || paths.len() > FILES_PER_FLUSH
        || inspected.iter().any(|path| !confined(&path));
    let names = inspected
        .iter()
        .filter(confined)
        .take(FILES_PER_FLUSH)
        .cloned()
        .collect();
    (names, truncated)
}

/// The tab list the facts source read, or an empty object where it read
/// nothing — which still says "this moved".
fn terminals_payload(facts: Option<&EntityFacts>) -> Value {
    facts
        .and_then(|f| f.terminals.clone())
        .unwrap_or_else(|| json!({}))
}

/// Everything the lookup read about one checkout, each field left off when
/// it read nothing. A `git` item with none of them still says "this moved".
fn git_payload(facts: Option<&EntityFacts>) -> Value {
    let mut git = Map::new();
    let Some(facts) = facts else {
        return Value::Object(git);
    };
    for (field, value) in [
        ("status_key", facts.status_key.clone().map(Value::String)),
        ("head", facts.head.clone().map(Value::String)),
        ("status", facts.status.clone()),
        ("log", facts.log.clone()),
        ("unpushed", facts.unpushed.clone()),
    ] {
        if let Some(value) = value {
            git.insert(field.into(), value);
        }
    }
    // The body never rides a push, whatever its size.
    //
    // A push is news about a checkout, and the hunks are the largest thing a
    // checkout has: sending them to every subscriber on every flush put
    // megabytes on the wire for surfaces nobody had opened, and over a phone's
    // relayed path those megabytes are what the reader's own connection had to
    // wait behind. So the item says the diff moved and how big it is, and the
    // surface that shows one asks for it — which is the same shape a diff too
    // big to push already had, and the client has read it that way all along.
    if let Some(bytes) = facts.diff_bytes {
        git.insert("diff".into(), Value::Null);
        git.insert("diff_bytes".into(), json!(bytes));
    }
    Value::Object(git)
}

/// What became of one frame at send time.
enum Sent {
    Delivered,
    /// Its subscription was re-scoped or dropped after the frame was taken.
    Stale,
    /// The session's carrier is gone.
    Gone,
}

/// Everything one flush turn will send, taken under the locks and sent with
/// them released.
#[derive(Default)]
struct Due {
    frames: Vec<DueFrame>,
    requests: Vec<FactsRequest>,
}

impl Due {
    fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }
}

/// Every browser session that asked for push invalidation, and the changes
/// waiting to reach them.
pub struct ChangeBus {
    publication_clock: OnceLock<Arc<crate::timing::FrameClock>>,
    pub(crate) rtc_events: crate::application_events::rtc::Bindings,
    /// Every live subscription, in the order it was made — the flush order
    /// within one priority. A session whose push fails loses all of its
    /// subscriptions: a sender that cannot send has no connection left.
    subscriptions: Mutex<Vec<Subscription>>,
    secret_publication_source: OnceLock<SecretPublicationSource>,
    captured_secret_changes: Mutex<secrets::CapturedChanges>,
    secret_environment_projects: Mutex<Arc<BTreeMap<String, BTreeSet<String>>>>,
    /// Set whenever a subscription gains something to send, so the flusher
    /// wakes on the change rather than on a tick.
    wake: tokio::sync::Notify,
    window: Duration,
    /// Monotonic, bumped by every [`ChangeBus::note_board`]: a client holding
    /// the same revision skips `board.list`.
    board_revision: AtomicU64,
    last_board_read: Mutex<Option<Instant>>,
    /// Worktrees whose watcher could not start; a subscription covering one
    /// answers `watch: "polled"`.
    polled: Mutex<BTreeSet<String>>,
    board_entities: BoardEntities,
    /// `None` on a bus built without one — the unit tests, and any caller
    /// that wants the kinds without the keys. A flush then costs no lookup
    /// and no blocking thread at all.
    facts: Option<FactsSource>,
    #[cfg(test)]
    completed_test_cycles: tokio::sync::watch::Sender<(u64, bool)>,
    /// Records the worker that completed each subscription frame's encryption.
    #[cfg(test)]
    delivered_test_threads: Mutex<Option<tokio::sync::mpsc::UnboundedSender<Option<String>>>>,
}

impl ChangeBus {
    /// A bus that coalesces over `window`, with no board list and no facts
    /// source: `{"kind":"all"}` covers what is noted, and items carry the
    /// kinds that moved without keys. What the daemon builds is
    /// [`ChangeBus::with_sources`].
    pub fn new(window: Duration) -> Arc<Self> {
        ChangeBus::build(window, Arc::new(Vec::new), None)
    }

    /// The daemon's bus: the board's entity list and the per-flush lookups,
    /// injected once here so this module never depends on `AppState`.
    pub fn with_sources(
        window: Duration,
        board_entities: BoardEntities,
        facts: FactsSource,
    ) -> Arc<Self> {
        ChangeBus::build(window, board_entities, Some(facts))
    }

    fn build(
        window: Duration,
        board_entities: BoardEntities,
        facts: Option<FactsSource>,
    ) -> Arc<Self> {
        #[cfg(test)]
        let (completed_test_cycles, _) = tokio::sync::watch::channel((0, true));
        Arc::new(ChangeBus {
            publication_clock: OnceLock::new(),
            rtc_events: Default::default(),
            subscriptions: Mutex::new(Vec::new()),
            secret_publication_source: OnceLock::new(),
            captured_secret_changes: Mutex::default(),
            secret_environment_projects: Mutex::default(),
            wake: tokio::sync::Notify::new(),
            window,
            board_revision: AtomicU64::new(0),
            last_board_read: Mutex::default(),
            polled: Mutex::new(BTreeSet::new()),
            board_entities,
            facts,
            #[cfg(test)]
            completed_test_cycles,
            #[cfg(test)]
            delivered_test_threads: Mutex::new(None),
        })
    }

    /// Bind this bus to its app clock once, before the flusher starts.
    pub(crate) fn set_publication_clock(&self, clock: Arc<crate::timing::FrameClock>) {
        assert!(
            self.publication_clock.set(clock).is_ok(),
            "a bus has one publication clock"
        );
    }

    /// Wait for a flusher cycle that starts after this call. Two completions
    /// cover a cycle already in flight when the test registers its barrier.
    #[cfg(test)]
    pub async fn settle_for_test(&self) {
        let mut completed = self.completed_test_cycles.subscribe();
        let target = completed.borrow().0 + 2;
        self.wake.notify_one();
        while {
            let (cycle, drained) = *completed.borrow_and_update();
            cycle < target || !drained
        } {
            completed
                .changed()
                .await
                .expect("the flusher remains alive");
        }
    }

    /// Whether every sendable change has completed its flush. A subscription
    /// in Off mode deliberately holds changes until it is enabled again.
    #[cfg(test)]
    fn has_test_pending(&self) -> bool {
        self.subscriptions
            .lock()
            .unwrap()
            .iter()
            .any(|sub| sub.spec.mode != Mode::Off && !sub.pending.is_empty())
    }

    /// How long changes collapse together before the next flush.
    pub fn window(&self) -> Duration {
        self.window
    }

    /// The board's current revision — what a board item reports.
    pub fn board_revision(&self) -> u64 {
        self.board_revision.load(Ordering::SeqCst)
    }

    pub(crate) fn note_board_read(&self) {
        *self.last_board_read.lock().unwrap() = Some(Instant::now());
    }

    pub(crate) fn has_board_demand(&self) -> bool {
        let polled = self
            .last_board_read
            .lock()
            .unwrap()
            .is_some_and(|at| at.elapsed() < BOARD_READ_GRACE);
        polled
            || self.subscriptions.lock().unwrap().iter().any(|sub| {
                sub.spec.mode != Mode::Off
                    && sub.session.events_are_live()
                    && sub.wants(BOARD_ITEM_ID, Kind::State)
            })
    }

    // -------------------------------------------------------- the verbs ---

    /// Upsert one subscription for this session (`changes.subscribe`).
    ///
    /// Re-sending an id with a new mode is how a client changes cadence: the
    /// spec is replaced and the pending items are kept, so an `off`
    /// subscription turned back on has no gap in what it will report.
    pub fn subscribe(&self, session: &SessionSender, sub: SubscriptionSpec) -> SubscribeOutcome {
        let watch = self.watch_state(&sub);
        // Compatibility callers cannot report admission errors. Retired contexts
        // still must not install or replace a live subscription.
        self.try_subscribe(session, sub)
            .unwrap_or(SubscribeOutcome { watch })
    }

    pub fn try_subscribe(
        &self,
        session: &SessionSender,
        sub: SubscriptionSpec,
    ) -> Result<SubscribeOutcome, crate::api::ApiError> {
        self.subscribe_projection(session, sub, None, None)
    }

    pub(crate) fn subscribe_projection(
        &self,
        session: &SessionSender,
        sub: SubscriptionSpec,
        application: Option<crate::application_events::rtc::Projection>,
        initial_thread: Option<(String, ThreadTip)>,
    ) -> Result<SubscribeOutcome, crate::api::ApiError> {
        let watch = self.watch_state(&sub);
        let now = Instant::now();
        #[cfg(test)]
        crate::timing::witness_contended_lock(&self.subscriptions);
        let mut subscriptions = self.subscriptions.lock().unwrap();
        if !session.execution_is_live() || !session.events_are_live() {
            return Err(crate::api::ApiError::unavailable(
                "application event binding has ended",
            ));
        }
        subscriptions.retain(|existing| existing.session.events_are_live());
        let existing = subscriptions
            .iter_mut()
            .find(|existing| existing.matches_context(session) && existing.spec.id == sub.id);
        match existing {
            Some(existing) => {
                existing.rescope(&sub.scope);
                existing.rekind(&sub.kinds);
                existing.spec = sub;
                existing.application = application;
                existing.session = session.event_context();
            }
            None => {
                check_subscription_capacity(&subscriptions, session, &sub.id)?;
                let mut subscription = Subscription::new(sub, session.event_context(), now);
                subscription.application = application;
                if let Some((owner, tip)) = initial_thread {
                    subscription.record_thread_tips(&owner, &[tip], now);
                }
                subscriptions.push(subscription);
            }
        }
        let holding = subscriptions
            .iter()
            .any(|existing| !existing.pending.is_empty());
        drop(subscriptions);
        if holding {
            self.wake.notify_one();
        }
        Ok(SubscribeOutcome { watch })
    }

    pub(crate) fn facts_reader(&self) -> Option<FactsSource> {
        self.facts.clone()
    }

    pub(crate) fn initial_thread_tip(
        &self,
        owner: &str,
        thread: &str,
    ) -> Option<(String, ThreadTip)> {
        let facts = self.facts.as_ref()?(&[FactsRequest {
            entity_id: owner.to_owned(),
            thread: true,
            ..Default::default()
        }]);
        let tip = facts
            .into_iter()
            .flat_map(|entity| entity.threads)
            .find(|tip| tip.thread_id.as_deref() == Some(thread))?;
        Some((owner.to_owned(), tip))
    }

    /// Remove only resources captured by this exact opening and event binding.
    pub fn unsubscribe_scoped(&self, session: &SessionSender) {
        self.subscriptions
            .lock()
            .unwrap()
            .retain(|sub| !sub.matches_context(session));
    }

    pub fn unsubscribe_one_scoped(&self, session: &SessionSender, sub_id: &str) {
        self.subscriptions
            .lock()
            .unwrap()
            .retain(|sub| !(sub.matches_context(session) && sub.spec.id == sub_id));
    }

    /// Periodic retirement releases producers even when no changes are pending.
    pub fn prune_closed(&self) -> usize {
        let mut subscriptions = self.subscriptions.lock().unwrap();
        let before = subscriptions.len();
        subscriptions.retain(|sub| sub.session.events_are_live());
        before - subscriptions.len()
    }

    /// Stop hearing anything — the session closed.
    pub fn unsubscribe(&self, session_id: &str) {
        self.subscriptions
            .lock()
            .unwrap()
            .retain(|sub| sub.session.session_id() != session_id);
    }

    /// Drop one subscription (`changes.unsubscribe`).
    pub fn unsubscribe_one(&self, session_id: &str, sub_id: &str) {
        self.subscriptions
            .lock()
            .unwrap()
            .retain(|sub| !sub.is(session_id, sub_id));
    }

    /// This session's subscriptions, in the order they were made — what the
    /// tests read back.
    #[cfg(test)]
    pub fn list(&self, session_id: &str) -> Vec<SubscriptionSpec> {
        self.subscriptions
            .lock()
            .unwrap()
            .iter()
            .filter(|sub| sub.session.session_id() == session_id)
            .map(|sub| sub.spec.clone())
            .collect()
    }

    /// Every entity id some live subscription covers with `git` or `files` —
    /// the worktrees that want a watcher. `{"kind":"all"}` is resolved here,
    /// against the board's current list.
    pub fn covered_worktrees(&self) -> BTreeSet<String> {
        let mut covered = BTreeSet::new();
        let subscriptions = self.subscriptions.lock().unwrap();
        let wants_all = subscriptions
            .iter()
            .any(|sub| sub.spec.kinds.needs_worktree() && sub.spec.scope == Scope::All);
        for sub in subscriptions
            .iter()
            .filter(|sub| sub.spec.kinds.needs_worktree())
        {
            if let Some(id) = sub.spec.scope.watched_entity() {
                covered.insert(id.to_string());
            }
        }
        drop(subscriptions);
        if wants_all {
            covered.extend((self.board_entities)());
        }
        covered
    }

    /// A worktree whose watcher could not start: every subscription covering
    /// it answers `watch: "polled"` from now on.
    pub fn mark_polled(&self, entity_id: &str) {
        self.polled.lock().unwrap().insert(entity_id.to_string());
    }

    /// Its watcher started after all.
    pub fn clear_polled(&self, entity_id: &str) {
        self.polled.lock().unwrap().remove(entity_id);
    }

    /// What a subscription's `watch` answer is right now: `polled` when a
    /// worktree in its scope is marked so, `live` otherwise.
    pub fn watch_state(&self, sub: &SubscriptionSpec) -> WatchState {
        if !sub.kinds.needs_worktree() {
            return WatchState::Live;
        }
        let polled = self.polled.lock().unwrap();
        let covered = match &sub.scope {
            Scope::All => !polled.is_empty(),
            scope => scope.watched_entity().is_some_and(|id| polled.contains(id)),
        };
        if covered {
            WatchState::Polled
        } else {
            WatchState::Live
        }
    }

    // --------------------------------------------------------- the notes ---

    /// One kind of one entity moved.
    ///
    /// SAFE UNDER THE APP MUTEX, and the reason this type exists: it takes
    /// leaf mutexes, inserts into each subscription that asked, and returns.
    /// No encryption, no channel a slow reader can fill, no I/O of any kind —
    /// nothing a caller holding the app lock could block the whole daemon on.
    pub fn note_kind(&self, entity_id: &str, kind: Kind) {
        if kind == Kind::Files {
            self.note_files(entity_id, &[]);
            return;
        }
        self.note_subscriptions(entity_id, kind, &[]);
    }

    /// This checkout's tab list moved.
    pub fn note_terminals(&self, entity_id: &str) {
        self.note_subscriptions(entity_id, Kind::Terminals, &[]);
    }

    /// These working-tree paths moved, relative to the worktree root.
    pub fn note_files(&self, entity_id: &str, paths: &[String]) {
        let now = Instant::now();
        let mut subscriptions = self.subscriptions.lock().unwrap();
        let mut hints = None;
        let mut noted = false;
        for sub in subscriptions.iter_mut() {
            if sub.wants(entity_id, Kind::Files) {
                sub.note(entity_id, Kind::Files, paths, now);
                noted = true;
            }
            if sub.wants(entity_id, Kind::FilesHints) {
                let (names, truncated) = hints.get_or_insert_with(|| file_hint_paths(paths));
                sub.note_file_hint(entity_id, names, *truncated, now);
                noted = true;
            }
        }
        drop(subscriptions);
        if noted {
            self.wake.notify_one();
        }
    }

    /// Queue a device invalidation only for subscriptions explicitly requesting it.
    /// Encryption and delivery happen outside the application lock in `flush`.
    pub fn note_compaction(&self, scope: &str, owner: Option<&str>) {
        let now = Instant::now();
        let payload = compaction_changed_payload(scope, owner);
        let mut subscriptions = self.subscriptions.lock().unwrap();
        for sub in subscriptions
            .iter_mut()
            .filter(|sub| sub.accepts_compaction())
        {
            sub.note_compaction(std::slice::from_ref(&payload), now);
        }
        drop(subscriptions);
        self.wake.notify_one();
    }

    /// These tasks of this project moved (spec: Tasks → Push).
    ///
    /// No board bump: bumping the board on every comment would repaint the
    /// feed for something the feed does not show.
    pub fn note_tasks(&self, project_id: &str, task_ids: &[String]) {
        self.note_subscriptions(project_id, Kind::Tasks, task_ids);
    }

    /// Receipts ride the project subscription, but leave its task list
    /// alone. One committed read batch becomes one cache patch.
    pub(crate) fn note_comment_reads(&self, project: &str, batch: Value) {
        let now = Instant::now();
        let mut subscriptions = self.subscriptions.lock().unwrap();
        for sub in subscriptions
            .iter_mut()
            .filter(|sub| sub.wants(project, Kind::CommentReads))
        {
            sub.note(project, Kind::CommentReads, &[], now);
            if let Some(item) = sub.pending.get_mut(project) {
                item.add_reads(
                    std::slice::from_ref(&batch),
                    sub.spec.kinds.contains(Kind::Tasks),
                );
            }
        }
        drop(subscriptions);
        self.wake.notify_one();
    }

    /// The feed is stale: bump the revision a client compares against, and
    /// note the board item for every subscription that watches the feed.
    pub fn note_board(&self) {
        self.board_revision.fetch_add(1, Ordering::SeqCst);
        self.note_subscriptions(BOARD_ITEM_ID, Kind::State, &[]);
    }

    /// The feed moved, and so did one of the lists a client caches whole:
    /// the next board item carries that list in full.
    pub fn note_board_lists(&self, lists: BoardLists) {
        for sub in self
            .subscriptions
            .lock()
            .unwrap()
            .iter_mut()
            .filter(|sub| sub.wants(BOARD_ITEM_ID, Kind::State))
        {
            sub.pending_lists.merge(lists);
        }
        self.note_board();
    }

    /// This entity is stale — and so is the feed, which shows a row for it.
    ///
    /// Both the kinds an entity's own detail is made of: its row, and its
    /// conversation. It is the only origin a conversation has, since an item
    /// lands through the same mutation tail every other change does. A conversation that
    /// did not move costs its subscription an unchanged tip, which is what
    /// the tip is for.
    pub fn note_entity(&self, id: &str) {
        self.note_kind(id, Kind::State);
        self.note_kind(id, Kind::Thread);
        self.note_board();
    }

    /// This entity's git is stale, at the pace a browser can paint — its item
    /// goes out at most once per [`ENTITY_SETTLE_WINDOW`].
    ///
    /// For an origin that fires as fast as an agent writes files: the TTL
    /// refresh, which is the `git` kind arriving without a watcher. Every
    /// other caller wants [`note_entity`](Self::note_entity).
    pub fn note_entity_settled(&self, id: &str) {
        self.note_kind(id, Kind::Git);
    }

    /// Resolve one note to every subscription that asked for it.
    fn note_subscriptions(&self, entity_id: &str, kind: Kind, paths: &[String]) {
        let now = Instant::now();
        let mut subscriptions = self.subscriptions.lock().unwrap();
        let mut noted = false;
        for sub in subscriptions
            .iter_mut()
            .filter(|s| s.wants(entity_id, kind))
        {
            sub.note(entity_id, kind, paths, now);
            noted = true;
        }
        drop(subscriptions);
        if noted {
            self.wake.notify_one();
        }
    }

    /// Whether anything is waiting to go out.
    pub fn has_pending(&self) -> bool {
        self.subscriptions
            .lock()
            .unwrap()
            .iter()
            .any(|sub| !sub.pending.is_empty())
    }

    // -------------------------------------------------------- the flush ---

    /// Send everything due: one `changes` frame per due subscription,
    /// foreground first. Drops every session whose connection is gone.
    /// Returns the number of frames sent.
    ///
    /// MUST NOT run holding the app mutex: it encrypts a frame per subscriber.
    /// The facts source runs inline here; [`ChangeBus::run`] is the caller
    /// that runs it on `spawn_blocking`.
    pub fn flush(&self) -> usize {
        self.publish_pending_secret_updates();
        let due = self.take_due();
        if due.is_empty() {
            return 0;
        }
        let _publication = self
            .publication_clock
            .get()
            .map(|clock| clock.publication_phase(crate::timing::PublicationPhase::Push));
        let facts = self.look_up(&due.requests);
        self.deliver(due, facts)
    }

    /// Ask the injected source what the due items carry. Empty without one.
    fn look_up(&self, requests: &[FactsRequest]) -> Vec<EntityFacts> {
        match (&self.facts, requests.is_empty()) {
            (Some(source), false) => source(requests),
            _ => Vec::new(),
        }
    }

    /// The earliest instant any subscription wants to be flushed at.
    fn next_deadline(&self) -> Option<Instant> {
        let now = Instant::now();
        self.subscriptions
            .lock()
            .unwrap()
            .iter()
            .filter_map(|sub| sub.due_at(self.window, now))
            .min()
    }

    /// What this turn sends, taken under the locks. Foreground frames come
    /// first, so a background flush due in the same turn waits behind them.
    fn take_due(&self) -> Due {
        let now = Instant::now();
        let mut due = Due::default();
        // Read before the subscriptions lock: the board's list is somebody
        // else's leaf lock, and this module nests none.
        let covered: BTreeSet<String> = (self.board_entities)().into_iter().collect();
        let mut subscriptions = self.subscriptions.lock().unwrap();
        for sub in subscriptions.iter_mut() {
            let pending_since = sub.first_pending_at;
            let Some(items) = sub.take_due(self.window, now) else {
                continue;
            };
            let removed = sub.board_departures(&items, &covered);
            let lists = sub.take_board_lists(&items);
            let thread_after = sub.thread_cursors(&items);
            due.frames.push(DueFrame {
                pending_since,
                session: sub.session.clone(),
                subscription_id: sub.spec.id.clone(),
                application: sub.application.clone(),
                priority: sub.spec.priority,
                items,
                thread_after,
                removed,
                lists,
                source: match &sub.spec.scope {
                    Scope::ProjectSource(source) => Some(source.clone()),
                    _ => None,
                },
                scope_epoch: sub.scope_epoch,
                instance: sub.instance,
            });
        }
        drop(subscriptions);
        due.frames.sort_by_key(|frame| frame.priority);
        due.requests = fact_requests(&due.frames);
        if let Some(request) = board_lists_request(&due.frames) {
            due.requests.push(request);
        }
        due
    }

    /// Encrypt and send. A subscription whose push fails takes every
    /// subscription of that session with it.
    fn deliver(&self, due: Due, facts: Vec<EntityFacts>) -> usize {
        let by_entity: BTreeMap<&str, &EntityFacts> = facts
            .iter()
            .map(|fact| (fact.entity_id.as_str(), fact))
            .collect();
        let revision = self.board_revision();
        let mut dead: Vec<SessionSender> = Vec::new();
        let mut frames = 0;
        let mut views = crate::application_events::rtc::BatchViews::default();
        for (frame, payload) in due.frames.iter().flat_map(|frame| {
            frame
                .payloads(&by_entity, revision)
                .into_iter()
                .map(move |payload| (frame, payload))
        }) {
            let carries_changes = payload["type"] == CHANGES_EVENT;
            let payload = match &frame.application {
                Some(application) => match application.prepare(&payload, &mut views) {
                    Some(payload) => payload,
                    None => continue,
                },
                None => payload,
            };
            let sent = frame
                .session
                .seal(payload)
                .map(|sealed| self.send_if_current(frame, sealed));
            match sent {
                Some(Sent::Delivered) => {
                    if let (Some(clock), Some(since)) =
                        (self.publication_clock.get(), frame.pending_since)
                    {
                        clock.record_push_pending(since.elapsed());
                    }
                    frames += 1;
                    #[cfg(test)]
                    if let Some(observe) = self.delivered_test_threads.lock().unwrap().as_ref() {
                        let _ = observe.send(std::thread::current().name().map(str::to_owned));
                    }
                    self.record_changes_delivery(frame, &by_entity, carries_changes);
                }
                Some(Sent::Stale) => {}
                Some(Sent::Gone) | None => dead.push(frame.session.clone()),
            }
        }
        for session in dead {
            self.unsubscribe_scoped(&session);
        }
        frames
    }

    /// Standalone invalidations carry no entity data and cannot acknowledge
    /// the thread cursors or board lists of a not-yet-delivered changes frame.
    fn record_changes_delivery(
        &self,
        frame: &DueFrame,
        facts: &BTreeMap<&str, &EntityFacts>,
        carries_changes: bool,
    ) {
        if carries_changes {
            self.stamp_thread_tips(frame, facts);
            self.rearm_unanswered_lists(frame, facts);
        }
    }

    /// Send a sealed frame unless its subscription was re-scoped, dropped or
    /// recreated since the frame was taken. The check and the send share the
    /// subscriptions lock that [`ChangeBus::subscribe`] takes, so once a
    /// re-scope returns no frame of the old scope can follow it.
    ///
    /// A stale frame's items the new scope still covers, and its board
    /// lists, go back on the subscription for its next frame.
    fn send_if_current(&self, frame: &DueFrame, sealed: crate::execution::PreparedOutput) -> Sent {
        let mut subscriptions = self.subscriptions.lock().unwrap();
        let Some(sub) = subscriptions.iter_mut().find(|sub| sub.took(frame)) else {
            return Sent::Stale;
        };
        if sub.scope_epoch != frame.scope_epoch {
            sub.requeue(frame, Instant::now());
            return Sent::Stale;
        }
        match frame.session.send_sealed(sealed) {
            true => Sent::Delivered,
            false => Sent::Gone,
        }
    }

    /// Put back what this frame was owed and could not carry.
    ///
    /// The latch is taken when the frame is built, BEFORE the lookup runs,
    /// so a lookup that answered no list must leave the subscription still
    /// knowing its client's cached list is stale. Nothing else would re-arm
    /// it: the note that moved the list is long gone.
    ///
    /// Re-armed, not re-noted. A lookup that keeps failing would otherwise
    /// pin the flusher at the coalesce window forever, sending a board item
    /// a second that carries nothing. The list rides the next board item
    /// instead, and every entity change notes one.
    fn rearm_unanswered_lists(&self, frame: &DueFrame, facts: &BTreeMap<&str, &EntityFacts>) {
        let answer = facts
            .get(BOARD_ITEM_ID)
            .and_then(|fact| fact.state.as_ref())
            .and_then(Value::as_object);
        let missing = unanswered_lists(frame.lists, answer);
        if missing.is_empty() {
            return;
        }
        let mut subscriptions = self.subscriptions.lock().unwrap();
        if let Some(sub) = subscriptions.iter_mut().find(|sub| sub.took(frame)) {
            sub.pending_lists.merge(missing);
        }
    }

    /// Record the conversations this frame just carried, so the next one
    /// carries what was said after them.
    ///
    /// HERE and not in [`Subscription::stamp`]: the tips are what the facts
    /// source answered, which is looked up after the items are taken and
    /// known only once the frame has gone out.
    fn stamp_thread_tips(&self, frame: &DueFrame, facts: &BTreeMap<&str, &EntityFacts>) {
        let sent: Vec<(&String, &[ThreadTip])> = frame
            .items
            .iter()
            .filter(|(_, item)| item.kinds.contains(Kind::Thread))
            .filter_map(|(id, _)| Some((id, facts.get(id.as_str())?.threads.as_slice())))
            .filter(|(_, tips)| !tips.is_empty())
            .collect();
        if sent.is_empty() {
            return;
        }
        let now = Instant::now();
        let mut subscriptions = self.subscriptions.lock().unwrap();
        let Some(sub) = subscriptions.iter_mut().find(|sub| sub.took(frame)) else {
            return;
        };
        for (entity_id, tips) in sent {
            sub.record_thread_tips(entity_id, tips, now);
        }
    }

    /// Drive [`flush`](Self::flush) forever: wake on the first note or on the
    /// earliest subscription deadline, send, then hold the window open before
    /// the next send. Notes taken while the window is open leave the wake
    /// latched, so the flush after it goes out the instant the window closes.
    ///
    /// Spawned once per daemon, on a task that holds no app lock.
    pub async fn run(bus: Arc<Self>) {
        loop {
            bus.wait_for_work().await;
            ChangeBus::flush_off_thread(&bus).await;
            #[cfg(test)]
            {
                let completed = bus.completed_test_cycles.borrow().0 + 1;
                bus.completed_test_cycles
                    .send_replace((completed, !bus.has_test_pending()));
                if bus.completed_test_cycles.receiver_count() > 0 {
                    bus.wake.notify_one();
                }
            }
            tokio::time::sleep(bus.window).await;
        }
    }

    /// Wake on a note, or on the earliest deadline any subscription set.
    async fn wait_for_work(&self) {
        match self.next_deadline() {
            Some(at) => {
                tokio::select! {
                    _ = self.wake.notified() => {}
                    _ = tokio::time::sleep_until(at) => {}
                }
            }
            None => self.wake.notified().await,
        }
    }

    /// [`flush`](Self::flush) with the per-entity lookups on their own
    /// blocking thread: a status walk per moved worktree and a short app-lock
    /// read for the thread tails must never run on the flusher's async
    /// worker.
    async fn flush_off_thread(bus: &Arc<Self>) -> usize {
        if bus.secret_publication_source.get().is_some()
            || !bus.captured_secret_changes.lock().unwrap().is_empty()
        {
            let current = Arc::clone(bus);
            let _ =
                tokio::task::spawn_blocking(move || current.publish_pending_secret_updates()).await;
        }
        let due = bus.take_due();
        if due.is_empty() {
            return 0;
        }
        let _publication = bus
            .publication_clock
            .get()
            .map(|clock| clock.publication_phase(crate::timing::PublicationPhase::Push));
        let facts = bus.gather(due.requests.clone()).await;
        // A row's stat is a fact of the checkout: an entity whose git moved has
        // a row that moved with it, so the subscriptions that carry rows hear
        // `state` for it on the next window — after the facts source has set
        // the stat walk going, so the row they get carries what it found.
        let rows_moved: Vec<String> = due
            .requests
            .iter()
            .filter(|request| request.git)
            .map(|request| request.entity_id.clone())
            .collect();
        let delivered = bus.deliver(due, facts);
        for entity_id in rows_moved {
            bus.note_kind(&entity_id, Kind::State);
        }
        delivered
    }

    async fn gather(self: &Arc<Self>, requests: Vec<FactsRequest>) -> Vec<EntityFacts> {
        let Some(source) = self.facts.clone().filter(|_| !requests.is_empty()) else {
            return Vec::new();
        };
        tokio::task::spawn_blocking(move || source(&requests))
            .await
            .unwrap_or_default()
    }

    /// Start [`run`](Self::run) if there is a runtime to start it on. A bridge
    /// built outside one (the synchronous unit tests) simply never flushes; see
    /// [`PENDING_KEY_CAP`].
    pub fn spawn_flusher(bus: Arc<Self>) {
        ChangeBus::spawn_flusher_on(bus, None);
    }

    /// The same, on `runtime` — the daemon's push runtime, where serializing
    /// and encrypting a frame per subscriber competes with nothing that
    /// answers a request. `None` is the runtime this is called on.
    pub fn spawn_flusher_on(bus: Arc<Self>, runtime: Option<tokio::runtime::Handle>) {
        if let Some(handle) = runtime.or_else(|| tokio::runtime::Handle::try_current().ok()) {
            handle.spawn(ChangeBus::run(bus));
        }
    }
}

fn check_subscription_capacity(
    subscriptions: &[Subscription],
    session: &SessionSender,
    id: &str,
) -> Result<(), crate::api::ApiError> {
    if id == MOUNTED_THREAD_SUBSCRIPTION {
        return Ok(());
    }
    if let Some(limit) = session.logical_subscription_limit() {
        let ordinary = subscriptions
            .iter()
            .filter(|sub| {
                sub.matches_context(session) && sub.spec.id != MOUNTED_THREAD_SUBSCRIPTION
            })
            .count();
        if ordinary >= limit {
            return Err(crate::api::ApiError::busy("too many logical subscriptions"));
        }
    }
    Ok(())
}

impl Subscription {
    fn matches_context(&self, session: &SessionSender) -> bool {
        self.session.session_id() == session.session_id()
            && self.session.read_scope() == session.read_scope()
    }

    fn is(&self, session_id: &str, sub_id: &str) -> bool {
        self.session.session_id() == session_id && self.spec.id == sub_id
    }

    /// Whether this is the very subscription that took `frame`, and not one
    /// recreated under its id since.
    fn took(&self, frame: &DueFrame) -> bool {
        self.instance == frame.instance
            && self.matches_context(&frame.session)
            && self.spec.id == frame.subscription_id
    }
}

/// The cursors two subscriptions over one entity share for one lookup: the
/// OLDEST each agent has been read to, so the subscription furthest behind
/// gets everything it is missing. A subscription further ahead is handed
/// items it already holds, which a cache keyed by sequence writes twice and
/// reads once.
///
/// One consequence worth naming: a merged window wider than
/// [`THREAD_PUSH_MAX_ITEMS`] answers tip-only for everyone, so a tab that is
/// far behind sends every tab that is close to `thread.page` too. Correct
/// either way — the client pages — and the alternative is a lookup per
/// subscription rather than per entity.
fn merge_thread_after(into: &mut Vec<(String, u64)>, tips: &[(String, u64)]) {
    for (agent_id, sequence) in tips {
        match into.iter_mut().find(|(held, _)| held == agent_id) {
            Some((_, held)) => *held = (*held).min(*sequence),
            None => into.push((agent_id.clone(), *sequence)),
        }
    }
}

/// The one lookup every due board item's whole lists share: the union of
/// what the frames asked for. Each frame then carries its own share of the
/// answer, so a subscription that heard about the project list does not get
/// the workspace list a different subscription was owed.
fn board_lists_request(frames: &[DueFrame]) -> Option<FactsRequest> {
    let mut lists = BoardLists::default();
    for frame in frames {
        lists.merge(frame.lists);
    }
    (!lists.is_empty()).then(|| FactsRequest {
        entity_id: BOARD_ITEM_ID.to_string(),
        lists,
        ..FactsRequest::default()
    })
}

/// What the frames due this turn need looked up, one request per entity.
fn fact_requests(frames: &[DueFrame]) -> Vec<FactsRequest> {
    let mut wanted: BTreeMap<&str, FactsRequest> = BTreeMap::new();
    for frame in frames {
        for (id, item) in &frame.items {
            if id == BOARD_ITEM_ID {
                continue;
            }
            let entry = wanted.entry(id.as_str()).or_insert_with(|| FactsRequest {
                entity_id: id.clone(),
                ..FactsRequest::default()
            });
            entry.git |= item.kinds.contains(Kind::Git);
            entry.thread |= item.kinds.contains(Kind::Thread);
            entry.state |= item.kinds.contains(Kind::State);
            entry.terminals |= item.kinds.contains(Kind::Terminals);
            entry.files |= item.kinds.contains(Kind::Files);
            if item.kinds.contains(Kind::Thread) {
                merge_thread_after(&mut entry.thread_after, frame.cursors_for(id));
            }
        }
    }
    wanted
        .into_values()
        .filter(|request| {
            request.git || request.thread || request.state || request.terminals || request.files
        })
        .collect()
}

#[cfg(test)]
mod subscriptions {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn publication_push_pending_includes_coalescing_until_delivery() {
        let bus = ChangeBus::new(Duration::from_millis(250));
        let (clock, _) = crate::timing::recording_clock();
        bus.set_publication_clock(Arc::clone(&clock));
        let (sender, _rx, _key) = SessionSender::observable("publication-pending");
        bus.subscribe(
            &sender,
            spec("s", Scope::All, Mode::Realtime, Priority::Foreground),
        );
        bus.note_entity("owner");
        assert_eq!(bus.flush(), 1);
        bus.note_entity("owner");
        tokio::time::advance(Duration::from_millis(249)).await;
        assert_eq!(bus.flush(), 0);
        assert_eq!(clock.stats()["publication"]["push_pending"]["count"], 1);
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(bus.flush(), 1);
        let stats = clock.stats();
        assert_eq!(stats["publication"]["push_pending"]["count"], 2);
        assert_eq!(stats["publication"]["push_pending"]["max_ms"], 250.0);
        assert_eq!(stats["publication"]["push_pending"]["sum_ms"], 250.0);
    }

    #[tokio::test(start_paused = true)]
    async fn publication_push_pending_ignores_gone_and_requeued_frames() {
        let bus = ChangeBus::new(Duration::ZERO);
        let (clock, _) = crate::timing::recording_clock();
        bus.set_publication_clock(Arc::clone(&clock));
        let (sender, rx, _key) = SessionSender::observable("publication-requeue");
        bus.subscribe(
            &sender,
            spec("s", Scope::All, Mode::Realtime, Priority::Foreground),
        );
        bus.note_entity("owner");
        let due = bus.take_due();
        bus.subscriptions.lock().unwrap()[0].scope_epoch += 1;
        tokio::time::advance(Duration::from_millis(40)).await;
        assert_eq!(bus.deliver(due, Vec::new()), 0);
        assert!(!bus.subscriptions.lock().unwrap()[0].pending.is_empty());
        assert_eq!(clock.stats()["publication"]["push_pending"]["count"], 0);
        drop(rx);
        assert_eq!(bus.flush(), 0);
        assert_eq!(clock.stats()["publication"]["push_pending"]["count"], 0);
    }

    #[test]
    fn publication_push_records_only_nonempty_flushes() {
        let bus = ChangeBus::new(Duration::ZERO);
        let (clock, _) = crate::timing::recording_clock();
        bus.set_publication_clock(Arc::clone(&clock));
        assert_eq!(bus.flush(), 0);
        assert_eq!(clock.stats()["publication"]["push"]["count"], 0);
        let (sender, _rx, _key) = SessionSender::observable("publication-push");
        bus.subscribe(
            &sender,
            spec(
                "publication-push",
                Scope::All,
                Mode::Realtime,
                Priority::Foreground,
            ),
        );
        bus.note_entity("publication-owner");
        assert_eq!(bus.flush(), 1);
        assert_eq!(clock.stats()["publication"]["push"]["count"], 1);
        assert_eq!(bus.flush(), 0);
        assert_eq!(clock.stats()["publication"]["push"]["count"], 1);
    }

    #[test]
    fn review_550_source_to_all_drops_source_items() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, mut rx, key) = SessionSender::observable("review-550-all");
        let source = ProjectSourceScope::new("proj-1".into(), "source-2".into(), "/old".into());
        let held = SubscriptionSpec {
            kinds: [Kind::Files].into_iter().collect(),
            ..spec(
                "s-source",
                Scope::ProjectSource(source.clone()),
                Mode::Off,
                Priority::Foreground,
            )
        };
        bus.subscribe(&sender, held.clone());
        bus.note_files(source.entity_id(), &["old.txt".to_string()]);
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                scope: Scope::All,
                mode: Mode::Realtime,
                ..held
            },
        );
        bus.flush();
        let received = frames(drained(&mut rx, &key));
        assert!(
            received.is_empty(),
            "all scope received project source items: {received:?}"
        );
    }

    #[test]
    fn review_550_inflight_source_repoint_drops_old_frame() {
        let entered = Arc::new(std::sync::Barrier::new(2));
        let released = Arc::new(std::sync::Barrier::new(2));
        let lookup_entered = Arc::clone(&entered);
        let lookup_released = Arc::clone(&released);
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(move |requests| {
                let facts = vec![EntityFacts {
                    entity_id: requests[0].entity_id.clone(),
                    root_listing: Some(json!({"entries": [{"name": "old.txt"}]})),
                    ..EntityFacts::default()
                }];
                lookup_entered.wait();
                lookup_released.wait();
                facts
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("review-550");
        let at =
            |path: &str| ProjectSourceScope::new("proj-1".into(), "source-2".into(), path.into());
        let old = at("/old");
        let held = SubscriptionSpec {
            kinds: [Kind::Files].into_iter().collect(),
            ..spec(
                "s-source",
                Scope::ProjectSource(old.clone()),
                Mode::Realtime,
                Priority::Foreground,
            )
        };
        bus.subscribe(&sender, held.clone());
        bus.note_files(old.entity_id(), &["old.txt".to_string()]);
        let flushing = Arc::clone(&bus);
        let worker = std::thread::spawn(move || flushing.flush());
        entered.wait();
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                scope: Scope::ProjectSource(at("/new")),
                ..held
            },
        );
        released.wait();
        worker.join().unwrap();
        let received = frames(drained(&mut rx, &key));
        assert!(
            received.is_empty(),
            "old frame arrived after repoint: {received:?}"
        );
    }

    #[test]
    fn review_550_recreated_subscription_drops_old_frame() {
        let entered = Arc::new(std::sync::Barrier::new(2));
        let released = Arc::new(std::sync::Barrier::new(2));
        let lookup_entered = Arc::clone(&entered);
        let lookup_released = Arc::clone(&released);
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(move |requests| {
                let facts = vec![EntityFacts {
                    entity_id: requests[0].entity_id.clone(),
                    root_listing: Some(json!({"entries": [{"name": "old.txt"}]})),
                    ..EntityFacts::default()
                }];
                lookup_entered.wait();
                lookup_released.wait();
                facts
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("review-550");
        let at =
            |path: &str| ProjectSourceScope::new("proj-1".into(), "source-2".into(), path.into());
        let old = at("/old");
        let held = SubscriptionSpec {
            kinds: [Kind::Files].into_iter().collect(),
            ..spec(
                "s-source",
                Scope::ProjectSource(old.clone()),
                Mode::Realtime,
                Priority::Foreground,
            )
        };
        bus.subscribe(&sender, held.clone());
        bus.note_files(old.entity_id(), &["old.txt".to_string()]);
        let flushing = Arc::clone(&bus);
        let worker = std::thread::spawn(move || flushing.flush());
        entered.wait();
        bus.unsubscribe_one("review-550", "s-source");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                scope: Scope::ProjectSource(at("/new")),
                ..held
            },
        );
        released.wait();
        worker.join().unwrap();
        let received = frames(drained(&mut rx, &key));
        assert!(
            received.is_empty(),
            "old frame arrived after the id was recreated: {received:?}"
        );
    }

    /// Move a paused clock forward by `step` and let the flusher act on it.
    ///
    /// `advance` wakes the timers it passes; the yield is what gives the task
    /// they woke a turn to run before the assertion looks. Without it the test
    /// would race the scheduler instead of the clock — the same race, moved.
    async fn settle(step: Duration) {
        tokio::time::advance(step).await;
        tokio::task::yield_now().await;
    }

    /// Drain everything a subscriber was pushed, decrypted.
    fn drained(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        key: &str,
    ) -> Vec<Value> {
        let mut seen = Vec::new();
        while let Ok(message) = rx.try_recv() {
            let frame = SessionSender::decrypt_push(key, &message);
            assert_eq!(
                frame["bridge_epoch"],
                crate::bridge_epoch::current(),
                "subscription frames carry their sending bridge process epoch"
            );
            seen.push(frame);
        }
        seen
    }

    /// A subscription over one entity, all kinds, at a cadence.
    fn spec(id: &str, scope: Scope, mode: Mode, priority: Priority) -> SubscriptionSpec {
        SubscriptionSpec {
            id: id.to_string(),
            scope,
            kinds: KindSet::all(),
            mode,
            priority,
        }
    }

    /// Only the `changes` frames out of a push history.
    fn frames(pushes: Vec<Value>) -> Vec<Value> {
        pushes
            .into_iter()
            .filter(|push| push["type"] == CHANGES_EVENT)
            .collect()
    }

    /// A bus with a flusher, and one session subscribed to nothing yet.
    fn bench() -> (
        Arc<ChangeBus>,
        SessionSender,
        tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        String,
    ) {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, rx, key) = SessionSender::observable("s-1");
        ChangeBus::spawn_flusher(Arc::clone(&bus));
        (bus, sender, rx, key)
    }

    #[tokio::test(start_paused = true)]
    async fn comment_reads_push_one_patch_only_to_opted_in_subscribers() {
        let (bus, sender, mut rx, key) = bench();
        bus.subscribe(
            &sender,
            spec(
                "s-read",
                Scope::Entity("p".into()),
                Mode::Realtime,
                Priority::Foreground,
            ),
        );
        let mut legacy = spec(
            "old",
            Scope::Entity("p".into()),
            Mode::Realtime,
            Priority::Foreground,
        );
        legacy.kinds = [Kind::Tasks].into_iter().collect();
        bus.subscribe(&sender, legacy);
        let ids: Vec<_> = (0..200).map(|i| format!("tc-{i}")).collect();
        let batch = json!({"task_id":"t","reader":{"agent_id":"a","name":"Reader","read_at":"now"},"comment_ids":ids});
        bus.note_comment_reads("other", batch.clone());
        bus.note_comment_reads("p", batch.clone());
        settle(Duration::from_millis(30)).await;
        let sent = frames(drained(&mut rx, &key));
        assert_eq!(sent.len(), 1);
        assert_eq!(
            sent[0]["items"],
            json!([{"entity_id":"p","comment_reads":[batch]}])
        );
        for _ in 0..6 {
            bus.note_comment_reads("p", batch.clone());
        }
        settle(DEFAULT_COALESCE_WINDOW).await;
        let sent = frames(drained(&mut rx, &key));
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["items"][0]["tasks"]["truncated"], true);
        bus.note_tasks("p", &["new".into()]);
        bus.note_comment_reads("p", batch.clone());
        settle(DEFAULT_COALESCE_WINDOW).await;
        let sent = frames(drained(&mut rx, &key));
        assert_eq!(sent.len(), 2);
        for frame in sent {
            assert_eq!(frame["items"][0]["tasks"]["task_ids"], json!(["new"]));
            if frame["subscription_id"] == "s-read" {
                assert_eq!(frame["items"][0]["comment_reads"], json!([batch]));
            } else {
                assert!(frame["items"][0].get("comment_reads").is_none());
            }
        }
    }

    /// The realtime half of the spec's cadence check: a hundred notes are one
    /// item, delivered on the bus's own window.
    #[tokio::test(start_paused = true)]
    async fn a_realtime_subscription_hears_a_burst_as_one_item() {
        let (bus, sender, mut rx, key) = bench();
        bus.subscribe(
            &sender,
            spec(
                "s-focus",
                Scope::Entity("run-7".into()),
                Mode::Realtime,
                Priority::Foreground,
            ),
        );

        for _ in 0..100 {
            bus.note_kind("run-7", Kind::State);
        }
        settle(Duration::from_millis(30)).await;

        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-focus",
                "items": [{ "entity_id": "run-7", "state": {} }],
            })]
        );
    }

    /// The batch half: the same burst is one item on a subscription that
    /// asked for thirty seconds — pushed at once, because nothing has been
    /// pushed to it yet — and the storm that follows inside the cooldown it
    /// started is one more item at the cooldown's end. An entity whose git
    /// moved has a row that moved with it, so the item after the first
    /// carries `state` beside `git`.
    #[tokio::test(start_paused = true)]
    async fn a_batch_subscription_hears_the_same_burst_once_an_interval() {
        let (bus, sender, mut rx, key) = bench();
        bus.subscribe(
            &sender,
            spec(
                "s-bg",
                Scope::All,
                Mode::Batch(Duration::from_secs(30)),
                Priority::Background,
            ),
        );

        for _ in 0..100 {
            bus.note_kind("run-7", Kind::Git);
        }
        settle(Duration::from_millis(400)).await;
        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-bg",
                "items": [{ "entity_id": "run-7", "git": {} }],
            })],
            "a hundred notes, one item, on the leading edge"
        );

        for _ in 0..100 {
            bus.note_kind("run-7", Kind::Git);
            settle(Duration::from_millis(100)).await;
        }
        assert!(
            frames(drained(&mut rx, &key)).is_empty(),
            "ten seconds of notes, all inside the cooldown"
        );

        settle(Duration::from_secs(21)).await;
        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-bg",
                "items": [{ "entity_id": "run-7", "git": {}, "state": {} }],
            })],
            "a hundred more, one item, at the cooldown's end"
        );
    }

    /// The cooldown's leading edge: a batch subscription that has been quiet
    /// long past its interval owes nothing to a clock it already outlived, so
    /// the first note after the quiet goes out on the bus's own window rather
    /// than waiting out another interval.
    #[tokio::test(start_paused = true)]
    async fn a_batch_subscription_quiet_for_an_hour_pushes_the_next_note_at_once() {
        let (bus, sender, mut rx, key) = bench();
        bus.subscribe(
            &sender,
            spec(
                "s-bg",
                Scope::All,
                Mode::Batch(Duration::from_secs(30)),
                Priority::Background,
            ),
        );

        settle(Duration::from_secs(3600)).await;
        assert!(frames(drained(&mut rx, &key)).is_empty(), "nothing moved");

        bus.note_kind("run-7", Kind::Git);
        settle(DEFAULT_COALESCE_WINDOW).await;
        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-bg",
                "items": [{ "entity_id": "run-7", "git": {} }],
            })],
            "the first note after the quiet, on the coalesce window"
        );
    }

    /// The cooldown's trailing edge: what arrives inside the cooldown waits
    /// for the cooldown to end — measured from the push that started it, not
    /// from the note that is waiting it out.
    #[tokio::test(start_paused = true)]
    async fn a_note_inside_the_cooldown_goes_out_when_the_cooldown_ends() {
        let (bus, sender, mut rx, key) = bench();
        bus.subscribe(
            &sender,
            spec(
                "s-bg",
                Scope::All,
                Mode::Batch(Duration::from_secs(30)),
                Priority::Background,
            ),
        );
        settle(Duration::from_secs(3600)).await;

        bus.note_kind("run-7", Kind::Git);
        settle(DEFAULT_COALESCE_WINDOW).await;
        assert_eq!(frames(drained(&mut rx, &key)).len(), 1, "the leading edge");

        settle(Duration::from_secs(5)).await;
        bus.note_kind("run-9", Kind::Git);
        settle(Duration::from_secs(24)).await;
        assert!(
            frames(drained(&mut rx, &key)).is_empty(),
            "the cooldown the first push started has not ended"
        );

        settle(Duration::from_secs(2)).await;
        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-bg",
                // run-7's row rides this interval: its git went out on the
                // last one, and a row moves with its checkout.
                "items": [{ "entity_id": "run-7", "state": {} }, { "entity_id": "run-9", "git": {} }],
            })],
            "thirty seconds after the push, not thirty-five after the note"
        );
    }

    /// `off` keeps the subscription and keeps accumulating; the upsert that
    /// turns it back on has no gap in what it reports.
    #[tokio::test(start_paused = true)]
    async fn an_off_subscription_delivers_nothing_until_the_upsert() {
        let (bus, sender, mut rx, key) = bench();
        let off = spec(
            "s-idle",
            Scope::Entity("run-7".into()),
            Mode::Off,
            Priority::Background,
        );
        bus.subscribe(&sender, off.clone());

        bus.note_kind("run-7", Kind::Thread);
        settle(Duration::from_secs(5)).await;
        assert!(frames(drained(&mut rx, &key)).is_empty());

        bus.subscribe(
            &sender,
            SubscriptionSpec {
                mode: Mode::Batch(Duration::from_secs(1)),
                ..off
            },
        );
        settle(Duration::from_secs(2)).await;
        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-idle",
                "items": [{ "entity_id": "run-7", "thread": [] }],
            })],
            "the item it held through the off window"
        );
        assert_eq!(bus.list("s-1").len(), 1, "off never dropped it");
    }

    /// Two subscriptions due in the same turn: the foreground one is pushed
    /// first, whatever order they were made in.
    #[tokio::test(start_paused = true)]
    async fn a_foreground_flush_precedes_a_background_one_due_in_the_same_turn() {
        let (bus, sender, mut rx, key) = bench();
        bus.subscribe(
            &sender,
            spec("s-bg", Scope::All, Mode::Realtime, Priority::Background),
        );
        bus.subscribe(
            &sender,
            spec(
                "s-focus",
                Scope::Entity("run-7".into()),
                Mode::Realtime,
                Priority::Foreground,
            ),
        );

        bus.note_kind("run-7", Kind::State);
        settle(Duration::from_millis(30)).await;

        let sent = frames(drained(&mut rx, &key));
        let order: Vec<&str> = sent
            .iter()
            .map(|frame| frame["subscription_id"].as_str().unwrap())
            .collect();
        assert_eq!(order, vec!["s-focus", "s-bg"]);
    }

    /// The TTL refresh is the `git` kind arriving without a watcher: its
    /// `note_entity_settled` lands as a `git` item — and only that — on a
    /// subscription that asked for git, so a polled worktree feeds the same
    /// subscriptions a watched one does.
    #[test]
    fn the_ttl_refresh_feeds_a_git_subscription() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Git].into_iter().collect(),
                ..spec(
                    "s-git",
                    Scope::Entity("run-7".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );
        bus.note_entity_settled("run-7");
        bus.flush();
        let frames = frames(drained(&mut rx, &key));
        assert_eq!(frames.len(), 1, "{frames:?}");
        let item = &frames[0]["items"][0];
        assert_eq!(item["entity_id"], "run-7");
        assert!(item.get("git").is_some(), "{item:?}");
        assert!(item.get("state").is_none(), "{item:?}");
    }

    /// The settle floor under a realtime worktree item: an agent writing a
    /// file a second costs one item a second.
    #[tokio::test(start_paused = true)]
    async fn the_settle_window_floors_a_realtime_git_item() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            spec(
                "s-focus",
                Scope::Entity("run-7".into()),
                Mode::Realtime,
                Priority::Foreground,
            ),
        );

        bus.note_kind("run-7", Kind::Git);
        assert_eq!(bus.flush(), 1, "one frame");
        assert_eq!(frames(drained(&mut rx, &key)).len(), 1);

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_kind("run-7", Kind::Git);
        bus.flush();
        assert!(
            frames(drained(&mut rx, &key)).is_empty(),
            "inside the settle window"
        );

        settle(ENTITY_SETTLE_WINDOW).await;
        bus.flush();
        assert_eq!(frames(drained(&mut rx, &key)).len(), 1);
    }

    /// `state` and `thread` are never paced by the settle floor — only the
    /// worktree kinds are, and the rest of the item goes without them.
    #[tokio::test(start_paused = true)]
    async fn a_held_git_item_does_not_hold_its_own_state_back() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            spec(
                "s-focus",
                Scope::Entity("run-7".into()),
                Mode::Realtime,
                Priority::Foreground,
            ),
        );

        bus.note_kind("run-7", Kind::Git);
        bus.flush();
        drained(&mut rx, &key);

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_kind("run-7", Kind::Git);
        bus.note_kind("run-7", Kind::State);
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-focus",
                "items": [{ "entity_id": "run-7", "state": {} }],
            })],
            "the state half goes now, the git half waits"
        );
    }

    /// A `files` item names deduped paths, and stops naming them past the cap.
    #[test]
    fn a_files_item_dedupes_and_truncates() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            spec(
                "s-focus",
                Scope::Entity("run-7".into()),
                Mode::Realtime,
                Priority::Foreground,
            ),
        );

        bus.note_files("run-7", &["src/lib.rs".into(), "src/lib.rs".into()]);
        bus.flush();
        let sent = frames(drained(&mut rx, &key));
        assert_eq!(
            sent[0]["items"][0]["files"],
            json!({ "paths": ["src/lib.rs"], "truncated": false })
        );

        let many: Vec<String> = (0..FILES_PER_FLUSH + 5).map(|n| format!("f{n}")).collect();
        bus.note_files("run-7", &many);
        let item = &bus.subscriptions.lock().unwrap()[0].pending["run-7"];
        assert_eq!(item.files.names.len(), FILES_PER_FLUSH);
        assert!(item.files.truncated, "past the cap the list means refetch");
    }

    /// The board item carries the revision a client compares against, and
    /// every `note_board` bumps it.
    #[test]
    fn the_board_item_carries_the_revision() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::State].into_iter().collect(),
                ..spec(
                    "s-board",
                    Scope::Board,
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );

        bus.note_board();
        bus.note_board();
        bus.flush();

        assert_eq!(bus.board_revision(), 2);
        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-board",
                "items": [{ "entity_id": "board", "state": { "revision": 2 } }],
            })]
        );
    }

    /// A subscription hears its own scope and its own kinds, and nothing else.
    #[test]
    fn a_subscription_hears_only_what_it_asked_for() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Git].into_iter().collect(),
                ..spec(
                    "s-git",
                    Scope::Entity("run-7".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );

        bus.note_kind("run-7", Kind::Thread);
        bus.note_kind("run-8", Kind::Git);
        bus.note_board();
        bus.flush();

        assert!(
            frames(drained(&mut rx, &key)).is_empty(),
            "another entity, another kind, and the feed are all out of scope"
        );
    }

    /// Per-subscription coalescing has its own cap, and past it the
    /// subscription stands as one bare board item until it is flushed.
    #[test]
    fn a_subscription_past_the_cap_collapses_to_a_board_item() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            spec("s-all", Scope::All, Mode::Realtime, Priority::Background),
        );

        for n in 0..(PENDING_KEY_CAP + 50) {
            bus.note_kind(&format!("run-{n}"), Kind::State);
        }
        bus.flush();

        let sent = frames(drained(&mut rx, &key));
        assert_eq!(sent[0]["items"].as_array().unwrap().len(), 1);
        assert_eq!(sent[0]["items"][0]["entity_id"], "board");
    }

    /// What the watcher asks for: every worktree a live subscription covers
    /// with a worktree kind, with `all` resolved against the board's list.
    #[test]
    fn covered_worktrees_resolves_all_against_the_board() {
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(|| vec!["run-1".to_string(), "run-2".to_string()]),
            Arc::new(|_| Vec::new()),
        );
        let (sender, _rx, _key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::State].into_iter().collect(),
                ..spec(
                    "s-state",
                    Scope::Entity("run-9".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );
        assert!(
            bus.covered_worktrees().is_empty(),
            "a state-only subscription is no reason to watch a checkout"
        );

        bus.subscribe(
            &sender,
            spec(
                "s-focus",
                Scope::Entity("run-7".into()),
                Mode::Realtime,
                Priority::Foreground,
            ),
        );
        bus.subscribe(
            &sender,
            spec(
                "s-bg",
                Scope::All,
                Mode::Batch(Duration::from_secs(30)),
                Priority::Background,
            ),
        );
        assert_eq!(
            bus.covered_worktrees(),
            ["run-1", "run-2", "run-7"]
                .into_iter()
                .map(String::from)
                .collect()
        );
    }

    /// A worktree with no watcher answers `polled`, and its subscription is
    /// still served — from the TTL refresh's own notes.
    #[test]
    fn a_worktree_without_a_watcher_answers_polled() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, _rx, _key) = SessionSender::observable("s-1");
        let sub = spec(
            "s-focus",
            Scope::Entity("run-7".into()),
            Mode::Realtime,
            Priority::Foreground,
        );

        bus.mark_polled("run-7");
        assert_eq!(
            bus.subscribe(&sender, sub.clone()),
            SubscribeOutcome {
                watch: WatchState::Polled
            }
        );
        bus.clear_polled("run-7");
        assert_eq!(
            bus.subscribe(&sender, sub),
            SubscribeOutcome {
                watch: WatchState::Live
            }
        );
    }

    /// What a session holds, and `changes.unsubscribe`, per session.
    #[test]
    fn a_session_lists_and_drops_its_own_subscriptions() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (mine, _rx, _key) = SessionSender::observable("s-1");
        let (theirs, _rx2, _key2) = SessionSender::observable("s-2");
        let focus = spec(
            "s-focus",
            Scope::Entity("run-7".into()),
            Mode::Realtime,
            Priority::Foreground,
        );
        bus.subscribe(&mine, focus.clone());
        bus.subscribe(
            &mine,
            spec("s-bg", Scope::All, Mode::Off, Priority::Background),
        );
        bus.subscribe(&theirs, focus);

        assert_eq!(
            bus.list("s-1")
                .iter()
                .map(|sub| sub.id.clone())
                .collect::<Vec<_>>(),
            vec!["s-focus", "s-bg"]
        );

        bus.unsubscribe_one("s-1", "s-bg");
        assert_eq!(bus.list("s-1").len(), 1);
        bus.unsubscribe("s-1");
        assert!(bus.list("s-1").is_empty());
        assert_eq!(bus.list("s-2").len(), 1, "another session is untouched");
    }

    /// An upsert replaces the spec and keeps one subscription, which is how a
    /// client changes cadence.
    #[test]
    fn an_upsert_replaces_the_spec_in_place() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, _rx, _key) = SessionSender::observable("s-1");
        let focus = spec(
            "s-focus",
            Scope::Entity("run-7".into()),
            Mode::Realtime,
            Priority::Foreground,
        );
        bus.subscribe(&sender, focus.clone());
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                mode: Mode::Batch(Duration::from_secs(30)),
                ..focus
            },
        );

        let listed = bus.list("s-1");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].mode, Mode::Batch(Duration::from_secs(30)));
    }

    /// A push that fails takes every subscription of that session with it.
    #[test]
    fn a_dead_session_loses_every_subscription() {
        let bus = ChangeBus::new(DEFAULT_COALESCE_WINDOW);
        let (sender, rx, _key) = SessionSender::observable("s-gone");
        bus.subscribe(
            &sender,
            spec("s-all", Scope::All, Mode::Realtime, Priority::Foreground),
        );
        drop(rx);

        bus.note_kind("run-7", Kind::State);
        bus.flush();

        assert!(bus.list("s-gone").is_empty());
    }

    /// What the flush looks up off the app lock ends up on the item: the
    /// status key a client compares against, HEAD, and each conversation's
    /// tail.
    #[test]
    fn the_facts_source_fills_the_keys_a_client_compares() {
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(|requests: &[FactsRequest]| {
                requests
                    .iter()
                    .map(|request| EntityFacts {
                        entity_id: request.entity_id.clone(),
                        status_key: request.git.then(|| "9f3c1a0b7e2d4c55".to_string()),
                        head: request.git.then(|| "a1b2c3d".to_string()),
                        threads: vec![ThreadTip {
                            agent_id: "agent-3".into(),
                            last_sequence: 412,
                            ..ThreadTip::default()
                        }],
                        ..EntityFacts::default()
                    })
                    .collect()
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            spec(
                "s-focus",
                Scope::Entity("run-7".into()),
                Mode::Realtime,
                Priority::Foreground,
            ),
        );

        bus.note_kind("run-7", Kind::Git);
        bus.note_kind("run-7", Kind::Thread);
        bus.flush();

        let sent = frames(drained(&mut rx, &key));
        assert_eq!(
            sent[0]["items"][0],
            json!({
                "entity_id": "run-7",
                "thread": [{
                    "agent_id": "agent-3",
                    "last_sequence": 412,
                    "items": [],
                    "since_sequence": null,
                }],
                "git": { "status_key": "9f3c1a0b7e2d4c55", "head": "a1b2c3d" },
            })
        );
    }

    /// The spec as the wire spells it, both ways.
    /// A kind this bridge does not know refuses the WHOLE subscription — it is
    /// not dropped and the rest served.
    ///
    /// `KindSet` is a transparent `BTreeSet<Kind>`, so an unknown variant fails
    /// the set, which fails the spec, which is `invalid_params` for the call.
    /// That is the opposite of how the v1 facade treats an unknown FIELD, which
    /// it drops silently — and the difference matters to a client: asking an
    /// older bridge for a newer kind costs it the whole subscription, including
    /// the kinds it does understand. A client should ask for what the greeting
    /// advertises rather than for what it hopes is there.
    #[test]
    fn a_kind_this_bridge_does_not_know_refuses_the_whole_subscription() {
        let refused: Result<SubscriptionSpec, _> = serde_json::from_value(json!({
            "subscription_id": "s-inbox",
            "scope": { "kind": "entity", "id": "proj-1" },
            "kinds": ["state", "thread", "sandwiches"],
        }));
        let refused = refused.expect_err("a kind that names nothing");
        assert!(
            refused.to_string().contains("sandwiches"),
            "the refusal names the kind it did not know: {refused}"
        );

        // And the type's refusal survives the facade: `api::v1::parse_params`
        // rewrites only the missing-field case and passes everything else
        // through, naming the unknown kind AND the ones this bridge serves.
        // `changes.subscribe` itself reads its kinds as `KindNames` first, so
        // its refusal names EVERY unknown kind in `details.kinds` and a client
        // drops them and re-subscribes with the rest (api/v1/changes.rs).
        let wire = crate::api::v1::parse_params::<SubscriptionSpec>(&json!({
            "subscription_id": "s-inbox",
            "scope": { "kind": "entity", "id": "proj-1" },
            "kinds": ["state", "thread", "sandwiches"],
        }))
        .expect_err("the facade refuses it too");
        assert_eq!(wire.code(), "invalid_params");
        assert!(wire.message().contains("sandwiches"), "{}", wire.message());
        for served in Kind::ALL {
            assert!(
                wire.message().contains(served.as_str()),
                "the refusal lists {}, which this bridge does serve: {}",
                served.as_str(),
                wire.message()
            );
        }

        // And the kinds it DOES know still parse beside each other, so the
        // refusal above is about the unknown one and not about the list.
        let accepted: SubscriptionSpec = serde_json::from_value(json!({
            "subscription_id": "s-inbox",
            "scope": { "kind": "entity", "id": "proj-1" },
            "kinds": ["state", "thread", "tasks"],
        }))
        .expect("every kind this bridge advertises");
        assert!(accepted.kinds.contains(Kind::Tasks));
    }

    #[test]
    fn a_subscription_spec_round_trips_through_the_wire_form() {
        let wire = json!({
            "subscription_id": "s-focus",
            "scope": { "kind": "entity", "id": "run-7" },
            "kinds": ["state", "thread", "git", "files", "terminals", "tasks"],
            "mode": "realtime",
            "priority": "foreground",
        });
        let parsed: SubscriptionSpec = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(parsed.scope, Scope::Entity("run-7".into()));
        assert_eq!(
            parsed.kinds,
            [
                Kind::State,
                Kind::Thread,
                Kind::Git,
                Kind::Files,
                Kind::Terminals,
                Kind::Tasks
            ]
            .into_iter()
            .collect()
        );
        assert_eq!(serde_json::to_value(&parsed).unwrap(), wire);
    }

    #[test]
    fn file_hint_subscriptions_round_trip_alone_and_beside_legacy_files() {
        for kinds in [vec!["files.hints"], vec!["files", "files.hints"]] {
            let wire = json!({
                "subscription_id": "synthetic-files-roundtrip",
                "scope": { "kind": "entity", "id": "synthetic-run" },
                "kinds": kinds,
                "mode": "realtime",
                "priority": "foreground",
            });
            let parsed: SubscriptionSpec = serde_json::from_value(wire.clone()).unwrap();
            assert!(parsed.kinds.contains(Kind::FilesHints));
            assert_eq!(serde_json::to_value(&parsed).unwrap(), wire);
        }
    }

    /// The defaults and the clamp: a mode is realtime and a priority is
    /// foreground unless the client says otherwise, and a batch interval
    /// outside the advertised range is clamped, never refused.
    #[test]
    fn a_batch_interval_is_clamped_to_the_advertised_range() {
        let parse = |mode: Value| -> SubscriptionSpec {
            serde_json::from_value(json!({
                "subscription_id": "s",
                "scope": { "kind": "all" },
                "kinds": ["git"],
                "mode": mode,
            }))
            .unwrap()
        };
        assert_eq!(
            parse(json!({ "batch_ms": 5 })).mode,
            Mode::Batch(Duration::from_millis(MIN_BATCH_MS))
        );
        assert_eq!(
            parse(json!({ "batch_ms": 9_999_999 })).mode,
            Mode::Batch(Duration::from_millis(MAX_BATCH_MS))
        );
        assert_eq!(parse(json!("off")).mode, Mode::Off);
        assert_eq!(
            parse(json!({ "batch_ms": 30_000 })).priority,
            Priority::Foreground
        );
    }

    /// An unknown scope or mode is refused by name rather than silently
    /// meaning something else.
    #[test]
    fn an_unknown_scope_or_mode_is_named_in_the_refusal() {
        let scope: Result<Scope, _> = serde_json::from_value(json!({ "kind": "galaxy" }));
        assert!(scope
            .unwrap_err()
            .to_string()
            .contains("unknown scope kind"));
        let missing: Result<Scope, _> = serde_json::from_value(json!({ "kind": "entity" }));
        assert!(missing
            .unwrap_err()
            .to_string()
            .contains("missing required param: scope.id"));
        let mode: Result<Mode, _> = serde_json::from_value(json!("hourly"));
        assert!(mode.unwrap_err().to_string().contains("unknown mode"));
    }

    /// A `terminals` item carries the tab list the facts source read, so a
    /// client repaints its tab row off the push rather than calling
    /// `term.list` behind it.
    #[test]
    fn a_terminals_item_carries_the_tab_list() {
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(|requests: &[FactsRequest]| {
                requests
                    .iter()
                    .map(|request| EntityFacts {
                        entity_id: request.entity_id.clone(),
                        terminals: request
                            .terminals
                            .then(|| json!({ "tabs": [{ "term_id": "term-1", "kind": "shell" }] })),
                        ..EntityFacts::default()
                    })
                    .collect()
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Terminals].into_iter().collect(),
                ..spec(
                    "s-tabs",
                    Scope::Entity("run-7".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );

        bus.note_kind("run-7", Kind::Terminals);
        bus.flush();

        let sent = frames(drained(&mut rx, &key));
        assert_eq!(
            sent[0]["items"][0],
            json!({
                "entity_id": "run-7",
                "terminals": { "tabs": [{ "term_id": "term-1", "kind": "shell" }] },
            })
        );
    }

    /// The new kind is one of the five the wire names, and it is not a
    /// worktree kind: a tab list is not something a filesystem watcher sees,
    /// and the settle floor under the git surfaces has nothing to say about
    /// it.
    #[test]
    fn terminals_is_a_kind_the_wire_names_and_no_watcher_serves() {
        assert!(Kind::ALL.contains(&Kind::Terminals));
        assert_eq!(Kind::Terminals.as_str(), "terminals");
        assert!(!Kind::Terminals.is_worktree());
        let parsed: KindSet = serde_json::from_value(json!(["terminals"])).unwrap();
        assert!(parsed.contains(Kind::Terminals));
        assert!(!parsed.needs_worktree());
    }

    #[test]
    fn thread_push_uses_a_tip_instead_of_publishing_a_dismissed_message() {
        let message = json!({ "type": "message", "data": { "sequence": 10, "body": "next" } });
        let facts = EntityFacts {
            threads: vec![ThreadTip {
                agent_id: "agent".into(),
                since_sequence: Some(7),
                last_sequence: 10,
                items: vec![
                    json!({ "type": "message", "data": { "sequence": 8, "updated_sequence": 9, "delivery_status": "dismissed", "body": "" } }),
                    message.clone(),
                ],
                ..ThreadTip::default()
            }],
            ..EntityFacts::default()
        };
        let affected = thread_payload(Some(&facts), &[("agent".into(), 8)]);
        assert_eq!(affected[0]["items"], json!([]));
        assert!(affected[0]["since_sequence"].is_null());
        assert_eq!(affected[0]["last_sequence"], 10);
        let current = thread_payload(Some(&facts), &[("agent".into(), 9)]);
        assert_eq!(current[0]["items"], json!([message]));
        assert_eq!(current[0]["since_sequence"], 9);
    }

    /// A conversation's items ride the push. The first flush an agent appears
    /// in carries the tip alone — the client's own sync has just read that
    /// conversation — and every flush after it carries what was said since
    /// the last one this subscription sent.
    #[tokio::test(start_paused = true)]
    async fn a_thread_item_carries_what_was_said_since_the_last_flush() {
        /// The cursors each lookup was asked with, flush by flush.
        type Asked = Arc<Mutex<Vec<Vec<(String, u64)>>>>;
        let seen: Asked = Arc::new(Mutex::new(Vec::new()));
        let recorder = Arc::clone(&seen);
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(move |requests: &[FactsRequest]| {
                recorder
                    .lock()
                    .unwrap()
                    .push(requests[0].thread_after.clone());
                let since = requests[0]
                    .thread_after
                    .iter()
                    .find(|(agent, _)| agent == "a1")
                    .map(|(_, sequence)| *sequence);
                let items = match since {
                    Some(since) => ((since + 1)..=812)
                        .map(|n| json!({ "type": "message", "data": { "sequence": n } }))
                        .collect(),
                    None => Vec::new(),
                };
                vec![EntityFacts {
                    entity_id: requests[0].entity_id.clone(),
                    threads: vec![ThreadTip {
                        agent_id: "a1".into(),
                        last_sequence: 812,
                        items,
                        since_sequence: since,
                        ..ThreadTip::default()
                    }],
                    ..EntityFacts::default()
                }]
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Thread].into_iter().collect(),
                ..spec(
                    "s-thread",
                    Scope::Entity("run-7".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );

        bus.note_kind("run-7", Kind::Thread);
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["thread"],
            json!([{
                "agent_id": "a1",
                "last_sequence": 812,
                "items": [],
                "since_sequence": null,
            }]),
            "the first flush says where the conversation stands, nothing more"
        );

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_kind("run-7", Kind::Thread);
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["thread"][0]["since_sequence"],
            json!(812),
            "the second asks for what was said after the tip the first sent"
        );
        assert_eq!(
            seen.lock().unwrap().clone(),
            vec![Vec::new(), vec![("a1".to_string(), 812)]]
        );
    }

    /// Every entity a lookup was asked about, and the cursors it was asked
    /// with — what the cursor-table tests read back.
    type AskedCursors = Arc<Mutex<Vec<(String, Vec<(String, u64)>)>>>;

    /// One conversation per entity — `run-7` holds `a7` — standing at
    /// sequence 5, echoing back the cursor it was asked with and recording
    /// it.
    fn thread_cursor_source(seen: AskedCursors) -> FactsSource {
        Arc::new(move |requests: &[FactsRequest]| {
            requests
                .iter()
                .map(|request| {
                    seen.lock()
                        .unwrap()
                        .push((request.entity_id.clone(), request.thread_after.clone()));
                    let agent = request.entity_id.replace("run-", "a");
                    let since = request
                        .thread_after
                        .iter()
                        .find(|(id, _)| *id == agent)
                        .map(|(_, sequence)| *sequence);
                    EntityFacts {
                        entity_id: request.entity_id.clone(),
                        threads: vec![ThreadTip {
                            agent_id: agent,
                            last_sequence: 5,
                            items: Vec::new(),
                            since_sequence: since,
                            ..ThreadTip::default()
                        }],
                        ..EntityFacts::default()
                    }
                })
                .collect()
        })
    }

    /// One entity's `thread` item out of a frame history.
    fn thread_of(sent: &[Value], entity_id: &str) -> Value {
        sent.iter()
            .flat_map(|frame| frame["items"].as_array().cloned().unwrap_or_default())
            .find(|item| item["entity_id"] == entity_id)
            .map(|item| item["thread"].clone())
            .unwrap_or_else(|| panic!("no item for {entity_id}: {sent:?}"))
    }

    /// A lookup is asked what ONE entity's conversations have already been
    /// sent, not every cursor the subscription holds. An inbox subscription
    /// covers every entity on the device, and handing all of their cursors
    /// to each entity's lookup makes a flush cost the whole device.
    #[tokio::test(start_paused = true)]
    async fn a_lookup_is_asked_only_for_the_conversations_of_the_entity_it_names() {
        let seen: AskedCursors = Arc::new(Mutex::new(Vec::new()));
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(|| vec!["run-7".into(), "run-8".into()]),
            thread_cursor_source(Arc::clone(&seen)),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Thread].into_iter().collect(),
                ..spec("s-inbox", Scope::All, Mode::Realtime, Priority::Foreground)
            },
        );

        bus.note_kind("run-7", Kind::Thread);
        bus.note_kind("run-8", Kind::Thread);
        bus.flush();
        drained(&mut rx, &key);
        settle(DEFAULT_COALESCE_WINDOW).await;
        seen.lock().unwrap().clear();

        bus.note_kind("run-7", Kind::Thread);
        bus.note_kind("run-8", Kind::Thread);
        bus.flush();
        drained(&mut rx, &key);

        assert_eq!(
            seen.lock().unwrap().clone(),
            vec![
                ("run-7".to_string(), vec![("a7".to_string(), 5)]),
                ("run-8".to_string(), vec![("a8".to_string(), 5)]),
            ]
        );
    }

    /// A cursor leaves with the entity it belonged to. A run that finished
    /// or was deleted is named in the board item's `removed`, the client
    /// drops its conversation, and the bridge drops what it remembered
    /// having sent for it.
    #[tokio::test(start_paused = true)]
    async fn a_cursor_leaves_with_the_entity_that_left_the_board() {
        let listed: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(vec!["run-7".into()]));
        let board = Arc::clone(&listed);
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(move || board.lock().unwrap().clone()),
            thread_cursor_source(Arc::new(Mutex::new(Vec::new()))),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::State, Kind::Thread].into_iter().collect(),
                ..spec("s-inbox", Scope::All, Mode::Realtime, Priority::Foreground)
            },
        );

        bus.note_board();
        bus.note_kind("run-7", Kind::Thread);
        bus.flush();
        drained(&mut rx, &key);

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_kind("run-7", Kind::Thread);
        bus.flush();
        let held = frames(drained(&mut rx, &key));
        assert_eq!(
            thread_of(&held, "run-7")[0]["since_sequence"],
            json!(5),
            "the cursor is held while the run is on the board: {held:?}"
        );

        settle(DEFAULT_COALESCE_WINDOW).await;
        listed.lock().unwrap().clear();
        bus.note_board();
        bus.flush();
        let left = frames(drained(&mut rx, &key));
        assert_eq!(
            left[0]["items"][0]["state"]["removed"],
            json!(["run-7"]),
            "{left:?}"
        );

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_kind("run-7", Kind::Thread);
        bus.flush();
        let again = frames(drained(&mut rx, &key));
        assert_eq!(
            thread_of(&again, "run-7")[0]["since_sequence"],
            Value::Null,
            "the cursor left with the run: {again:?}"
        );
    }

    /// The cursor table is bounded whatever the board does. Past
    /// [`THREAD_CURSOR_ENTITIES`] the coldest entity is dropped, and the
    /// next item for it is the tip alone — the client pages forward once
    /// rather than the bridge growing a cursor per entity it has ever seen.
    #[tokio::test(start_paused = true)]
    async fn the_cursor_table_drops_the_coldest_entity_past_its_cap() {
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            thread_cursor_source(Arc::new(Mutex::new(Vec::new()))),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Thread].into_iter().collect(),
                ..spec("s-inbox", Scope::All, Mode::Realtime, Priority::Foreground)
            },
        );

        bus.note_kind("run-0", Kind::Thread);
        bus.flush();
        drained(&mut rx, &key);

        settle(DEFAULT_COALESCE_WINDOW).await;
        for n in 1..=THREAD_CURSOR_ENTITIES {
            bus.note_kind(&format!("run-{n}"), Kind::Thread);
        }
        bus.flush();
        drained(&mut rx, &key);

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_kind("run-0", Kind::Thread);
        bus.note_kind("run-1", Kind::Thread);
        bus.flush();
        let sent = frames(drained(&mut rx, &key));
        assert_eq!(
            thread_of(&sent, "run-1")[0]["since_sequence"],
            json!(5),
            "the warm entity kept its cursor: {sent:?}"
        );
        assert_eq!(
            thread_of(&sent, "run-0")[0]["since_sequence"],
            Value::Null,
            "the coldest one was dropped to keep the table bounded: {sent:?}"
        );
    }

    /// Two subscriptions over the same conversation hold their own cursors:
    /// one that has heard nothing is not caught up by the other's flush.
    #[tokio::test(start_paused = true)]
    async fn each_subscription_carries_its_own_thread_cursor() {
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(|requests: &[FactsRequest]| {
                vec![EntityFacts {
                    entity_id: requests[0].entity_id.clone(),
                    threads: vec![ThreadTip {
                        agent_id: "a1".into(),
                        last_sequence: 5,
                        items: Vec::new(),
                        since_sequence: requests[0]
                            .thread_after
                            .iter()
                            .find(|(agent, _)| agent == "a1")
                            .map(|(_, sequence)| *sequence),
                        ..ThreadTip::default()
                    }],
                    ..EntityFacts::default()
                }]
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        let thread_spec = |id: &str| SubscriptionSpec {
            kinds: [Kind::Thread].into_iter().collect(),
            ..spec(
                id,
                Scope::Entity("run-7".into()),
                Mode::Realtime,
                Priority::Foreground,
            )
        };
        bus.subscribe(&sender, thread_spec("s-first"));
        bus.note_kind("run-7", Kind::Thread);
        bus.flush();
        drained(&mut rx, &key);

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.subscribe(&sender, thread_spec("s-second"));
        bus.note_kind("run-7", Kind::Thread);
        bus.flush();

        let sent = frames(drained(&mut rx, &key));
        let cursor = |id: &str| {
            sent.iter()
                .find(|frame| frame["subscription_id"] == id)
                .map(|frame| frame["items"][0]["thread"][0]["since_sequence"].clone())
                .unwrap_or_else(|| panic!("no frame for {id}: {sent:?}"))
        };
        assert_eq!(cursor("s-first"), json!(5), "it heard the tip already");
        assert_eq!(cursor("s-second"), json!(null), "this one never has");
    }

    /// A `git` item carries the surfaces themselves — the status shape, the
    /// latest commits, what is unpublished, and the working tree's diff —
    /// so a client writes them into its cache and calls nothing back.
    #[test]
    fn a_git_item_carries_the_shapes_a_client_would_have_asked_for() {
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(|requests: &[FactsRequest]| {
                vec![EntityFacts {
                    entity_id: requests[0].entity_id.clone(),
                    status_key: Some("9f3c1a0b7e2d4c55".into()),
                    head: Some("a1b2c3d".into()),
                    status: Some(json!({ "branch": "build/x", "files": [] })),
                    log: Some(json!({ "commits": [{ "hash": "a1b2c3d" }], "newest": "a1b2c3d" })),
                    unpushed: Some(json!({
                        "base": { "kind": "push_target", "label": "origin/build/x" },
                        "commits": [{ "hash": "a1b2c3d", "subject": "do it" }],
                        "diff_key": "77aa11bb",
                    })),
                    diff: Some(json!({ "stat": {}, "files": [], "patch": "" })),
                    diff_bytes: Some(41),
                    ..EntityFacts::default()
                }]
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Git].into_iter().collect(),
                ..spec(
                    "s-git",
                    Scope::Entity("run-7".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );

        bus.note_kind("run-7", Kind::Git);
        bus.flush();

        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0],
            json!({
                "entity_id": "run-7",
                "git": {
                    "status_key": "9f3c1a0b7e2d4c55",
                    "head": "a1b2c3d",
                    "status": { "branch": "build/x", "files": [] },
                    "log": { "commits": [{ "hash": "a1b2c3d" }], "newest": "a1b2c3d" },
                    "unpushed": {
                        "base": { "kind": "push_target", "label": "origin/build/x" },
                        "commits": [{ "hash": "a1b2c3d", "subject": "do it" }],
                        "diff_key": "77aa11bb",
                    },
                    // The body is never pushed, however small: the item says
                    // the diff moved and how big it is, and the surface that
                    // shows one asks for it.
                    "diff": Value::Null,
                    "diff_bytes": 41,
                },
            })
        );
    }

    /// A working tree past the cap reads exactly like every other one now —
    /// the size, and no body — which is the shape this client has always
    /// known how to answer.
    #[test]
    fn a_git_item_past_the_diff_cap_carries_the_size_and_no_diff() {
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(|requests: &[FactsRequest]| {
                vec![EntityFacts {
                    entity_id: requests[0].entity_id.clone(),
                    diff: None,
                    diff_bytes: Some(WORKING_TREE_DIFF_MAX_BYTES as u64 + 1),
                    ..EntityFacts::default()
                }]
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Git].into_iter().collect(),
                ..spec(
                    "s-git",
                    Scope::Entity("run-7".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );

        bus.note_kind("run-7", Kind::Git);
        bus.flush();

        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["git"],
            json!({
                "diff": null,
                "diff_bytes": WORKING_TREE_DIFF_MAX_BYTES + 1,
            })
        );
    }

    /// A `files` item carries the root listing beside the paths that moved:
    /// the client repaints the file tree's top level off the push, and
    /// re-lists only the deeper directories it is holding open.
    #[test]
    fn a_files_item_carries_the_root_listing() {
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(|requests: &[FactsRequest]| {
                vec![EntityFacts {
                    entity_id: requests[0].entity_id.clone(),
                    root_listing: requests[0].files.then(
                        || json!({ "path": "", "entries": [{ "name": "src", "kind": "dir" }] }),
                    ),
                    ..EntityFacts::default()
                }]
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::Files].into_iter().collect(),
                ..spec(
                    "s-files",
                    Scope::Entity("run-7".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );

        bus.note_files("run-7", &["src/lib.rs".to_string()]);
        bus.flush();

        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["files"],
            json!({
                "paths": ["src/lib.rs"],
                "truncated": false,
                "root": { "path": "", "entries": [{ "name": "src", "kind": "dir" }] },
            })
        );
    }

    fn files_hint_subscription(id: &str) -> SubscriptionSpec {
        serde_json::from_value(json!({
            "subscription_id":id,"scope":{"kind":"entity","id":"run-7"},
            "kinds":["files.hints"],"mode":"realtime","priority":"foreground"
        }))
        .expect("files.hints is independently negotiated")
    }

    #[test]
    fn files_hints_do_not_scan_or_publish_a_root_directory() {
        let root_reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = Arc::clone(&root_reads);
        let bus = ChangeBus::with_sources(
            Duration::ZERO,
            Arc::new(Vec::new),
            Arc::new(move |requests: &[FactsRequest]| {
                observed.fetch_add(
                    requests.iter().filter(|request| request.files).count(),
                    Ordering::Relaxed,
                );
                Vec::new()
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("synthetic-files-hints");
        bus.subscribe(&sender, files_hint_subscription("hints-only"));
        assert!(
            bus.covered_worktrees().contains("run-7"),
            "hint readers retain filesystem observation"
        );
        bus.note_files("run-7", &["src/a.rs".into(), "src/a.rs".into()]);
        bus.flush();
        let messages = frames(drained(&mut rx, &key));
        assert_eq!(messages.len(), 1);
        assert_eq!(
            messages[0]["items"][0]["files"],
            json!({"paths":["src/a.rs"],"truncated":false})
        );
        assert_eq!(root_reads.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn files_hints_stay_root_free_when_a_legacy_subscriber_needs_the_same_root() {
        let root_reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = Arc::clone(&root_reads);
        let root = json!({"path":"","entries":[{"name":"synthetic.txt","kind":"file","size":1}]});
        let source_root = root.clone();
        let bus = ChangeBus::with_sources(
            Duration::ZERO,
            Arc::new(Vec::new),
            Arc::new(move |requests: &[FactsRequest]| {
                requests
                    .iter()
                    .map(|request| {
                        if request.files {
                            observed.fetch_add(1, Ordering::Relaxed);
                        }
                        EntityFacts {
                            entity_id: request.entity_id.clone(),
                            root_listing: request.files.then(|| source_root.clone()),
                            ..EntityFacts::default()
                        }
                    })
                    .collect()
            }),
        );
        let (hint, mut hint_rx, hint_key) = SessionSender::observable("synthetic-hints");
        let (legacy, mut legacy_rx, legacy_key) = SessionSender::observable("synthetic-legacy");
        bus.subscribe(&hint, files_hint_subscription("hints"));
        bus.subscribe(
            &legacy,
            SubscriptionSpec {
                kinds: [Kind::Files].into_iter().collect(),
                ..spec(
                    "legacy",
                    Scope::Entity("run-7".into()),
                    Mode::Realtime,
                    Priority::Foreground,
                )
            },
        );
        bus.note_files("run-7", &["a.txt".into()]);
        bus.flush();
        assert_eq!(
            root_reads.load(Ordering::Relaxed),
            1,
            "one legacy lookup serves the union"
        );
        assert_eq!(
            frames(drained(&mut hint_rx, &hint_key))[0]["items"][0]["files"],
            json!({"paths":["a.txt"],"truncated":false})
        );
        assert_eq!(
            frames(drained(&mut legacy_rx, &legacy_key))[0]["items"][0]["files"],
            json!({"paths":["a.txt"],"truncated":false,"root":root})
        );
    }

    #[tokio::test(start_paused = true)]
    async fn files_hints_bound_names_and_never_publish_foreign_paths() {
        let bus = ChangeBus::new(Duration::ZERO);
        let (sender, mut rx, key) = SessionSender::observable("synthetic-confined-hints");
        bus.subscribe(&sender, files_hint_subscription("hints"));
        bus.note_files(
            "run-7",
            &[
                "../foreign".into(),
                "/absolute".into(),
                "src/good.rs".into(),
                "x".repeat(4097),
            ],
        );
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["files"],
            json!({"paths":["src/good.rs"],"truncated":true})
        );
        let paths = (0..FILES_PER_FLUSH + 1)
            .map(|index| format!("entry-{index}"))
            .collect::<Vec<_>>();
        tokio::time::advance(ENTITY_SETTLE_WINDOW).await;
        bus.note_files("run-7", &paths);
        bus.flush();
        let messages = frames(drained(&mut rx, &key));
        let files = &messages[0]["items"][0]["files"];
        assert_eq!(files["paths"].as_array().unwrap().len(), FILES_PER_FLUSH);
        assert_eq!(files["truncated"], true);
        assert!(files.get("root").is_none());
    }

    #[test]
    fn files_hints_receive_unknown_path_observation_repairs_as_truncated_invalidations() {
        let bus = ChangeBus::new(Duration::ZERO);
        let (sender, mut rx, key) = SessionSender::observable("synthetic-observation-hints");
        bus.subscribe(&sender, files_hint_subscription("hints"));
        bus.note_kind("run-7", Kind::Files);
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["files"],
            json!({"paths":[],"truncated":true})
        );
    }

    /// The board item says which entities left the board, so a client that
    /// paints from its cache knows which rows to drop without diffing a list
    /// it did not fetch.
    #[tokio::test(start_paused = true)]
    async fn a_board_item_names_the_entities_that_left() {
        let listed: Arc<Mutex<Vec<String>>> =
            Arc::new(Mutex::new(vec!["run-7".into(), "run-8".into()]));
        let board = Arc::clone(&listed);
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(move || board.lock().unwrap().clone()),
            Arc::new(|_: &[FactsRequest]| Vec::new()),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::State].into_iter().collect(),
                ..spec("s-all", Scope::All, Mode::Realtime, Priority::Foreground)
            },
        );

        bus.note_board();
        bus.flush();
        let first = frames(drained(&mut rx, &key));
        assert_eq!(
            first[0]["items"][0]["state"]["removed"],
            Value::Null,
            "the first board item has no before to compare with: {first:?}"
        );

        settle(DEFAULT_COALESCE_WINDOW).await;
        listed.lock().unwrap().retain(|id| id != "run-8");
        bus.note_board();
        bus.flush();

        let sent = frames(drained(&mut rx, &key));
        assert_eq!(sent[0]["items"][0]["state"]["removed"], json!(["run-8"]));

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_board();
        bus.flush();
        let again = frames(drained(&mut rx, &key));
        assert_eq!(
            again[0]["items"][0]["state"]["removed"],
            Value::Null,
            "it left once: {again:?}"
        );
    }

    #[test]
    fn environment_scope_round_trips_and_filters_entities() {
        let wire = json!({"kind":"environment","id":"env-1"});
        let scope: Scope =
            serde_json::from_value(wire.clone()).expect("environment scope is recognized");
        assert_eq!(serde_json::to_value(&scope).unwrap(), wire);
        assert!(scope.covers("env-1"));
        assert!(!scope.covers("env-2"));
        assert!(!scope.covers(BOARD_ITEM_ID));
        assert!(serde_json::from_value::<Scope>(json!({"kind":"environment"})).is_err());
    }

    /// A bus whose lookup answers the project list for any request that asks
    /// for it — the shape every list-latch test measures against.
    fn bus_listing_one_project() -> Arc<ChangeBus> {
        ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(|requests: &[FactsRequest]| {
                requests
                    .iter()
                    .map(|request| EntityFacts {
                        entity_id: request.entity_id.clone(),
                        state: request
                            .lists
                            .projects
                            .then(|| json!({ "projects": [{ "project_id": "proj-1" }] })),
                        ..EntityFacts::default()
                    })
                    .collect()
            }),
        )
    }

    /// The list latch is per subscription. Two tabs watching the board at
    /// different cadences both hear that the project list moved: the one
    /// that flushes first does not swallow the news for the one still
    /// waiting out its batch.
    #[tokio::test(start_paused = true)]
    async fn a_moved_list_rides_every_subscription_not_the_first_to_flush() {
        let bus = bus_listing_one_project();
        let (fast, mut fast_rx, fast_key) = SessionSender::observable("s-fast");
        let (slow, mut slow_rx, slow_key) = SessionSender::observable("s-slow");
        bus.subscribe(
            &fast,
            SubscriptionSpec {
                kinds: [Kind::State].into_iter().collect(),
                ..spec("s-inbox", Scope::All, Mode::Realtime, Priority::Foreground)
            },
        );
        bus.subscribe(
            &slow,
            SubscriptionSpec {
                kinds: [Kind::State].into_iter().collect(),
                ..spec(
                    "s-background",
                    Scope::All,
                    Mode::Batch(Duration::from_secs(30)),
                    Priority::Background,
                )
            },
        );

        // A board item first, so the batch tab is inside the cooldown that
        // item's push started rather than at its leading edge.
        bus.note_board();
        bus.flush();
        drained(&mut fast_rx, &fast_key);
        drained(&mut slow_rx, &slow_key);
        settle(DEFAULT_COALESCE_WINDOW).await;

        bus.note_board_lists(BoardLists::PROJECTS);
        bus.flush();
        let listed = json!([{ "project_id": "proj-1" }]);
        assert_eq!(
            frames(drained(&mut fast_rx, &fast_key))[0]["items"][0]["state"]["projects"],
            listed,
            "the realtime tab is due now"
        );
        assert!(
            frames(drained(&mut slow_rx, &slow_key)).is_empty(),
            "the batch tab is not due for another half minute"
        );

        settle(Duration::from_secs(30)).await;
        bus.flush();
        let sent = frames(drained(&mut slow_rx, &slow_key));
        assert_eq!(
            sent[0]["items"][0]["state"]["projects"], listed,
            "the batch tab is told the list moved too: {sent:?}"
        );
    }

    /// A board item's lists, from a lookup that answers a different thing
    /// each time it is asked. The first answer is the state a flush hits
    /// when the lookup cannot do its job; the second is the ordinary one.
    fn bus_answering_lists(first: Value, then: Value) -> Arc<ChangeBus> {
        let asked = Arc::new(AtomicU64::new(0));
        ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(move |requests: &[FactsRequest]| {
                let answer = match asked.fetch_add(1, Ordering::SeqCst) {
                    0 => first.clone(),
                    _ => then.clone(),
                };
                requests
                    .iter()
                    .map(|request| EntityFacts {
                        entity_id: request.entity_id.clone(),
                        state: (!request.lists.is_empty()).then(|| answer.clone()),
                        ..EntityFacts::default()
                    })
                    .collect()
            }),
        )
    }

    /// One `all`-scope subscription over the board, on a bus a test drives
    /// by hand.
    fn board_watcher(
        bus: &Arc<ChangeBus>,
    ) -> (
        tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        String,
    ) {
        let (sender, rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::State].into_iter().collect(),
                ..spec("s-all", Scope::All, Mode::Realtime, Priority::Foreground)
            },
        );
        (rx, key)
    }

    /// The latch is taken when the frame is built, BEFORE the lookup runs.
    /// A lookup that cannot answer — the state gone, the board fact missing
    /// — would otherwise swallow the only news the client was going to get
    /// that its cached list is stale, and nothing would re-arm it. The list
    /// stays latched and rides the next board item instead.
    #[tokio::test(start_paused = true)]
    async fn a_list_the_lookup_could_not_answer_stays_latched() {
        let listed = json!([{ "project_id": "proj-1" }]);
        let bus = bus_answering_lists(json!({}), json!({ "projects": listed.clone() }));
        let (mut rx, key) = board_watcher(&bus);

        bus.note_board_lists(BoardLists::PROJECTS);
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["state"],
            json!({ "revision": 1 }),
            "the lookup had nothing to carry"
        );

        settle(DEFAULT_COALESCE_WINDOW).await;
        // A row moved. No list was noted this time — the one carried here is
        // the one the failed lookup owes.
        bus.note_board();
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["state"],
            json!({ "revision": 2, "projects": listed })
        );
    }

    /// A list answered with something that is not a list is not one. The
    /// board item's `projects` and `workspaces` are arrays by contract, and
    /// a null on the wire is a client's `for (const w of …)` throwing rather
    /// than a client learning its cache is stale. The key is left off, and
    /// the latch stays up for an answer that is a list.
    #[tokio::test(start_paused = true)]
    async fn a_list_answered_with_a_null_is_not_shipped_as_one() {
        let listed = json!([{ "workspace_id": "ws-1" }]);
        let bus = bus_answering_lists(
            json!({ "workspaces": Value::Null }),
            json!({ "workspaces": listed.clone() }),
        );
        let (mut rx, key) = board_watcher(&bus);

        bus.note_board_lists(BoardLists::WORKSPACES);
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["state"],
            json!({ "revision": 1 }),
            "a null is not the list the client was promised"
        );

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_board();
        bus.flush();
        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["state"],
            json!({ "revision": 2, "workspaces": listed })
        );
    }

    /// The project and workspace lists ride the board item only when the
    /// change that noted it moved one of them — a row moving re-sends no
    /// list at all.
    #[tokio::test(start_paused = true)]
    async fn a_board_item_carries_the_lists_only_when_they_moved() {
        let bus = bus_listing_one_project();
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                kinds: [Kind::State].into_iter().collect(),
                ..spec("s-all", Scope::All, Mode::Realtime, Priority::Foreground)
            },
        );

        bus.note_board();
        bus.flush();
        let rows_only = frames(drained(&mut rx, &key));
        assert_eq!(
            rows_only[0]["items"][0]["state"],
            json!({ "revision": 1 }),
            "a row moved, not a list"
        );

        settle(DEFAULT_COALESCE_WINDOW).await;
        bus.note_board_lists(BoardLists::PROJECTS);
        bus.flush();

        assert_eq!(
            frames(drained(&mut rx, &key))[0]["items"][0]["state"],
            json!({ "revision": 2, "projects": [{ "project_id": "proj-1" }] })
        );
    }

    /// A flush serializes and encrypts every frame it owes, once per
    /// subscriber, and a frame can be large: a checkout's status and log, its
    /// root listing, the conversation tails (the diff body no longer rides,
    /// only its size). That is CPU on whichever thread runs it, so the daemon
    /// runs the flusher on its push runtime. Observe the worker immediately
    /// after each frame is serialized and encrypted; the main runtime's only
    /// worker must not do that work. On the main runtime a flush of 32 frames
    /// of a 260 KB status held that worker 2.3 s (#131).
    ///
    /// The frames here are small on purpose. Which thread encrypts does not
    /// depend on how big the frame is, and the check is the thread's name, not
    /// a clock. A 260 KB frame per subscriber made this test take 2.6 s idle
    /// and over 20 s on two loaded cores, so load failed it (#252).
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_heavy_flush_encrypts_off_the_main_runtime() {
        const SUBSCRIBERS: usize = 32;
        let patch = "M src/lib.rs\n";
        let facts: FactsSource = Arc::new(move |requests: &[FactsRequest]| {
            requests
                .iter()
                .map(|request| EntityFacts {
                    entity_id: request.entity_id.clone(),
                    status_key: Some("9f3c1a0b7e2d4c55".into()),
                    status: Some(json!({ "files": patch })),
                    ..EntityFacts::default()
                })
                .collect()
        });
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(|| vec!["run-7".to_string()]),
            facts,
        );
        let receivers: Vec<_> = (0..SUBSCRIBERS)
            .map(|n| {
                let (sender, rx, _) = SessionSender::observable(format!("s-{n}"));
                bus.subscribe(
                    &sender,
                    spec(
                        "s-focus",
                        Scope::Entity("run-7".into()),
                        Mode::Realtime,
                        Priority::Foreground,
                    ),
                );
                (sender, rx)
            })
            .collect();
        let (observe, mut delivered) = tokio::sync::mpsc::unbounded_channel();
        *bus.delivered_test_threads.lock().unwrap() = Some(observe);
        let push = crate::liveness::DedicatedRuntime::push().unwrap();
        ChangeBus::spawn_flusher_on(Arc::clone(&bus), Some(push.handle()));

        bus.note_kind("run-7", Kind::Git);
        // A guard against a flusher that never runs, not a budget: the whole
        // flush is milliseconds of work.
        let workers = tokio::time::timeout(Duration::from_secs(20), async {
            let mut workers = Vec::with_capacity(SUBSCRIBERS);
            for _ in 0..SUBSCRIBERS {
                workers.push(
                    delivered
                        .recv()
                        .await
                        .expect("delivery observer remains alive"),
                );
            }
            workers
        })
        .await
        .expect("every subscriber was sent its frame within 20 seconds");
        assert!(
            receivers.iter().all(|(_, rx)| !rx.is_empty()),
            "every subscriber received its encrypted frame"
        );
        assert!(
            workers
                .iter()
                .all(|worker| worker.as_deref() == Some("bridge-push")),
            "subscription frames were encrypted on {workers:?} instead of the push runtime"
        );
        push.stop();
    }

    /// Re-pointing a source subscription at the folder its source moved to
    /// drops what it held for the old folder: a late item must not restore
    /// the old scope under the subscription's id (#529).
    #[tokio::test(start_paused = true)]
    async fn a_source_subscription_moved_to_a_new_folder_drops_the_old_folders_items() {
        let (bus, sender, mut rx, key) = bench();
        let at =
            |path: &str| ProjectSourceScope::new("proj-1".into(), "source-2".into(), path.into());
        let (old, new) = (at("/home/me/old"), at("/home/me/new"));
        let held = SubscriptionSpec {
            kinds: [Kind::Files].into_iter().collect(),
            ..spec(
                "s-source",
                Scope::ProjectSource(old.clone()),
                Mode::Off,
                Priority::Foreground,
            )
        };
        bus.subscribe(&sender, held.clone());
        bus.note_files(old.entity_id(), &["old.txt".to_string()]);
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                scope: Scope::ProjectSource(new.clone()),
                mode: Mode::Realtime,
                ..held
            },
        );
        bus.note_files(new.entity_id(), &["new.txt".to_string()]);
        settle(Duration::from_millis(30)).await;

        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-source",
                "items": [{
                    "entity_id": new.entity_id(),
                    "project_source": {
                        "project_id": "proj-1",
                        "source_id": "source-2",
                        "source_path": "/home/me/new",
                    },
                    "files": { "paths": ["new.txt"], "truncated": false },
                }],
            })]
        );
    }

    /// A source the facts source withdrew — moved or removed while its facts
    /// were read — is dropped from the frame, and a frame left with nothing
    /// is not sent at all (#550).
    #[test]
    fn a_withdrawn_source_item_is_not_sent() {
        let source = ProjectSourceScope::new("proj-1".into(), "source-2".into(), "/old".into());
        let withdrawn = source.entity_id().to_string();
        let bus = ChangeBus::with_sources(
            DEFAULT_COALESCE_WINDOW,
            Arc::new(Vec::new),
            Arc::new(move |requests: &[FactsRequest]| {
                requests
                    .iter()
                    .map(|request| EntityFacts {
                        entity_id: request.entity_id.clone(),
                        withdrawn: request.entity_id == withdrawn,
                        ..EntityFacts::default()
                    })
                    .collect()
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("s-1");
        let files = |id: &str, scope: Scope| SubscriptionSpec {
            kinds: [Kind::Files].into_iter().collect(),
            ..spec(id, scope, Mode::Realtime, Priority::Foreground)
        };
        bus.subscribe(
            &sender,
            files("s-source", Scope::ProjectSource(source.clone())),
        );
        bus.subscribe(&sender, files("s-all", Scope::All));
        bus.note_files(source.entity_id(), &["old.txt".to_string()]);
        bus.note_files("run-7", &["lib.rs".to_string()]);

        assert_eq!(bus.flush(), 1, "only the frame with a live item is sent");
        assert_eq!(
            frames(drained(&mut rx, &key)),
            vec![json!({
                "type": "changes",
                "bridge_epoch": crate::bridge_epoch::current(),
                "subscription_id": "s-all",
                "items": [{
                    "entity_id": "run-7",
                    "files": { "paths": ["lib.rs"], "truncated": false },
                }],
            })]
        );
    }
}

#[cfg(test)]
mod compaction_events {
    use super::*;

    fn expected_payload(scope: &str, owner_id: Option<&str>) -> Value {
        let mut payload = compaction_changed_payload(scope, owner_id);
        payload["bridge_epoch"] = json!(crate::bridge_epoch::current());
        payload
    }

    fn spec(kind: Kind) -> SubscriptionSpec {
        SubscriptionSpec {
            id: "compaction".into(),
            scope: Scope::All,
            kinds: [kind].into_iter().collect(),
            mode: Mode::Realtime,
            priority: Priority::Background,
        }
    }

    #[test]
    fn compaction_wire_delivery_is_opted_in_and_revoked_with_the_subscription() {
        let bus = ChangeBus::new(Duration::ZERO);
        let (old, mut old_rx, _) = SessionSender::observable("old");
        let (new, mut new_rx, key) = SessionSender::observable("new");
        bus.subscribe(&old, spec(Kind::State));
        bus.subscribe(&new, spec(Kind::CompactionChanged));
        bus.note_compaction("project", Some("proj-1"));
        assert_eq!(bus.flush(), 1);
        assert!(old_rx.try_recv().is_err());
        let frame = SessionSender::decrypt_push(&key, &new_rx.try_recv().unwrap());
        assert_eq!(frame, expected_payload("project", Some("proj-1")));
        bus.note_compaction("device", None);
        bus.subscribe(&new, spec(Kind::State));
        assert_eq!(
            bus.flush(),
            0,
            "removing the kind revokes queued invalidations"
        );
        assert!(new_rx.try_recv().is_err());
    }
    #[test]
    fn compaction_wire_survives_a_prior_pending_overflow() {
        let bus = ChangeBus::new(Duration::ZERO);
        let (sender, mut rx, key) = SessionSender::observable("overflow");
        let mut subscription = spec(Kind::CompactionChanged);
        subscription.kinds.insert(Kind::State);
        bus.subscribe(&sender, subscription);
        for index in 0..=PENDING_KEY_CAP {
            bus.note_kind(&format!("entity-{index}"), Kind::State);
        }
        bus.note_compaction("project", Some("proj-1"));
        bus.flush();
        let mut found = false;
        while let Ok(message) = rx.try_recv() {
            let frame = SessionSender::decrypt_push(&key, &message);
            found |= frame["type"] == COMPACTION_CHANGED_EVENT;
        }
        assert!(
            found,
            "a state flood must not swallow a subsequent policy edit"
        );
    }

    #[test]
    fn compaction_wire_in_flight_event_is_fenced_by_kind_removal() {
        let bus = ChangeBus::new(Duration::ZERO);
        let (sender, mut rx, _) = SessionSender::observable("in-flight");
        bus.subscribe(&sender, spec(Kind::CompactionChanged));
        bus.note_compaction("device", None);
        let due = bus.take_due();
        bus.subscribe(&sender, spec(Kind::State));
        assert_eq!(bus.deliver(due, Vec::new()), 0);
        assert!(rx.try_recv().is_err());
        assert_eq!(bus.flush(), 0);
    }
    fn requeued_events(collapse: bool) -> Vec<Value> {
        let bus = ChangeBus::new(Duration::ZERO);
        let (sender, mut rx, key) = SessionSender::observable("requeue");
        let mut subscription = spec(Kind::CompactionChanged);
        bus.subscribe(&sender, subscription.clone());
        bus.note_compaction("project", Some("project-a"));
        bus.note_compaction("conversation", Some("conversation-c"));
        let due = bus.take_due();
        subscription.kinds.insert(Kind::State);
        bus.subscribe(&sender, subscription);
        bus.note_compaction("workspace", Some("workspace-b"));
        if collapse {
            for index in 0..=PENDING_KEY_CAP {
                bus.note_kind(&format!("entity-{index}"), Kind::State);
            }
        }
        assert_eq!(bus.deliver(due, Vec::new()), 0);
        bus.flush();
        let mut events = Vec::new();
        while let Ok(message) = rx.try_recv() {
            let frame = SessionSender::decrypt_push(&key, &message);
            if frame["type"] == COMPACTION_CHANGED_EVENT {
                events.push(frame);
            }
        }
        events
    }

    #[test]
    fn compaction_wire_requeue_merges_newer_scopes_without_duplicates() {
        let events = requeued_events(false);
        assert_eq!(
            events.len(),
            3,
            "requeue each old frame only once: {events:?}"
        );
        for (scope, owner) in [
            ("project", "project-a"),
            ("workspace", "workspace-b"),
            ("conversation", "conversation-c"),
        ] {
            assert!(
                events.contains(&expected_payload(scope, Some(owner))),
                "missing {scope}: {events:?}"
            );
        }
    }

    #[test]
    fn compaction_wire_requeue_preserves_a_collapsed_device_invalidation() {
        assert_eq!(
            requeued_events(true),
            vec![expected_payload("device", None)]
        );
    }
    #[test]
    fn compaction_wire_requeue_invalidation_does_not_acknowledge_unsent_thread_data() {
        let bus = ChangeBus::new(Duration::ZERO);
        let (sender, mut rx, key) = SessionSender::observable("thread-bookkeeping");
        let mut subscription = spec(Kind::CompactionChanged);
        subscription.kinds.insert(Kind::Thread);
        bus.subscribe(&sender, subscription);
        bus.note_kind("run-1", Kind::Thread);
        bus.note_compaction("device", None);
        let due = bus.take_due();
        let facts = vec![EntityFacts {
            entity_id: "run-1".into(),
            withdrawn: true,
            threads: vec![ThreadTip {
                agent_id: "agent-1".into(),
                last_sequence: 42,
                ..ThreadTip::default()
            }],
            ..EntityFacts::default()
        }];
        assert_eq!(bus.deliver(due, facts), 1);
        assert_eq!(
            SessionSender::decrypt_push(&key, &rx.try_recv().unwrap())["type"],
            COMPACTION_CHANGED_EVENT
        );
        assert!(
            bus.subscriptions.lock().unwrap()[0].emitted_tips.is_empty(),
            "only a compaction invalidation was delivered, not thread sequence 42"
        );
    }
    fn collapsed_subscription(
        with_compaction: bool,
    ) -> (
        Arc<ChangeBus>,
        SessionSender,
        tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        String,
        SubscriptionSpec,
    ) {
        let listed = Arc::new(Mutex::new(vec!["run-old".into()]));
        let board = Arc::clone(&listed);
        let bus = ChangeBus::with_sources(
            Duration::ZERO,
            Arc::new(move || board.lock().unwrap().clone()),
            Arc::new(|_: &[FactsRequest]| Vec::new()),
        );
        let (sender, mut rx, key) = SessionSender::observable("rekind-overflow");
        let mut subscription = spec(Kind::State);
        bus.subscribe(&sender, subscription.clone());
        bus.note_board();
        assert_eq!(bus.flush(), 1);
        rx.try_recv().unwrap();
        listed.lock().unwrap().clear();
        subscription.mode = Mode::Off;
        subscription.kinds.insert(Kind::Thread);
        if with_compaction {
            subscription.kinds.insert(Kind::CompactionChanged);
        }
        bus.subscribe(&sender, subscription.clone());
        if with_compaction {
            bus.note_compaction("project", Some("project-a"));
        }
        for index in 0..=PENDING_KEY_CAP {
            bus.note_kind(&format!("thread-{index}"), Kind::Thread);
        }
        assert!(bus.subscriptions.lock().unwrap()[0].collapsed);
        (bus, sender, rx, key, subscription)
    }

    fn assert_overflow_then_live(
        bus: &ChangeBus,
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        key: &str,
        with_compaction: bool,
    ) {
        assert_eq!(
            bus.flush(),
            if with_compaction { 2 } else { 1 },
            "the overflow resync must still be delivered"
        );
        let mut board = false;
        let mut device = false;
        while let Ok(message) = rx.try_recv() {
            let frame = SessionSender::decrypt_push(key, &message);
            if let Some(item) = frame["items"]
                .as_array()
                .and_then(|items| items.iter().find(|item| item["entity_id"] == BOARD_ITEM_ID))
            {
                assert_eq!(item["state"]["removed"], json!(["run-old"]));
                board = item["state"].get("revision").is_some();
            }
            device |= frame == expected_payload("device", None);
        }
        assert!(
            board,
            "missed thread events require a resync even without state subscription"
        );
        assert_eq!(device, with_compaction);
        assert!(!bus.subscriptions.lock().unwrap()[0].collapsed);
        bus.note_kind("thread-after-overflow", Kind::Thread);
        assert_eq!(
            bus.flush(),
            1,
            "future events must not remain permanently suppressed"
        );
        let frame = SessionSender::decrypt_push(key, &rx.try_recv().unwrap());
        assert_eq!(frame["items"][0]["entity_id"], "thread-after-overflow");
        assert!(frame["items"][0].get("thread").is_some());
    }

    #[test]
    fn review_overflow_rekind_preserves_resync_and_resumes_thread_delivery() {
        let (bus, sender, mut rx, key, mut subscription) = collapsed_subscription(false);
        subscription.kinds = [Kind::Thread].into_iter().collect();
        subscription.mode = Mode::Realtime;
        bus.subscribe(&sender, subscription);
        assert_overflow_then_live(&bus, &mut rx, &key, false);
    }

    #[test]
    fn review_overflow_rekind_preserves_mixed_compaction_and_thread_resync() {
        let (bus, sender, mut rx, key, mut subscription) = collapsed_subscription(true);
        subscription.kinds = [Kind::Thread, Kind::CompactionChanged]
            .into_iter()
            .collect();
        subscription.mode = Mode::Realtime;
        bus.subscribe(&sender, subscription);
        assert_overflow_then_live(&bus, &mut rx, &key, true);
    }

    #[test]
    fn review_overflow_rekind_requeues_an_in_flight_resync() {
        let (bus, sender, mut rx, key, mut subscription) = collapsed_subscription(true);
        subscription.mode = Mode::Realtime;
        bus.subscribe(&sender, subscription.clone());
        let due = bus.take_due();
        subscription.kinds = [Kind::Thread, Kind::CompactionChanged]
            .into_iter()
            .collect();
        bus.subscribe(&sender, subscription);
        assert_eq!(bus.deliver(due, Vec::new()), 0);
        assert_overflow_then_live(&bus, &mut rx, &key, true);
    }

    #[test]
    fn review_requeue_preserves_departures_upserts_and_lists() {
        let listed = Arc::new(Mutex::new(vec!["run-old".into()]));
        let board = Arc::clone(&listed);
        let bus = ChangeBus::with_sources(
            Duration::ZERO,
            Arc::new(move || board.lock().unwrap().clone()),
            Arc::new(|requests: &[FactsRequest]| {
                requests
                    .iter()
                    .map(|request| EntityFacts {
                        entity_id: request.entity_id.clone(),
                        state: Some(if request.entity_id == BOARD_ITEM_ID {
                            json!({"projects": [{"id": "project-new"}]})
                        } else {
                            json!({"status": "current"})
                        }),
                        ..EntityFacts::default()
                    })
                    .collect()
            }),
        );
        let (sender, mut rx, key) = SessionSender::observable("requeue-obligations");
        let mut subscription = spec(Kind::State);
        bus.subscribe(&sender, subscription.clone());
        bus.note_board();
        assert_eq!(bus.flush(), 1);
        rx.try_recv().unwrap();
        *listed.lock().unwrap() = vec!["run-new".into()];
        bus.note_entity("run-new");
        bus.note_board_lists(BoardLists {
            projects: true,
            ..BoardLists::default()
        });
        let due = bus.take_due();
        assert_eq!(due.frames[0].removed, vec!["run-old"]);
        subscription.kinds.insert(Kind::Thread);
        bus.subscribe(&sender, subscription.clone());
        assert_eq!(bus.deliver(due, Vec::new()), 0);
        // A second interruption must not consume or duplicate the obligation.
        let due = bus.take_due();
        subscription.kinds.insert(Kind::CompactionChanged);
        bus.subscribe(&sender, subscription);
        assert_eq!(bus.deliver(due, Vec::new()), 0);
        assert_eq!(bus.flush(), 1);
        let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
        let items = frame["items"].as_array().unwrap();
        let board = items
            .iter()
            .find(|item| item["entity_id"] == BOARD_ITEM_ID)
            .unwrap();
        assert_eq!(board["state"]["removed"], json!(["run-old"]));
        assert_eq!(board["state"]["projects"], json!([{"id": "project-new"}]));
        let upsert = items
            .iter()
            .find(|item| item["entity_id"] == "run-new")
            .unwrap();
        assert_eq!(upsert["state"]["status"], "current");
        bus.note_board();
        assert_eq!(bus.flush(), 1);
        let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
        assert!(frame["items"][0]["state"].get("removed").is_none());
    }

    #[test]
    fn review_requeue_does_not_remove_an_entity_that_returned_before_retry() {
        let listed = Arc::new(Mutex::new(vec!["run-old".into()]));
        let board = Arc::clone(&listed);
        let bus = ChangeBus::with_sources(
            Duration::ZERO,
            Arc::new(move || board.lock().unwrap().clone()),
            Arc::new(|_: &[FactsRequest]| Vec::new()),
        );
        let (sender, mut rx, key) = SessionSender::observable("requeue-returned");
        let mut subscription = spec(Kind::State);
        bus.subscribe(&sender, subscription.clone());
        bus.note_board();
        assert_eq!(bus.flush(), 1);
        rx.try_recv().unwrap();
        listed.lock().unwrap().clear();
        bus.note_board();
        let due = bus.take_due();
        assert_eq!(due.frames[0].removed, vec!["run-old"]);
        subscription.kinds.insert(Kind::Thread);
        bus.subscribe(&sender, subscription);
        assert_eq!(bus.deliver(due, Vec::new()), 0);
        listed.lock().unwrap().push("run-old".into());
        bus.note_entity("run-old");
        assert_eq!(bus.flush(), 1);
        let frame = SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
        let items = frame["items"].as_array().unwrap();
        let board = items
            .iter()
            .find(|item| item["entity_id"] == BOARD_ITEM_ID)
            .unwrap();
        assert!(board["state"].get("removed").is_none());
        assert!(items.iter().any(|item| item["entity_id"] == "run-old"));
    }
}

#[cfg(test)]
mod binding_resources {
    use super::*;
    use std::sync::atomic::AtomicBool;

    fn spec(id: &str, kind: Kind) -> SubscriptionSpec {
        SubscriptionSpec {
            id: id.into(),
            scope: Scope::All,
            kinds: [kind].into_iter().collect(),
            mode: Mode::Realtime,
            priority: Priority::Background,
        }
    }

    fn bound(
        opening: crate::execution::session::Opening,
        scope: u64,
    ) -> (SessionSender, Arc<AtomicBool>) {
        let live = Arc::new(AtomicBool::new(true));
        let check = live.clone();
        let context = SessionSender::legacy("same-session", opening, Arc::new(|_| true)).bound(
            scope,
            Arc::new(move || check.load(Ordering::Acquire)),
            Arc::new(Mutex::new(())),
        );
        (context, live)
    }

    #[derive(Default)]
    struct Sink;
    impl crate::execution::session::EventSink for Sink {
        fn try_send(
            &self,
            _: crate::execution::session::EncodedEvent,
        ) -> Result<(), crate::execution::session::DeliveryError> {
            Ok(())
        }
    }
    impl crate::execution::session::ReplySink for Sink {
        fn try_send(
            &self,
            _: crate::execution::session::EncodedEvent,
        ) -> Result<(), crate::execution::session::DeliveryError> {
            Ok(())
        }
    }

    #[test]
    fn cancelled_request_waiting_on_subscription_lock_cannot_register() {
        use crate::execution::session::{ClientSessions, Opening, StreamClass, VerifiedCaller};
        let sessions = ClientSessions::new("epoch");
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let events = sessions
            .bind_events(&session, StreamClass::Application, Arc::new(Sink))
            .unwrap();
        let request = sessions
            .request(&session, Arc::new(Sink), Some(&events))
            .unwrap();
        let caller = SessionSender::from_request(&request);
        let bus = ChangeBus::new(Duration::ZERO);
        let held = bus.subscriptions.lock().unwrap();
        std::thread::scope(|scope| {
            let (started, waiting) = std::sync::mpsc::channel();
            let bus = &bus;
            let caller = &caller;
            let worker = scope.spawn(move || {
                crate::timing::install_test_lock_witness(started);
                bus.try_subscribe(caller, spec("cancelled", Kind::State))
            });
            waiting
                .recv_timeout(Duration::from_secs(10))
                .expect("subscription mutex contention witnessed");
            request.cancellation().cancel();
            drop(held);
            assert!(worker.join().unwrap().is_err());
        });
        assert!(bus.list(session.id()).is_empty());
    }

    #[test]
    fn logical_subscription_retains_event_proof_without_request_reply_resources() {
        use crate::execution::session::{ClientSessions, Opening, StreamClass, VerifiedCaller};
        use std::sync::atomic::AtomicUsize;
        struct ReplyDrop(Arc<AtomicUsize>);
        impl Drop for ReplyDrop {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        impl crate::execution::session::ReplySink for ReplyDrop {
            fn try_send(
                &self,
                _: crate::execution::session::EncodedEvent,
            ) -> Result<(), crate::execution::session::DeliveryError> {
                Ok(())
            }
        }
        let sessions = ClientSessions::new("epoch");
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let events = sessions
            .bind_events(&session, StreamClass::Application, Arc::new(Sink))
            .unwrap();
        let dropped = Arc::new(AtomicUsize::new(0));
        let request = sessions
            .request(
                &session,
                Arc::new(ReplyDrop(dropped.clone())),
                Some(&events),
            )
            .unwrap();
        let caller = SessionSender::from_request(&request);
        let bus = ChangeBus::new(Duration::ZERO);
        bus.try_subscribe(&caller, spec("one", Kind::State))
            .unwrap();
        drop(caller);
        drop(request);
        assert_eq!(dropped.load(Ordering::SeqCst), 1);
        assert_eq!(bus.list(session.id()).len(), 1);
        assert!(bus.subscriptions.lock().unwrap()[0]
            .session
            .events_are_live());
    }

    #[test]
    fn logical_subscription_limit_is_atomic_and_recovers_after_replacement() {
        use crate::execution::session::{ClientSessions, Opening, StreamClass, VerifiedCaller};
        let sessions = ClientSessions::new("epoch");
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let first = sessions
            .bind_events(&session, StreamClass::Application, Arc::new(Sink))
            .unwrap();
        let request = sessions
            .request(&session, Arc::new(Sink), Some(&first))
            .unwrap();
        let caller = SessionSender::from_request(&request);
        let bus = Arc::new(ChangeBus::new(Duration::ZERO));
        std::thread::scope(|scope| {
            for index in 0..16 {
                let bus = bus.clone();
                let caller = caller.clone();
                scope.spawn(move || {
                    let _ = bus.try_subscribe(&caller, spec(&format!("id-{index}"), Kind::State));
                });
            }
        });
        assert_eq!(bus.list(session.id()).len(), 8);
        let id = bus.list(session.id())[0].id.clone();
        bus.try_subscribe(&caller, spec(&id, Kind::Files)).unwrap();
        assert_eq!(
            bus.try_subscribe(&caller, spec("excess", Kind::State))
                .unwrap_err()
                .code(),
            "busy"
        );
        bus.try_subscribe(&caller, spec(MOUNTED_THREAD_SUBSCRIPTION, Kind::Thread))
            .unwrap();
        bus.try_subscribe(&caller, spec(MOUNTED_THREAD_SUBSCRIPTION, Kind::Thread))
            .unwrap();
        assert_eq!(bus.list(session.id()).len(), 9);
        assert_eq!(
            bus.try_subscribe(&caller, spec("still-excess", Kind::State))
                .unwrap_err()
                .code(),
            "busy"
        );
        let second = sessions
            .replace_events(
                &session,
                StreamClass::Application,
                Some(&first),
                Arc::new(Sink),
            )
            .unwrap();
        let request = sessions
            .request(&session, Arc::new(Sink), Some(&second))
            .unwrap();
        let successor = SessionSender::from_request(&request);
        bus.try_subscribe(&successor, spec("fresh", Kind::State))
            .unwrap();
        bus.unsubscribe_scoped(&caller);
        assert_eq!(bus.list(session.id()).len(), 1);
        second.close();
        assert_eq!(bus.prune_closed(), 1);
    }

    #[test]
    fn replacement_refuses_late_subscribe_and_scopes_old_teardown() {
        let bus = ChangeBus::new(Duration::ZERO);
        let opening = crate::execution::session::Opening::new();
        let (old, live) = bound(opening.clone(), 1);
        let (new, _) = bound(opening, 2);
        bus.try_subscribe(&old, spec("shared", Kind::State))
            .unwrap();
        live.store(false, Ordering::Release);
        bus.try_subscribe(&new, spec("shared", Kind::Files))
            .unwrap();
        assert!(bus.try_subscribe(&old, spec("shared", Kind::Git)).is_err());
        bus.unsubscribe_one_scoped(&old, "shared");
        bus.unsubscribe_scoped(&old);
        let held = bus.subscriptions.lock().unwrap();
        assert_eq!(held.len(), 1);
        assert_eq!(held[0].session.read_scope(), new.read_scope());
        assert!(held[0].spec.kinds.contains(Kind::Files));
    }

    #[test]
    fn failed_old_delivery_and_pruning_leave_successor_subscription() {
        let bus = ChangeBus::new(Duration::ZERO);
        let opening = crate::execution::session::Opening::new();
        let (old, live) = bound(opening.clone(), 1);
        let (new, _) = bound(opening, 2);
        bus.try_subscribe(&old, spec("shared", Kind::State))
            .unwrap();
        bus.note_entity("entity");
        let due = bus.take_due();
        live.store(false, Ordering::Release);
        bus.try_subscribe(&new, spec("shared", Kind::Files))
            .unwrap();
        assert_eq!(bus.deliver(due, Vec::new()), 0);
        bus.prune_closed();
        let held = bus.subscriptions.lock().unwrap();
        assert_eq!(held.len(), 1);
        assert_eq!(held[0].session.read_scope(), new.read_scope());
    }
}

#[cfg(test)]
#[path = "changes/secrets_tests.rs"]
mod secrets_tests;
