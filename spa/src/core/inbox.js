import { projectIsArchived, visibleProjectRows } from "./archivedProjectModel.js";
// The inbox's pure model: which work items the rail lists, in what order, what
// each row says, and what Done promises before it destroys anything.
//
// One list across every project — the inbox is the user's, not a project's, so
// there are no per-project blocks and no worktree fold. (The rail's other face,
// core/inboxProjects.js, gathers these same rows under their projects; the rows
// and their order are decided here either way.) The rows are tasks, branches
// and captures. A task a branch is implementing right now is not a
// row: one piece of work, one row, and the branch is where that work is. Delete
// that branch without merging and the task is work again, so it comes back —
// with an event on its conversation naming the branch it lost (the bridge writes
// that; this list just stops hiding it). Nothing that is over is ever a row.
//
// Workspaces use the bridge's first message after their latest silence of at
// least 8 hours as the anchor. Watched tasks use their timeline's session;
// legacy rows without one retain their bridge anchor. All rows sort by anchor,
// oldest first, with no priority for a kind, assignment, or attention reason.
//
// A row names its project on the Inbox face, then what it is and what it
// weighs — files touched,
// ahead/behind, +/−. One status dot at the right says unread activity by its
// colour and running activity by its pulse. A row with nothing to weigh yet
// says so.
//
// A workspace row's second line ends with how many of its agents are running,
// and its right-hand status dot reflects the unread of its watched agents.
// Each project's own agent has a row among them too (core/inboxProjectAgent.js):
// its topic or existing project label, ordered by its own conversation (#103).
// A watched task's unread counts in those totals like an agent's (#104,
// core/taskUnread.js): on the workspace whose agent holds it, and on the
// project's row when no workspace row does.
//
// Any row with no agent working and no activity for a day goes into Recent at
// the end of the list, along with dismissed rows. Anchor order holds there too.
//
// No DOM, no app imports — the wiring (core/inboxView.js) renders these.

import { projectIdentityHtml } from "./environmentIdentity.js";
import { taskActivityGroup, taskHasReadiness, taskIsBlocked, taskIsHeld, taskWaitingText, unresolvedTaskBlockers } from "./trackerTaskReadiness.js";
import { taskInboxFactsHtml } from "./trackerTaskReadinessRender.js";
import { esc } from "./text.js";
import { entityIdOf } from "./entityId.js";
import { splitDeviceKey } from "./deviceKey.js";
import { ICON_CHEVRON_DOWN, ICON_CHEVRON_RIGHT, ICON_EYE } from "./icons.js";
import { workspaceRoute } from "./projectModel.js";
import { freshestRosters, runningAgentCount, watchedAgentsRunning, watchedUnreadCount, watchedDescendantsUnread } from "./inboxRoster.js";
import { conversationSummaryUnreadCount } from "./conversationUnread.js";
import { agentIsRunning } from "./agentRunning.js";
import { NO_TASK_UNREAD } from "./taskUnread.js";
import { standsOnProjectCheckout, workspaceDisplayName, workspaceRun, workspaceTroubleText } from "./workspaceModel.js";
import { hasSessionSummary, sessionTimes } from "./sessionSpans.js";
import { fieldTraits } from "./fieldTraits.js";
import { statusDotHtml } from "./inboxStatusDot.js";
import { taskReviewSummaryHtml } from "./taskReviewSummaryRender.js";
import { byAnchor, workspaceIsRecent } from "./inboxOrdering.js";

export { byAnchor, workspaceIsRecent, RECENT_AFTER_MS } from "./inboxOrdering.js";

/** Work still local to every Git directory in a durable workspace. The bridge
 * omits the summary when even one repository cannot be read, so absence must
 * remain visibly unknown rather than looking like a clean workspace.
 *
 * A checkout the bridge could not build, or is holding for manual recovery, has
 * no work to summarize at all, and
 * calling that an unavailable summary reads as a hiccup in the reporting rather
 * than as the thing that went wrong. It says what the toolbar's switcher says
 * for the same workspace. */
function workspaceFacts(workspace) {
  const trouble = workspaceTroubleText(workspace);
  if (trouble) return trouble;
  const summary = workspace.work_summary;
  const values = summary && [summary.pushes, summary.additions, summary.deletions];
  if (!values || values.some((value) => !Number.isSafeInteger(value) || value < 0)) return "Work summary unavailable";
  // Older bridges omit `behind`; its absence is unknown, not zero. Once a
  // bridge supplies it, however, it is part of the same all-or-nothing summary.
  const hasBehind = Object.hasOwn(summary, "behind");
  if (hasBehind && (!Number.isSafeInteger(summary.behind) || summary.behind < 0)) return "Work summary unavailable";
  return [`↑${summary.pushes}`, hasBehind ? `↓${summary.behind}` : "", `+${summary.additions}`, `−${summary.deletions}`].filter(Boolean).join(" ");
}

/** Line two of a row standing on a checkout Build does not own: that it is
 *  adopted, and the branch it has out. A summary would say what the work
 *  weighs, and nobody here has said what the work is. */
function adoptedCheckoutFacts(workspace) {
  const branch = (workspace.directories || []).map((directory) => directory.branch).find(Boolean);
  return branch ? `Adopted checkout · ${branch}` : "Adopted checkout";
}

const firstText = (...values) => values.find(Boolean) || "";

/** How a workspace row is named in the rail's DOM and in every set the wiring
 *  keeps beside it. Minted here, beside `entryKeyOf`, so the row a paint draws
 *  and the row an error or a live-key sweep names are the same row. */
export const workspaceEntryKey = (workspace) => `workspace:${workspace.workspaceKey}`;

const workspaceEntityId = (workspace) => workspace.entity_id || workspace.run_id || null;

const withPendingOperation = (entry, activity) => activity.pending
  ? { ...entry, pending: activity.pending, facts: entryFactsText(activity), working: true }
  : entry;

function toWorkspaceEntry(workspace, projectNames, conversation, nowMs) {
  const activity = conversation || { working: workspace.status === "active" };
  // The workspace list carries the conversation owner independently of the
  // board row. On a cold replay it can therefore lead the row that carries the
  // roster; keep that owner so separately cached conversation records are
  // addressable while the roster record is still landing.
  const entityId = entityIdOf(conversation) || workspaceEntityId(workspace);
  // A checkout Build only adopted, with nobody talking in it: somebody else's
  // folder, listed so it can be opened. There is no work to summarize and
  // nothing for Done to remove, so the row says what it is instead.
  const adopted = workspace.managed === false && !entityId;
  return withPendingOperation({
    key: workspaceEntryKey(workspace),
    kind: "workspace",
    workspaceId: workspace.id,
    workspaceKey: workspace.workspaceKey,
    deviceId: workspace.deviceId,
    projectId: workspace.project_id,
    projectKey: workspace.projectKey,
    project: firstText(projectNames.get(workspace.projectKey), workspace.project, workspace.project_id),
    // What the user called it, never the slug its folder and its branch were
    // derived from (core/workspaceModel.js) — and the tooltip says the same
    // thing the row does, because the checkout's path is machinery rather than
    // a longer version of the name.
    name: workspaceDisplayName(workspace),
    title: workspaceDisplayName(workspace),
    entityId,
    state: entryState(activity),
    unreadCount: conversationSummaryUnreadCount(activity),
    reason: unreadReasonText(activity.unread_reason, "branch"),
    muted: !!activity.muted,
    dismissed: !!activity.dismissed,
    working: agentIsRunning(activity),
    // Done removes the workspace, so only the bridge decides when it is
    // offered: it is the one that can see every repository and every agent at
    // once. A missing verdict is not a yes.
    // What the workspace is mounted out of. It is on the list entry and
    // nowhere else — a board row is a work item and says nothing about
    // sources — and a conversation's file references are read against it
    // (core/threadLinks.js).
    directories: workspace.directories || [],
    ready: workspace.status === "ready",
    locked: workspace.locked === true,
    canFinish: workspace.status === "ready" && workspace.can_finish === true && workspace.locked !== true,
    finishBlockers: workspace.finish_blockers || [],
    adopted,
    facts: adopted ? adoptedCheckoutFacts(workspace) : workspaceFacts(workspace),
    route: workspaceRoute(workspace),
    ...sessionTimes(workspace, nowMs),
  }, activity);
}

/** Every device's workspaces as rows, ordered together by the inbox anchor. A
 * workspace belongs to one machine, so it
 *  is named — and its project and its conversation are looked up — by the
 *  account-wide names the feed stamped (core/deviceKey.js): two machines each
 *  hold a `proj-1`, and a run id on one says nothing about the other. */
export function workspaceEntries(workspaces = [], projects = [], items = []) {
  // One fallback time keeps undated rows tied throughout this snapshot.
  const nowMs = Date.now();
  const projectsByKey = new Map(projects.map((project) => [project.projectKey, project]));
  const projectNames = new Map(projects.map((project) => [project.projectKey, project.name]));
  const conversations = new Map(items.filter((item) => item.kind === "branch" && entityIdOf(item))
    .map((item) => [JSON.stringify([item.projectKey, entityIdOf(item)]), item]));
  // Nothing finished is a row, and neither is the project's own checkout
  // (core/workspaceModel.js): it is the template the rows were cut from.
  const listed = (workspace) =>
    workspace.status !== "finished" && !standsOnProjectCheckout(workspace, projectsByKey.get(workspace.projectKey));
  return workspaces.filter(listed).map((workspace) => {
    const owner = workspaceEntityId(workspace) || workspace.id;
    const conversation = conversations.get(JSON.stringify([workspace.projectKey, owner])) || workspaceRun(workspace, items);
    return toWorkspaceEntry(workspace, projectNames, conversation, nowMs);
  }).sort(byAnchor);
}

/** Inbox visibility comes from the cached roster, including runs that the
 * board deliberately left out of `items`. A pushed row can still be present
 * after that omission, so an item's presence is never evidence of watching.
 * A workspace with no agent stays visible only when it was user-created. */
export function watchedWorkspaceEntries(workspaces = [], projects = [], items = [], runs = [], taskUnread = NO_TASK_UNREAD) {
  const rosterOf = freshestRosters([...runs, ...items]);
  const agentCreated = new Set(workspaces.filter((workspace) => workspace.created_by_agent === true)
    .map((workspace) => workspace.workspaceKey));
  return workspaceEntries(workspaces, projects, items).flatMap((entry) => {
    const agents = rosterOf(entry.projectKey, entry.entityId)?.agents;
    if (!agents?.length) return agentCreated.has(entry.workspaceKey) ? [] : [entry];
    return agents.some((agent) => agent.watched !== false) ? [withRosterTallies(entry, agents, taskUnread)] : [];
  });
}

/** A workspace row with what its roster says (#103): how many agents are
 * running, said after the git status on line two, and the unread of the
 * watched agents. Its dot uses both facts; project and inbox totals still
 * count the unread. Watched tasks its agents hold count like agents (#104,
 * core/taskUnread.js), and a row they alone are waiting on is unread. */
function withRosterTallies(entry, agents, taskUnread) {
  const runningCount = runningAgentCount(agents);
  const agentIds = agents.map((agent) => agent.id).filter(Boolean);
  const taskUnreadCount = taskUnread.heldBy(entry.projectKey, agentIds);
  const unreadCount = watchedUnreadCount(agents) + taskUnreadCount;
  const descendantUnread = watchedDescendantsUnread(agents);
  return {
    ...entry,
    runningCount,
    working: !!entry.pending || runningCount > 0,
    // A folded project summarizes watched agents only; the workspace's own
    // dot and running count still describe every agent working in it.
    watchedWorking: watchedAgentsRunning(agents),
    agentIds,
    unreadCount,
    descendantUnread,
    state: entryState({ unread: unreadCount > 0 || descendantUnread, working: runningCount > 0 }),
    facts: entry.pending ? entry.facts : `${entry.facts} · ${runningCount} running`,
  };
}

/** The project agent's row (#103): one per project. */
export const PROJECT_AGENT = "project_agent";

/** Line two, for a row that has not done anything measurable yet. */
export const GETTING_STARTED = "Getting started";

/** The states that mean the work is over. Nothing marked done is ever a row. */
const FINISHED_STATES = new Set(["merged", "abandoned", "archived"]);

/** Whether a row's state means the work is over. The cache asks it of a pushed
 *  row: a workspace nobody can come back to keeps none of its data. */
export const isFinishedState = (state) => FINISHED_STATES.has(state);

/** Three states, one glance. Unread wins over working: an entry that asked you
 *  something while it kept going is still asking. Working is "any agent is
 *  running on it", including cached descendant activity. */
export function entryState(item) {
  if (item.unread) return "unread";
  if (agentIsRunning(item)) return "working";
  return "inactive";
}

// Why an entry needs you, keyed by the attention event that made it unread
// (a ThreadEventKind wire token, or `agent_message`). Salvaged from the
// notification cards this replaces, in the inbox's shorter voice.
const REASON_COPY = {
  agent_message: "The agent sent a message",
  done: "The agent finished — review the work",
  blocked: "Blocked — the agent needs you",
  review_blocked: "Blocked on your review notes",
  run_failed: "The run failed",
  stage_failed: "A stage failed",
  recovery_failed: "The checkout could not be recovered",
  idle_unreported: "The session went idle without reporting",
  interrupted: "The session was interrupted",
  merged: "Merged",
  abandoned: "Abandoned",
};

// A task speaks about its own work: the same event kinds, its own words.
const TASK_REASON_COPY = {
  done: "The draft is ready to review",
  blocked: "Planning is blocked — the agent needs you",
  run_failed: "Planning failed",
  interrupted: "Planning was interrupted",
  idle_unreported: "Planning went idle without reporting",
};

/** The sentence an unread entry shows. "" when the entry is read; a generic
 *  line when the bridge names an event this client has never heard of — a new
 *  attention kind must still read as "this needs you", never as nothing. */
export function unreadReasonText(reason, kind) {
  if (!reason) return "";
  if (kind === "task" && TASK_REASON_COPY[reason]) return TASK_REASON_COPY[reason];
  return REASON_COPY[reason] || "Something needs you";
}

// ---- lifecycle verbs in flight -------------------------------------------------
//
// The daemon runs a create, an adopt or a discard with its state lock released
// and puts a row on the board for the length of that git (`board.list`'s
// `pending`). The row stands where the record will be, under the id the record
// will carry, so the list never goes quiet while work is being made — and the
// record replaces it in place when it lands.

/** What a row in flight says on its second line. A state this client has never
 *  heard of still reads as work — the dot says so — it just has no line of its
 *  own to say. */
const PENDING_LINE = {
  creating: "Creating…",
  discarding: "Removing…",
  updating: "Updating…",
};

/** One pending row as a feed row: a branch under the id its record will settle
 *  as, working, dated by nothing — an anchor it has not earned would put it
 *  somewhere in the list it has no claim to.
 *
 *  `placeholder` is what tells this row apart from a card the same verb is
 *  running ON: there is nothing behind it yet, so it opens nowhere until its
 *  record lands under the same key. A standing card keeps its own surface for
 *  the whole of the verb — the reader's task or run does not stop opening
 *  because a plan workspace is being cut in it. */
const pendingItem = (row) => ({
  kind: "branch",
  entity_id: row.entity_id,
  deviceId: row.deviceId,
  project_id: row.project_id,
  projectKey: row.projectKey,
  project: row.project,
  title: row.title,
  branch: row.branch || null,
  // How the checkout being cut is isolated, said the way the card that lands
  // in this row's place says it. A verb cutting nothing names none.
  isolation: row.isolation || null,
  pending: row.state,
  placeholder: true,
  working: true,
});

/**
 * The board's rows for the lifecycle verbs running right now, merged into the
 * rows the daemon already has.
 *
 * A row names two ids and a card may be listed under either: the record it will
 * settle as (`entity_id` — a run, a task) and the checkout it holds
 * (`checkout_id`, a worktree hash). An adopt leaves the run on the board while
 * it claims the checkout, and a planning workspace holds no checkout at all, so
 * a card matching either id is the card this verb is running on and is said ON —
 * one piece of work, one row. A verb making a card that is not there yet stands
 * on its own until its record lands under the same id, at which point the record
 * is the row and the placeholder is gone.
 *
 */
function samePendingScope(item, operation) {
  if ((item.deviceId || null) !== (operation.deviceId || null)) return false;
  if (item.projectKey && operation.projectKey) return item.projectKey === operation.projectKey;
  if (item.project_id && operation.project_id) return item.project_id === operation.project_id;
  // Older callers supplied neither device stamp. Retain their original merge
  // when no project facts conflict; a stamped row never claims unknown scope.
  return !item.deviceId && !operation.deviceId;
}

export function mergePendingRows(items = [], pending = []) {
  const rows = [...(items || [])];
  const cardOf = (row) => (item) => {
    const id = entityIdOf(item);
    return samePendingScope(item, row) && id !== null && (id === row.entity_id || id === row.checkout_id);
  };
  for (const row of pending || []) {
    const standing = rows.findIndex(cardOf(row));
    if (standing < 0) rows.push(pendingItem(row));
    else rows[standing] = { ...rows[standing], pending: row.state, working: true };
  }
  return rows;
}

/** Where each kind of entry opens, looked up rather than walked. A branch is
 *  (device, project, branch name); a task is its own surface on the machine
 *  holding it. A checkout with no branch is nameable by no URL, so it opens
 *  nowhere until it is on one.
 *
 *  A capture opens wherever it was routed — it answers as the work item it
 *  names. Until it is routed it opens its own decision page: what to do with it
 *  is a question, and a question deserves a surface. One this client is still
 *  holding has no record to decide about, so it opens nowhere. */
/// A watched task of the tracker (#65). NOT `task`, which is the legacy
/// multi-stage task and opens the plan/stages page — two different things
/// that would otherwise share a word and a row.
export const TRACKER_TASK = "tracker_task";

/** Inbox tasks open beside their holder, using only the cached identity and
 *  workspace list carried by the feed. A cold or unavailable holder leaves
 *  the task beside the project's conversation. */
function trackerTaskRoute(item) {
  if (!item.task_id) return null;
  const task = { deviceId: item.deviceId, projectId: item.project_id, taskId: item.task_id };
  const agentId = item.assignee?.kind === "agent" ? item.assignee.agent_id : null;
  const identity = item.identities?.[agentId];
  const workspaceId = identity?.available === true ? identity.workspace_id : null;
  if (workspaceId && taskWorkspaceIsListed(item.workspaces, workspaceId)) {
    return { name: "workspace", ...task, workspaceId, tab: "tasks", agent: agentId };
  }
  return { name: "trackerTask", ...task };
}

const taskWorkspaceIsListed = (workspaces, workspaceId) =>
  !Array.isArray(workspaces) || workspaces.some((workspace) =>
    (workspace.id || workspace.workspace_id) === workspaceId && workspace.status !== "finished");

const OPENS_AT = {
  capture: (item) => {
    if (item.routing) return entryRoute({ ...item, kind: item.routing.kind === "task" ? "task" : "branch" });
    return item.state === "queued" ? null : { name: "capture", id: item.capture_id };
  },
  task: (item) =>
    item.task_id ? { name: "task", deviceId: item.deviceId, projectId: item.project_id, id: item.task_id } : null,
  [TRACKER_TASK]: trackerTaskRoute,
  branch: (item) =>
    item.branch ? { name: "branch", deviceId: item.deviceId, projectId: item.project_id, branch: item.branch, tab: "changes" } : null,
};

/** Where an entry opens, and null for a row with nowhere to go. */
export function entryRoute(item) {
  // A row standing in for a card that does not exist yet opens nowhere: there
  // is nothing on the other side of it. It opens itself the moment its record
  // lands under the same key. A card that is already there keeps its surface
  // however busy the daemon is with it.
  if (item.placeholder) return null;
  // A checkout is the kind a row wears when it says nothing else.
  return (OPENS_AT[item.kind] || OPENS_AT.branch)(item);
}

const ms = (iso) => {
  const parsed = Date.parse(iso || "");
  return Number.isFinite(parsed) ? parsed : null;
};

/** What names a row in the DOM — the one name every row has. Usually the
 *  entity id; a checkout nobody has claimed has no entity, and it is still a
 *  row you open and clear.
 *
 *  A row with no entity is named by its project, and a project is only named
 *  once you also say which device it is on (core/deviceKey.js): two machines
 *  both call their first project `proj-1`, and their `main` rows are two rows.
 *  So the key carries the projectKey the feed stamped, in the shape it always
 *  had. Exported so the wiring can match a feed row to the keys it is holding. */
export const entryKeyOf = (item) => {
  if (item.kind === "capture") return `capture:${item.capture_id}`;
  // A task is one task wherever it is listed: its own id names the row.
  if (item.kind === TRACKER_TASK) return `${TRACKER_TASK}:${item.task_id}`;
  return entityIdOf(item) || (item.kind === "task" ? `task:${item.projectKey}` : `branch:${item.projectKey}:${item.branch}`);
};

/**
 * How `entity.dismiss` names the row being cleared. An entity is named by its
 * id; a row with no entity is named by what it is, a branch in the project. In
 * either case the bridge records the current message boundary, and a later user
 * or agent message clears that marker. Null means the row cannot be named on
 * the wire.
 */
export function dismissParamsOf(entry) {
  if (entry.entityId) return { entity_id: entry.entityId };
  if (entry.projectId && entry.branch) return { project_id: entry.projectId, branch: entry.branch };
  return null;
}

/**
 * Line two: what this row weighs. Files touched, how it stands against the ref
 * it is compared with, and the +/− it carries — in that order, and only the
 * parts it actually has. "" when there is nothing to say, which the row renders
 * as GETTING_STARTED.
 *
 * The files and the +/− are the UNCOMMITTED tree, not the branch against its
 * base: the inbox says what is waiting on the reader, and a long branch's
 * lifetime totals bury that under thousands of lines they have already seen.
 * The branch's whole weight is what the Changes surface opens on. Ahead/behind
 * stay as they are — they are the row's sync facts, not its change facts.
 */
// eslint-disable-next-line complexity -- ratchet: entryFactsText is at 14, cap 10 — reduce it, then drop this line
export function entryFactsText(item) {
  // What is being done to the row outranks what it weighs: a checkout being cut
  // has nothing to weigh, and one being removed is about to have nothing.
  if (item && item.pending) return PENDING_LINE[item.pending] || "";
  const stat = item && item.stat;
  if (!stat) return "";
  const uncommitted = stat.uncommitted || {};
  const parts = [];
  const files = uncommitted.files_changed || 0;
  if (files > 0) parts.push(`${files} file${files === 1 ? "" : "s"}`);
  const sync = [];
  if (stat.ahead) sync.push(`↑${stat.ahead}`);
  if (stat.behind) sync.push(`↓${stat.behind}`);
  if (sync.length) parts.push(sync.join(" "));
  if (uncommitted.insertions || uncommitted.deletions) {
    parts.push(`+${uncommitted.insertions || 0} −${uncommitted.deletions || 0}`);
  }
  return parts.join(" · ");
}

/** What Done on this row would cost, in the bridge's own words. The bridge
 *  never refuses a Done: it says what is about to be lost, and the user
 *  confirms through it. */
const warningsOf = (item) => ((item.finish && item.finish.warnings) || []).map((warning) => warning.message);

// What a capture is doing, said in the order it happens. The queued state is
// the client's own: a capture it is holding because the device is away.
const CAPTURE_STATUS = {
  queued: "Waiting for your device",
  unrouted: "Waiting to be routed",
  routing: "Deciding where this goes",
  failed: "Routing failed",
};

/** The line a capture row shows about its route: where it went, else what is
 *  happening to it. A question nobody has answered is not the router working —
 *  it is the router waiting on the user, and saying "waiting to be routed"
 *  there names the wrong party. */
export function captureStatusText(entry) {
  if (entry.captureState === "routed" && entry.routedTo) {
    return `→ ${entry.routedTo.project} as ${entry.routedTo.kind}`;
  }
  if (entry.captureState === "failed") return entry.reason || CAPTURE_STATUS.failed;
  if (entry.question || entry.needsAnswer) return "Waiting for your answer";
  if (entry.progress) return entry.progress;
  return CAPTURE_STATUS[entry.captureState] || "";
}

const rowDeviceId = row => row.deviceId || splitDeviceKey(row.projectKey)?.deviceId;

function failedCaptureReason(item, projects) {
  const deviceId = rowDeviceId(item);
  const ownProjects = (projects || []).filter(project => rowDeviceId(project) === deviceId);
  return ownProjects.length > 0 && ownProjects.every(projectIsArchived)
    ? "Every project is archived; restore a project first."
    : CAPTURE_STATUS.failed;
}

function captureReason(item, question, projects) {
  if (item.state === "failed") return failedCaptureReason(item, projects);
  return question || (item.unread_reason === "routing_failed" ? CAPTURE_STATUS.failed : "");
}

/** One capture row, as the inbox reads it. A capture holds no conversation and
 *  no agents, so what it needs is read off the record: the router's unanswered
 *  question is the reason, and a route that gave up is a retry. */
// eslint-disable-next-line complexity -- ratchet: toCaptureEntry is at 20, cap 10 — reduce it, then drop this line
function toCaptureEntry(item, projects) {
  const question = item.question && !item.question.answer ? item.question.text : "";
  const routing = item.routing || null;
  return {
    key: entryKeyOf(item),
    entityId: null,
    kind: "capture",
    captureId: item.capture_id,
    captureState: item.state,
    // Which machine answered for this row, and the account-wide name of the
    // project it is on — both stamped by the feed, both carried as they came.
    deviceId: item.deviceId,
    projectKey: item.projectKey,
    projectId: item.project_id || "",
    project: item.project || "",
    branch: item.branch || null,
    taskId: item.task_id || null,
    name: item.title || "(nothing said)",
    title: item.title || "(nothing said)",
    text: item.text || "",
    state: item.unread ? "unread" : item.state === "routed" ? "inactive" : "working",
    // The status word covers queued/unrouted captures too; only the feed's
    // working bit means an agent is actually active for recency purposes.
    working: !!item.working,
    reason: captureReason(item, question, projects),
    question,
    // Device summaries carry the wait fact; capture.get owns question text.
    needsAnswer: item.needs_answer === true,
    progress: item.progress || "",
    routedTo: routing ? { project: item.project || item.project_id, kind: routing.kind } : null,
    unreadCount: item.unread_count || 0,
    muted: false,
    // A capture leaves the inbox by being routed, so it is never cleared.
    dismissed: false,
    canFinish: false,
    merged: false,
    warnings: [],
    facts: "",
    route: entryRoute(item),
    // What the user said is when they said it. A capture this client is still
    // holding has no record on the daemon and so no anchor of its own yet — it
    // is dated by when it was taken, which is the anchor the work it becomes
    // will inherit anyway.
    anchorMs: ms(item.anchor || item.created_at),
    lastActivityMs: ms(item.last_activity || item.created_at),
  };
}

/**
 * A watched task as a row (#65).
 *
 * Its own shape rather than a detour through the branch/task mapping below:
 * a tracker task has no state machine, no checkout and no agent working in
 * it, and the fields that row is built from are all about those. What it has
 * is a number, a title, and the last thing that happened to it.
 *
 * The subtitle arrives composed (#61's form) and is shown as given. The bridge
 * knows the event; a second sentence assembled here would be free to drift
 * from the one the task's own timeline shows.
 */
const taskTitleOf = (item) => item.title || "(untitled)";

/** The number is how a person says which task, so it leads the line; a
 *  sub-task leads with its parent's ("#1217 › #1220 Title", #1229), so a
 *  question on a sub-task reads from the ask it serves. */
export function taskRowName(task, parent = task.parent) {
  const own = task.number ? `#${task.number} ${taskTitleOf(task)}` : taskTitleOf(task);
  return Number.isSafeInteger(parent?.number) ? `#${parent.number} › ${own}` : own;
}

/** Where the row is, which every kind of row says the same way. */
const taskPlaceOf = (item) => ({
  deviceId: item.deviceId,
  projectKey: item.projectKey,
  projectId: item.project_id,
  project: item.project || item.project_id || "",
  deviceName: item.deviceName || null,
});

/** The fields a row carries about a checkout, which a task has none of. A
 *  tracker task has no branch, no agent working in it and nothing to finish. */
const NOT_A_CHECKOUT = Object.freeze({
  branch: null,
  working: false,
  reason: "",
  pending: null,
  placeholder: false,
  canFinish: false,
  merged: false,
  warnings: [],
});

/**
 * When a watched task last moved.
 *
 * The row's own `anchor` and `last_activity`, as every other row in this feed
 * carries them (#64, settled). Without an anchor, creation time dates the row;
 * legacy rows can fall back to the event they carry. Recent uses activity
 * independently of the anchor.
 */
function taskTimesOf(item) {
  if (hasSessionSummary(item)) return sessionTimes(item);
  const anchorMs = ms(item.anchor) ?? ms(item.created_at) ?? ms(item.last_event?.at) ?? ms(item.updated_at);
  return { anchorMs, lastActivityMs: ms(item.last_activity) ?? ms(item.last_event?.at) ?? ms(item.updated_at) ?? anchorMs };
}

function toTrackerTaskEntry(item) {
  const times = taskTimesOf(item);
  const unread = item.unread || 0;
  return {
    ...NOT_A_CHECKOUT,
    ...taskPlaceOf(item),
    key: entryKeyOf(item),
    entityId: item.task_id || null,
    kind: TRACKER_TASK,
    taskId: item.task_id || null,
    number: item.number ?? null,
    name: taskRowName(item),
    title: taskTitleOf(item),
    status: item.status || null,
    // Assignment explains attention but never changes the row's position.
    assignedToUser: !!item.assigned_to_user && !taskIsBlocked(item),
    taskGroup: taskIsHeld(item) ? taskActivityGroup(item, false) : "backlog",
    taskBlockers: unresolvedTaskBlockers(item),
    state: unread ? "unread" : "idle",
    unreadCount: unread,
    muted: !!item.muted,
    // Done on a task row means the same as on a conversation: cleared until
    // the next event.
    dismissed: !!item.done_until_next,
    facts: wireTaskFacts(item),
    route: entryRoute(item),
    ...times,
  };
}

const wireTaskFacts = (item) => taskHasReadiness(item)
  ? [taskIsBlocked(item) ? "Blocked" : taskIsHeld(item) ? "Assigned" : "", taskWaitingText(item), item.last_event?.text].filter(Boolean).join(" · ")
  : item.last_event?.text || "";

/// The kinds that are their own kind of row. Everything else is a checkout —
/// a branch or a legacy task — which `toEntry` builds below. A table rather
/// than a chain of `if`s because each new kind would otherwise be one more
/// branch in a function that is already over the cap.
const ENTRY_BUILDERS = {
  capture: toCaptureEntry,
  [TRACKER_TASK]: toTrackerTaskEntry,
};

/** One board.list row, as the inbox reads it. */
// eslint-disable-next-line complexity -- ratchet: toEntry is at 14, cap 10 — reduce it, then drop this line
function toEntry(item, projects) {
  const ownKind = ENTRY_BUILDERS[item.kind];
  if (ownKind) return ownKind(item, projects);
  const state = entryState(item);
  const entityId = entityIdOf(item);
  // Line one is what the thing is CALLED: a branch by its branch name, a task
  // by its own words. The goal a branch was cut for is a longer story, and it
  // is on the row's title where a second look finds it.
  const name = item.kind === "task" ? item.title || "(untitled)" : item.branch || item.title || "(detached)";
  return {
    key: entryKeyOf(item),
    entityId,
    kind: item.kind,
    deviceId: item.deviceId,
    projectKey: item.projectKey,
    projectId: item.project_id,
    project: item.project || item.project_id || "",
    // The machine this row is on, said after the project name — only where two
    // machines use that name, which the list decides once (core/inboxView.js).
    deviceName: item.deviceName || null,
    branch: item.branch || null,
    taskId: item.task_id || null,
    name,
    title: item.title || item.branch || "(untitled)",
    state,
    // Unread wins visually, but execution is an independent classification
    // input: an unread row can also have an agent actively working on it.
    working: agentIsRunning(item),
    reason: state === "unread" ? unreadReasonText(item.unread_reason, item.kind) : "",
    unreadCount: conversationSummaryUnreadCount(item),
    muted: !!item.muted,
    // The bridge's own word for "the user cleared this and no user or agent has
    // spoken since". The row remains accessible in Recent until a message
    // causes the bridge to remove this marker.
    dismissed: !!item.dismissed,
    // What the daemon is doing to this row right now, if anything. A row with
    // a verb in flight is not the reader's to act on until that verb settles.
    pending: item.pending || null,
    // Whether this row IS the verb in flight rather than a card it is running
    // on. Only a placeholder has nothing to open.
    placeholder: !!item.placeholder,
    // Done destroys an entity — a branch's records, a task's plans — and it
    // is spoken in that entity's name. A row that names none has nothing to
    // finish and no way to say it, so it is never offered Done however
    // finishable the feed calls it. Clear is the whole of such a row's menu.
    canFinish: !!item.can_finish && !!entityId,
    // Whether the work landed. It is the whole question an implemented task's
    // fate turns on when its branch is deleted.
    merged: item.state === "merged",
    warnings: warningsOf(item),
    facts: entryFactsText(item),
    route: entryRoute(item),
    anchorMs: ms(item.anchor),
    lastActivityMs: ms(item.last_activity),
  };
}

/** Whether this feed row is inbox business at all: not over, and not a task
 *  whose work is being done on a branch that has its own row. */
function isListed(item) {
  // A watched task is listed because it is watched. The rules below are the
  // legacy task's — a state machine and a branch implementing it — and a
  // tracker task has neither; `status` here is a board column, not a state.
  // Its cached presence is enough; a greeting does not decide what is listed.
  if (item.kind === TRACKER_TASK) return true;
  if (FINISHED_STATES.has(item.state)) return false;
  return !(item.kind === "task" && item.implementation_active);
}

/** The captures the rail lists: what this client is holding because no machine
 *  could take it, and what the router has not placed yet. A capture belongs to
 *  no project until it is routed — at which point it stops being a capture and
 *  becomes the work it was routed to. Captures interleave on the flat inbox
 *  face and sit outside the project blocks on the projects face. */
export function captureEntries(items = [], projects = []) {
  return items
    .filter((item) => item.kind === "capture" && isListed(item))
    .map(item => toCaptureEntry(item, projects))
    .sort(byAnchor);
}

/**
 * The rows the inbox lists, split into the list proper and Recent:
 * `{ entries, recent }`.
 *
 * Both lists are in anchor order, oldest first. `recent` contains every cleared
 * row (`dismissed`), plus rows whose message/agent activity is at least a day
 * old while no agent is working. Unknown activity remains in the Inbox proper;
 * missing data is not evidence that a row is stale.
 */
export function inboxEntries({ items = [], projects = [], nowMs = Date.now() } = {}) {
  const rows = visibleProjectRows(items, projects).filter(isListed).map(item => toEntry(item, projects)).sort(byAnchor);
  const quiet = (entry) => workspaceIsRecent(entry, nowMs);
  const entries = rows.filter((entry) => !quiet(entry));
  const recent = rows.filter(quiet);
  return { entries, recent };
}

/** The entities whose local caches stay warm: the inbox's own partition is the
 *  rule. Every listed entry's entity is active; going Recent, being cleared,
 *  and finishing all mean the row stops being named here, and the cache evicts
 *  what this stops naming. One addition: the task an active branch is
 *  implementing is not listed — the branch carries the row — but its surfaces
 *  are one click away, so its cache stays warm with the branch's. */
export function cacheableEntityIds({ items = [], nowMs = Date.now() } = {}) {
  const ids = new Set(
    inboxEntries({ items, nowMs })
      .entries.map((entry) => entry.entityId)
      .filter(Boolean),
  );
  for (const item of items) {
    if (item.kind !== "task" || !item.implementation_active) continue;
    if (item.dismissed || FINISHED_STATES.has(item.state)) continue;
    const id = entityIdOf(item);
    if (id) ids.add(id);
  }
  return [...ids];
}

/** Which row each kind of route stands on, as a test one row answers. A
 *  capture names where it was routed, but it is not that work item: a work
 *  route stands on the branch or the task itself, and a capture route stands
 *  only on the capture. */
const STANDS_ON = {
  // A branch is named by its machine as well as its project: two devices each
  // hold a `proj-1` with a `main` in it, and those are two rows.
  branch: (route) => (entry) =>
    entry.kind !== "capture" &&
    entry.deviceId === route.deviceId &&
    entry.projectId === route.projectId &&
    entry.branch === route.branch,
  // A task id is a uuid, so it names one row wherever it is.
  task: (route) => (entry) => entry.kind !== "capture" && entry.taskId === route.id,
  // A watched task's row (#125), on the machine the route names.
  trackerTask: (route) => (entry) =>
    entry.kind === TRACKER_TASK && entry.deviceId === route.deviceId && entry.taskId === route.taskId,
  // A workspace is named by its machine too: a workspace id is one bridge's.
  workspace: (route) => (entry) =>
    entry.kind === "workspace" && entry.deviceId === route.deviceId && entry.workspaceId === route.workspaceId,
  capture: (route) => (entry) => entry.kind === "capture" && entry.captureId === route.id,
  // A project's page stands on the conversation that project holds — the row
  // the board keeps for the owner `project.list` names in `entity_id`. Without
  // this the project page names no entity at all, which is a page the sync
  // layer neither leads its pass with nor watches in realtime: the reader
  // watching their project agent work would be the one reader on a page that
  // hears nothing.
  //
  // The project agent's own row (#103) stands on it too, by the project it is
  // for: the list marks it without a snapshot to look the conversation up in.
  project: (route, view) => {
    const conversation = projectConversationId(route, view);
    return (entry) => (Boolean(conversation) && entry.entityId === conversation)
      || (entry.kind === PROJECT_AGENT && entry.deviceId === route.deviceId && entry.projectId === route.projectId);
  },
};

/** The conversation a project holds on the machine the route names, as
 *  `project.list` answers it. Null for a project nobody has talked to yet, and
 *  wherever the snapshot has not caught up with the route. */
function projectConversationId(route, view) {
  const project = (view?.projects || []).find(
    (candidate) => candidate.deviceId === route.deviceId && (candidate.id || candidate.project_id) === route.projectId,
  );
  return project?.entity_id || project?.run_id || null;
}

/** The entry the current route is standing on, so the list can mark it. Takes
 *  every row on screen — Recent included, since an open one is on screen. A
 *  route that names no work item stands on nothing. */
export function activeEntryKey(route, entries) {
  const standsOn = route && STANDS_ON[route.name];
  if (!standsOn) return null;
  // Prefer an open task's own row, but a task that is not watched still
  // stands in its workspace and should leave that row current.
  const task = route.name === "workspace" && route.taskId
    ? entries.find(STANDS_ON.trackerTask(route)) : null;
  const match = task || entries.find(standsOn(route, null));
  return match ? match.key : null;
}

/**
 * The entity the route is standing on, in one device's snapshot — what the
 * sync layer's active subscription names.
 *
 * Every kind of route is answered the same way the list marks its own active
 * row: the snapshot's rows and its workspace rows, asked the route's question.
 * A workspace's entity is the conversation it holds, which is why the
 * workspace rows are folded in rather than the workspace id taken as the
 * answer: they are not the same id, and only the entity one addresses a cache.
 *
 * Null when the route names no work item, when the snapshot has not caught up
 * with it, or when the row it names is on another machine.
 */
export function routedEntityId(route, view = {}) {
  return routedEntry(route, view)?.entityId || null;
}

/** The whole entry the route is standing on — what it is called as well as
 *  what it is addressed by. A workspace's name lives here and nowhere else in
 *  the cache: its row is the conversation's, and the conversation is not what
 *  the reader named. */
export function routedEntry(route, view = {}) {
  const standsOn = route && STANDS_ON[route.name];
  if (!standsOn) return null;
  const items = view.items || [];
  const rows = [...items.filter(isListed).map(item => toEntry(item, view.projects)), ...workspaceEntries(view.workspaces, view.projects, items)];
  // Current-row marking follows the open task, while cache subscriptions and
  // conversation reads still follow the workspace owner underneath it.
  const standing = route.name === "workspace" ? { ...route, taskId: null } : route;
  return rows.find(standsOn(standing, view)) || null;
}

/** The row's action cluster: one quiet ⋯, and behind it the row's menu — Done
 *  where there is something to finish, then Clear, then Mute.
 *
 *  Done leads because it is the verb the row is for, and it sits behind the
 *  menu rather than on the row because it destroys (a branch's checkout and
 *  records, a task to the archive) — one step and a confirmation is the
 *  right distance for that, and a button laid over the row's own words was
 *  not. It is offered only where there is something to finish.
 *
 *  Every row has Clear, because it is the one verb that costs nothing: the
 *  row moves to Recent until the next user or agent message removes its clear
 *  marker. File and commit changes do not revive it.
 *
 *  Mute keeps the row and takes its voice, so it needs an entity with a voice
 *  to take. A row with neither Done nor Mute still has its menu — Clear is
 *  what it is for. */
function menuHtml(entry, open) {
  if (entry.kind === "workspace" || entry.kind === PROJECT_AGENT) return "";
  // A row the daemon is in the middle of making or removing is not the
  // reader's to act on: every verb here would race the one already running,
  // and the daemon refuses a second claim on the same thing anyway.
  if (entry.pending) return "";
  // The eye is always shown, so it takes the last place on the controls'
  // column; the ⋯ that comes and goes stands before it (#516).
  if (entry.kind === TRACKER_TASK) return `${menuButtonHtml(entry, open, [unwatchItemHtml(entry)])}${taskWatchButtonHtml(entry)}`;
  const items = [];
  if (entry.canFinish) {
    items.push(menuItemHtml(`data-done="${esc(entry.key)}"`, "Done",
      "Delete the branch and its checkout"));
  }
  items.push(menuItemHtml(`data-dismiss="${esc(entry.key)}"`, "Clear from inbox", "Moves it to Recent until a new message"));
  if (entry.entityId) {
    items.push(menuItemHtml(`data-mute="${esc(entry.key)}"`, entry.muted ? "Unmute" : "Mute",
      entry.muted ? "Let this entry ask again" : "Keep this entry, stop it asking"));
  }
  return menuButtonHtml(entry, open, items);
}

/** The eye acts on the same optimistic unwatch path as the task menu. */
const taskWatchButtonHtml = (entry) =>
  `<button class="iconbtn inbox-watch watching" type="button" data-unwatch="${esc(entry.key)}"
    aria-pressed="true" aria-label="Stop watching ${esc(entry.name)}" title="Stop watching">${ICON_EYE}</button>`;

/** A watched task stays in Inbox until the reader stops watching or it finishes. */
const unwatchItemHtml = (entry) =>
  menuItemHtml(`data-unwatch="${esc(entry.key)}"`, "Stop watching", "Keeps the task, but leaves it out of your inbox");

/** One item of a rail menu — a row's or a block's. A button, so Enter and
 *  Space press it like any other; out of the Tab order, because the arrows
 *  walk a menu (core/inboxView.js). `data` is the attribute that says which
 *  press it is, already escaped. */
export const menuItemHtml = (data, title, detail) =>
  `<button class="mi" type="button" role="menuitem" tabindex="-1" ${data}><span class="mt">${esc(title)}</span><span class="md">${esc(detail)}</span></button>`;

/** A rail menu, in the markup only while it is open: the DOM patcher leaves a
 *  split menu's `hidden` alone (a poll must not shut what the reader opened),
 *  so a menu that closes has to leave rather than hide. `label` names what it
 *  is the menu of. */
export const railMenuHtml = (open, label, items) =>
  (open ? `<div class="splitmenu inbox-menu" role="menu" aria-label="${esc(label)}">${items.join("")}</div>` : "");

/** The ⋯ that opens a rail menu, saying whether it is open. */
export const moreButtonHtml = (key, name, open) =>
  `<button class="iconbtn inbox-more" type="button" data-menu="${esc(key)}" title="More" aria-label="More actions for ${esc(name)}" aria-haspopup="menu" aria-expanded="${open ? "true" : "false"}">⋯</button>`;

/** The ⋯ and, while it is open, the menu behind it. */
function menuButtonHtml(entry, open, items) {
  return `${moreButtonHtml(entry.key, entry.name, open)}
    ${railMenuHtml(open, `Actions for ${entry.name}`, items)}`;
}

/** The machine something is on, said dim after its name. Minted here because a
 *  row wears it (projectTagHtml) and so does a project block's head
 *  (core/inboxProjects.js deviceTagHtml): it is one mark, in one place.
 *
 *  It wears a class of its own beside `dim` so it can be sized as well as
 *  greyed: which machine a thing is on is a secondary fact about it — the
 *  answer to "which of the two `relaydb`s is this", read once — and at the
 *  row's own size it competed with the name it qualifies. */
export const dimDeviceHtml = (deviceName) => (deviceName ? ` <span class="dim inbox-device">${esc(deviceName)}</span>` : "");

/** The names in a list that more than one machine holds. A name the account
 *  uses once says which thing it is; one two machines both use does not, and
 *  whatever wears it says its machine after it. The rail's project blocks and
 *  the archive's rows both ask here, so the two pages agree about when a name
 *  needs its machine said. */
export function clashingNames(rows, nameOf) {
  const devicesByName = new Map();
  for (const row of rows) {
    const name = nameOf(row);
    if (!devicesByName.has(name)) devicesByName.set(name, new Set());
    devicesByName.get(name).add(row.deviceId);
  }
  return new Set([...devicesByName].filter(([, devices]) => devices.size > 1).map(([name]) => name));
}

/** What a row says it is in: its project, and — only where two machines use
 *  that name — the machine it is on, after it. Whether the name needs its
 *  machine said is decided once for the whole list and carried on the entry, so
 *  this prints what it is given. A row under its project's own block has
 *  already been told which project it is in, and says nothing. */
function projectTagHtml(entry, ui) {
  if (ui.showProject === false) return "";
  const identity = entry.environmentIdentity;
  const name = identity ? projectIdentityHtml(identity) : esc(entry.project || "unknown project");
  return `<div class="inbox-line inbox-project-line"><span class="inbox-tag">${name}${dimDeviceHtml(identity ? identity.deviceLabel : entry.deviceName)}</span></div>`;
}

/** The project a row's title names, with the machine after it where two
 *  machines share the name. */
const titleProject = (entry) => (entry.deviceName ? `${entry.project} (${entry.deviceName})` : entry.project);

/** How each blocker the bridge names reads to a person. The bridge decides
 *  whether Done is available; this is only how the row says why it is not. */
const FINISH_BLOCKER_HINTS = {
  unpushed: "Push to remote first",
  dirty: "Commit or discard changes first",
  agent_working: "Agent is working",
  plain_directory: "Remove the folder that is not a repository first",
  unknown: "Still reading this workspace",
};

/** What stands between this workspace and Done, in one line. Empty when Done
 *  is available, or when the row is not a workspace's. */
export const finishBlockerHint = (blockers = []) =>
  blockers.map((blocker) => FINISH_BLOCKER_HINTS[blocker] || FINISH_BLOCKER_HINTS.unknown).join(" · ");

const workspaceDoneDisabled = (entry, ui, pending) =>
  pending || ui.reclaiming?.has(entry.workspaceKey) || entry.locked || !entry.canFinish;

/** A workspace is put away from its own row. Done removes it — the files, the
 * record and the conversation — so it is offered only once the bridge says the
 * work is somewhere else, and until then the button is there and shut, wearing
 * the reason. A workspace that is not ready is not a workspace to finish and
 * shows nothing. Neither is an adopted checkout: that folder is not Build's
 * to remove, and the bridge refuses Done on one. Asks the wiring whether this
 * one is already being finished, so the row painter does not have to. */
export function workspaceDoneHtml(entry, ui) {
  if (entry.kind !== "workspace" || !entry.ready || entry.adopted) return "";
  const pending = ui.finishingWorkspaces?.has(entry.key);
  const hint = entry.locked ? "Unlock the workspace to delete it" : finishBlockerHint(entry.finishBlockers);
  const shut = workspaceDoneDisabled(entry, ui, pending);
  return `<button class="btn mini inbox-workspace-done" type="button" data-workspace-done="${esc(entry.key)}" aria-label="Finish workspace ${esc(entry.name)}" title="${esc(hint)}"${shut ? " disabled" : ""}>${pending ? "Done…" : "Done"}</button>`;
}

/** Everything the two lines leave out, on the row itself: what the work is for,
 *  which project it lives in, and why it is asking for you. */
function rowTooltip(entry) {
  return [entry.title, titleProject(entry), entry.reason].filter(Boolean).join(" — ");
}

/** Execution and unread are independent: normalization may give unread
 * priority in `state`, but an agent can keep running while it asks for the
 * reader. Older row shapes name running only through their state. */
const rowStatusDotHtml = (entry) => statusDotHtml({
  running: entry.working || entry.state === "working",
  unread: entry.unreadCount > 0,
  descendantUnread: entry.descendantUnread,
});

const rowReviewSummaryHtml = (entry) => entry.kind === TRACKER_TASK ? taskReviewSummaryHtml(entry.reviewSummary, entry.reviewSupport) : "";

/** Name and activity, with a project line above them on the Inbox face.
 * Recent keeps its compact workspace and project rows. The status dot overlays
 * the name line's existing left gutter. */
export function inboxRowHtml(entry, ui = {}) {
  const ownPainter = ROW_PAINTERS[entry.kind];
  if (ownPainter) return ownPainter(entry, ui);
  if (ui.quiet || entry.quiet) return quietRowHtml(entry, ui);
  return twoLineRowHtml(entry, ui);
}

/** Live rows and quiet tasks share the title/facts shape. Empty quiet facts
 * stay absent rather than gaining the live row's getting-started prompt. */
function twoLineRowHtml(entry, ui, extra = [], facts = entry.facts || GETTING_STARTED) {
  const projectTag = projectTagHtml(entry, ui);
  const factsHtml = rowReviewSummaryHtml(entry) + taskInboxFactsHtml(entry, facts);
  return `${rowOpenHtml(entry, ui, extra)}
    <div class="inbox-body"${entry.kind === TRACKER_TASK && entry.route ? projectChatControl : ""}>
      ${projectTag}
      <div class="inbox-line inbox-name">${rowStatusDotHtml(entry)}<span class="stitle">${esc(entry.name)}</span></div>
      ${factsHtml ? `<div class="inbox-facts">${factsHtml}</div>` : ""}
      <span class="warn" data-done-error hidden></span>
    </div>
    <div class="inbox-actions">${ui.quiet || entry.quiet ? "" : workspaceDoneHtml(entry, ui)}${menuHtml(entry, ui.openMenuKey === entry.key)}</div>
  </div>`;
}

const projectChatControl = ' role="button" tabindex="0" data-project-conversation';

function rowSelection(entry, ui) {
  const origin = ui.projectsOrigin;
  if (!origin) return { active: entry.key === ui.activeKey, current: "" };
  const selected = origin.key === entry.key && origin.projectKey === entry.projectKey;
  return { active: selected, current: selected ? ' aria-current="true"' : "" };
}

const projectAgentControl = (entry) => entry.kind === PROJECT_AGENT && entry.route ? projectChatControl : "";

/** The row's key and shape, with the tooltip carrying its remaining context. */
function rowOpenHtml(entry, ui, extra = []) {
  const { active, current } = rowSelection(entry, ui);
  const classes = [
    "srow",
    "inbox-entry",
    ...extra,
    active ? "active" : "",
    entry.muted ? "inbox-muted" : "",
    entry.route ? "" : "inbox-unroutable",
  ]
    .filter(Boolean)
    .join(" ");
  return `<div class="${classes}"${projectAgentControl(entry)}${current} data-key="${esc(entry.key)}"${
    entry.entityId ? ` data-entity="${esc(entry.entityId)}"` : ""
  } title="${esc(rowTooltip(entry))}">`;
}

/** Project agents use the workspace shape, retaining their existing actions. */
function projectAgentRowHtml(entry, ui) {
  const facts = entry.facts ?? GETTING_STARTED;
  if (ui.quiet || entry.quiet) return quietRowHtml(entry, ui, ["inbox-project-agent"], facts);
  return twoLineRowHtml(entry, ui, ["inbox-project-agent"], facts);
}

/** The kinds of row that paint in a shape of their own. */
const ROW_PAINTERS = {
  capture: (entry, ui) => captureRowHtml(entry, ui),
  [PROJECT_AGENT]: projectAgentRowHtml,
};

/** Recent workspaces and project agents keep their name and floating activity
 * on one compact line, with the project above it on the Inbox face. Quiet
 * tasks keep their existing title/reason shape. Its status dot follows
 *  the same rules as a live row. Same key, same verbs, same
 *  element shape, so a row going quiet keeps its element. */
function quietRowHtml(entry, ui, extra = [], facts = entry.facts || "") {
  if (entry.kind === TRACKER_TASK) return twoLineRowHtml(entry, ui, ["inbox-quiet", "inbox-quiet-task"], entry.facts || "");
  return `${rowOpenHtml(entry, ui, ["inbox-quiet", ...extra])}
    <div class="inbox-body">
      ${projectTagHtml(entry, ui)}
      <div class="inbox-quiet-line">
        <div class="inbox-line inbox-name">${rowStatusDotHtml(entry)}<span class="stitle">${esc(entry.name)}</span></div>
        ${facts ? `<span class="inbox-facts inbox-facts-float">${rowReviewSummaryHtml(entry)}${esc(facts)}</span>` : ""}
      </div>
      <span class="warn" data-done-error hidden></span>
    </div>
    <div class="inbox-actions">${menuHtml(entry, ui.openMenuKey === entry.key)}</div>
  </div>`;
}

/** What the rail says when it is holding nothing at all. */
export function inboxEmptyHtml() {
  return '<div class="inbox-clear dim">Nothing needs you. Work you start shows up here.</div>';
}

/** Whether Recent is open: only if the user opened it. It never opens by
 *  itself, however thin the list above it. */
export function recentIsOpen(recentOpen) {
  return recentOpen === true;
}

/** Recent's disclosure: the one control at the end of the list, counting what is
 *  behind it. The quiet rows themselves are ordinary rows, painted under it.
 *  `scope` names whose Recent this is — the inbox's, or one project block's —
 *  so a press opens the right one. */
export function recentToggleHtml(recent, open, scope = "inbox") {
  return `<button class="inbox-recent-toggle" type="button" data-recent-toggle="${esc(scope)}" aria-expanded="${open ? "true" : "false"}">
      <span class="inbox-recent-caret" aria-hidden="true">${open ? ICON_CHEVRON_DOWN : ICON_CHEVRON_RIGHT}</span><span>Recent</span><span class="inbox-recent-count">${recent.length}</span>
    </button>`;
}

// ---- capture rows ------------------------------------------------------------
//
// A capture is on the inbox while it is still unfinished business — being
// routed, failed, or holding a question. The row is where routing is made
// visible and reversible: it says where the capture went, says when the router
// is waiting on an answer, and offers the two verbs that move it.
//
// The answer itself is not taken here. What to do with a capture is a decision
// — the router's choices, a destination named by hand, words, or abandoning it
// — and the row opens the page that holds all of them (views/captureDecision).

/** The branch field the picker discloses: which branch in this project the work
 *  goes on, offered from the branches the project already has. Naming one is
 *  optional — with none the branch is named after what was said, the same rule
 *  the router dispatches by. */
function rerouteBranchHtml(projectId, branches) {
  const options = (branches || []).map((branch) => `<option value="${esc(branch)}"></option>`).join("");
  return `<div class="reroute-branch">
    <input type="text" class="path mini" data-reroute-branch="${esc(projectId)}" list="reroute-branches"
      placeholder="a new branch, named after what you said" aria-label="Branch" ${fieldTraits("identifier", "go")} />
    <datalist id="reroute-branches">${options}</datalist>
    <button class="btn mini primary" type="button" data-reroute-project="${esc(projectId)}" data-reroute-kind="branch">Dispatch</button>
  </div>`;
}

/** The destination picker behind the reroute chip: every project, and the two
 *  branch destination a capture can become in it.
 *
 *  `ui`: { projects, rerouteBranchProject, rerouteBranches }. */
function rerouteMenuHtml(entry, ui = {}) {
  const rows = (ui.projects || []).filter(project => project.archived_at == null)
    .map(
      (project) => `<div class="reroute-project"><span class="mt">${esc(project.name || project.id)}</span>
        <span class="reroute-kinds"><button class="btn mini${project.id === ui.rerouteBranchProject ? " primary" : ""}" type="button"
            data-reroute-branch-open="${esc(project.id)}">Branch</button>
        </span></div>${project.id === ui.rerouteBranchProject ? rerouteBranchHtml(project.id, ui.rerouteBranches) : ""}`,
    )
    .join("");
  return `<div class="splitmenu reroute-menu">
    <div class="tb-group">Send it somewhere else</div>
    ${rows || '<div class="tb-none dim">No projects on this device.</div>'}
  </div>`;
}

/** A routing state includes queued work; only the cached working bit says an
 * agent is running. A question is the router at rest, waiting on the user.
 * Older captures can mark unread activity without carrying its count. */
const captureActivity = (entry) => ({
  running: entry.working && !entry.question,
  unread: entry.unreadCount > 0 || entry.state === "unread",
});

/** Captures without a known project keep their existing unlabelled shape. */
function captureProjectHtml(entry, ui) {
  if (!entry.project && !entry.projectId) return "";
  return projectTagHtml({ ...entry, project: entry.project || entry.projectId }, ui);
}

/** One capture row. `ui`: { activeKey, rerouteKey, projects, rerouteBranchProject,
 *  rerouteBranches }. */
export function captureRowHtml(entry, ui = {}) {
  const activity = captureActivity(entry);
  const status = captureStatusText(entry);
  const actions = [];
  if (entry.captureState === "failed") {
    actions.push(`<button class="btn mini" type="button" data-capture-retry="${esc(entry.captureId)}">Retry</button>`);
  }
  if (entry.captureState === "routed") {
    actions.push(
      `<button class="chip capture-chip" type="button" data-capture-reroute="${esc(entry.captureId)}">Reroute</button>`,
    );
  }
  const classes = ["srow", "inbox-entry", "capture-entry", entry.key === ui.activeKey ? "active" : "", entry.route ? "" : "inbox-unroutable"]
    .filter(Boolean)
    .join(" ");
  return `<div class="${classes}" data-key="${esc(entry.key)}" data-capture="${esc(entry.captureId)}" title="${esc(entry.text || entry.name)}">
    <div class="inbox-body">
      ${captureProjectHtml(entry, ui)}
      <div class="inbox-line inbox-name">${statusDotHtml(activity)}<span class="stitle">${esc(entry.name)}</span></div>
      <div class="inbox-line capture-status${activity.running ? " dim" : ""}"><span>${esc(status)}</span></div>
      ${entry.question ? `<div class="inbox-reason">${esc(entry.question)}</div>` : ""}
      <span class="warn" data-capture-error hidden></span>
    </div>
    <div class="inbox-actions">${actions.join("")}${
      ui.rerouteKey === entry.key ? rerouteMenuHtml(entry, ui) : ""
    }</div>
  </div>`;
}

// ---- the Done confirmations --------------------------------------------------
//
// Done destroys. On a branch it deletes the branch, its checkout and its
// records; on a task it files the task away. Neither is ever refused — the
// bridge sends what the destruction would cost (`finish.warnings`) and the
// confirmation is where the user reads it, above the outline of exactly what
// will happen (the core/confirm.js contract).

/** Done on a branch. `entry` is an inbox entry, or the same four facts off any
 *  other surface standing in the branch: { branch, taskId, merged, warnings }.
 *
 *  The task's fate follows whether the work landed: a merge files it away with
 *  its branch, and any other ending hands it back to the inbox with an event
 *  naming the branch it lost. */
export function branchDoneConfirm(entry) {
  const name = entry.branch || "this checkout";
  const words = entry.deletesBranch ? branchDeletedWords(name) : branchKeptWords(name, entry.deviceName);
  const actions = [...words.actions, "Take its conversation off the inbox"];
  if (entry.taskId) {
    actions.push(
      entry.merged ? "Archive the task it implements, with its stage plans" : words.taskReturned,
    );
  }
  return {
    title: `Done with ${name}?`,
    intro: words.intro,
    warnings: entry.warnings || [],
    actions,
    confirmLabel: words.confirmLabel,
    danger: true,
  };
}

/** What Done says on a machine whose bridge keeps the branch. */
export const branchDeleteTooOld = (machine) =>
  `Build cannot delete the branch on ${machine || "its machine"}: the bridge is too old.`;

/** Done on a bridge that deletes the branch (`branches.finishDelete`). */
const branchDeletedWords = (name) => ({
  intro: "Done deletes the branch. This cannot be undone.",
  actions: [`Delete branch ${name}`, "Remove its checkout"],
  taskReturned: `Return the task it implements to the inbox, noting that ${name} was deleted`,
  confirmLabel: "Delete",
});

/** Done on an older bridge, which removes the checkout and keeps the branch
 *  whatever it is asked (#87): the confirmation says so, and promises no
 *  deletion. */
const branchKeptWords = (name, machine) => ({
  intro: `${branchDeleteTooOld(machine)} Done removes its checkout and keeps the branch.`,
  actions: ["Remove its checkout"],
  taskReturned: "Return the task it implements to the inbox",
  confirmLabel: "Remove",
});
