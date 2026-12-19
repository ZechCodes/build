import { projectIsArchived, visibleProjectRows } from "./archivedProjectModel.js";
// The rail's projects face, as a pure model: the account's workspaces, grouped
// by the project they are in. A project belongs to one machine, so a block is
// keyed by the account-wide project key and says the machine after its name
// where two machines use that name.
//
// The block's name and chevron fold its rows. The project agent has an
// ordinary row among its workspaces only while it is working, has unread or
// has fresh activity (#1215); quiet, it is in neither the rows nor Recent, and
// the head's Chat button is the way to it. The head's dot summarizes everything
// the block holds only while folded, Recent included. Numeric unread totals
// retain every project's
// watched task and workspace count (#183); a Needs-you task row adds no
// duplicate count. The head offers Chat, which opens the project agent's
// conversation, the create surface behind a + and a direct Hide control that
// puts the block away.
// Blocks start open; each block's Recent starts closed, including when all its
// rows are quiet. The chevron folds the whole block and remembers that choice.
// A block with no rows has nothing to fold, so its chevron is disabled.
// A block stands when one of its rows is working, has unread, or has dated
// activity inside the Recent threshold; a row with no dated activity never
// holds its project up on its own (#1210). Every standing block comes before
// every other block, across environments and legacy blocks. Inside each of
// the two groups, environments stay together by name and key, ahead of legacy
// blocks; then the oldest active streak, including the project conversation,
// orders them. Names, device tags and project keys break ties. Rows inside
// keep the same anchor order and Recent rule as the ungrouped inbox.
//
// No DOM, no app imports — the wiring (core/inboxView.js) renders these.

import { projectEnvironmentIdentity, projectIdentityHtml } from "./environmentIdentity.js";
import { esc } from "./text.js";
import { ICON_CHEVRON_DOWN, ICON_CHEVRON_RIGHT, ICON_EYE_OFF, ICON_PLUS, ICON_MESSAGE_CIRCLE } from "./icons.js";
import {
  PROJECT_AGENT,
  TRACKER_TASK,
  byAnchor,
  clashingNames,
  dimDeviceHtml,
  workspaceIsRecent,
} from "./inbox.js";
import { statusDotHtml } from "./inboxStatusDot.js";
import { RECENT_AFTER_MS, longestActiveAnchor } from "./inboxOrdering.js";

/** What a block says instead of its machine's name when that machine cannot be
 *  asked anything: the reader's question about such a block is never "which
 *  laptop" but "why is nothing in here moving". A mark and nothing more — the
 *  block's controls are the same either way. */
export const OFFLINE_TAG = "Offline";

/** What a project is called: its name, or the bare id when the device has
 *  given it none. Minted here and read everywhere — the clash set, the block
 *  and the toolbar's menu row all have to agree on the same string. */
export const projectNameOf = (project) => project.name || project.id;

/** The bare project id a row names, whichever half of the app it came from: a
 *  feed row carries the wire's `project_id`, a rail entry the `projectId` the
 *  inbox normalized it to. Read here so the rest of this module never asks. */
const bareProjectIdOf = (row) => row.project_id || row.projectId || "";

/** The blocks' identity and names: every device's projects, plus one for any
 *  project a row names that its device has not listed — the row is still work,
 *  and it is still somewhere. Work rows and workspace rows are named the same
 *  way, because they name the same projects.
 *
 *  Keyed by the account-wide project key, never the bare id: both machines call
 *  their first project `proj-1`, and those are two projects. */
function projectsNamed(projects, rows) {
  const named = new Map(projects.map((project) => [project.projectKey, project]));
  for (const row of rows) {
    if (!row.projectKey || named.has(row.projectKey)) continue;
    const id = bareProjectIdOf(row);
    named.set(row.projectKey, { id, projectKey: row.projectKey, deviceId: row.deviceId, name: row.project || id });
  }
  return named;
}

/** What one row adds to its block's head. A watched task's unread is already
 *  on the workspace row or the project agent that wears it (#104). The task
 *  row exists for Needs you, but adds no count of its own. */
const rowUnreadCount = (entry) => entry.kind === TRACKER_TASK ? 0 : entry.unreadCount || 0;
const entryIsRunning = (entry) => !!entry?.working || entry?.state === "working";
const entryIsWatchedRunning = (entry) => entry?.watchedWorking ?? entryIsRunning(entry);

/** Activity the clock can age: a dated, uncleared row inside the Recent
 *  threshold. The inbox clock wakes at the same boundary (core/inboxClock.js). */
const rowHasFreshActivity = (entry, nowMs) => !entry.dismissed
  && Number.isFinite(entry.lastActivityMs) && nowMs - entry.lastActivityMs < RECENT_AFTER_MS;

/** Whether a block belongs in the upper group. The editor's held row keeps
 *  only its own partition: holding the block would pin a quiet project up. */
const blockStands = (block, rows, nowMs) => block.running || block.unread
  || rows.some((entry) => entryIsRunning(entry) || rowHasFreshActivity(entry, nowMs));

/** The project agent is listed here only while it has something to say:
 *  working, unread, or activity inside the Recent threshold (#1215). Quiet or
 *  never talked to, it leaves the block entirely — the head's Chat is the way
 *  in — and where it is listed it keeps the ordinary rows' place and partition. */
const listedOnProjectsFace = (nowMs) => (entry) => entry.kind !== PROJECT_AGENT
  || entryIsRunning(entry) || entry.unreadCount > 0 || !!entry.descendantUnread || rowHasFreshActivity(entry, nowMs);

function partitionProjectRows(rows, nowMs, heldActiveKey, origin) {
  const visible = listedOnProjectsFace(nowMs);
  const heldChat = origin && !origin.heading ? origin.key : null;
  const grouped = rows.filter((entry) => entry.key === heldChat || visible(entry)).sort(byAnchor);
  const heldRow = origin?.recent ? heldActiveKey : heldChat || heldActiveKey;
  const entries = [];
  const recent = [];
  for (const entry of grouped) {
    (workspaceIsRecent(entry, nowMs, heldRow) ? recent : entries).push(entry);
  }
  return { grouped, entries, recent };
}

/** Every listed row shares anchor ordering and Recent, including the agent. */
function workspaceBlockFor(project, rows, tag, nowMs, runningTaskProjectKeys, heldActiveKey, origin) {
  const agentEntry = rows.find((entry) => entry.kind === PROJECT_AGENT) || null;
  const { grouped, entries, recent } = partitionProjectRows(rows, nowMs, heldActiveKey, origin);
  const block = {
    key: `project:${project.projectKey}`,
    id: project.id,
    projectKey: project.projectKey,
    deviceId: project.deviceId,
    ...tag,
    name: projectNameOf(project),
    anchorMs: longestActiveAnchor(entries),
    isGit: project.is_git !== false,
    entries,
    recent,
    route: { name: "project", projectId: project.id, deviceId: project.deviceId },
    agentEntry,
    // A fold changes the head's dot but never its numeric contribution to
    // the toolbar (#183). Task rows are already counted by their owner row.
    unreadCount: grouped.reduce((total, entry) => total + rowUnreadCount(entry), 0),
    unread: grouped.some((entry) => entry.unreadCount > 0 || entry.descendantUnread),
    running: entryIsWatchedRunning(agentEntry) || grouped.some(entryIsWatchedRunning) || runningTaskProjectKeys.has(project.projectKey),
  };
  return { ...block, standing: blockStands(block, grouped, nowMs) };
}

/** The inbox's top badge (#183): every project's numeric unread total,
 *  including quiet workspace rows, independent of which heads are folded. */
export function projectsUnreadCount(entries = [], projects = []) {
  const { blocks } = workspaceProjectBlocks(entries, projects);
  return blocks.reduce((total, block) => total + block.unreadCount, 0);
}

/** Group the landing rail's workspace rows by the project they are in. A
 *  project belongs to one machine, so the grouping is by the account-wide
 *  project key and never by a name or a bare id: two machines each mint a
 *  `proj-1`, and two projects may share a name — which is what the device tag
 *  on the head is for. */
export function workspaceProjectBlocks(entries = [], projects = [], devices = [], offlineDeviceIds = null, nowMs = Date.now(), runningTaskProjectKeys = new Set(), heldActiveKey = null, environmentNavigation = {}, origin = null) {
  entries = visibleProjectRows(entries, projects);
  const named = projectsNamed(projects.filter(project => !projectIsArchived(project)), entries);
  const tags = deviceTags([...named.values()], devices, offlineDeviceIds);
  const blocks = [...named.values()].map((project) =>
    workspaceBlockFor(
      project,
      entries.filter((entry) => entry.projectKey === project.projectKey),
      tags.get(project.projectKey),
      nowMs,
      runningTaskProjectKeys,
      heldActiveKey,
      origin?.projectKey === project.projectKey ? origin : null,
    ),
  ).map(block => ({ ...block, environmentIdentity: projectEnvironmentIdentity(named.get(block.projectKey), [...named.values()], { ...environmentNavigation, devices }) }))
    .sort(compareProjectBlocks);
  return {
    unsorted: entries.filter((entry) => !entry.projectKey),
    blocks,
  };
}


/** Standing blocks first, across every environment (#1210); then each group
 *  keeps the environment order. */
function compareProjectBlocks(left, right) {
  return Number(right.standing) - Number(left.standing) || compareEnvironmentBlocks(left, right);
}

function compareEnvironmentBlocks(left, right) {
  const leftEnvironment = left.environmentIdentity;
  const rightEnvironment = right.environmentIdentity;
  if (leftEnvironment && rightEnvironment && leftEnvironment.key !== rightEnvironment.key) {
    return leftEnvironment.environmentName.localeCompare(rightEnvironment.environmentName)
      || leftEnvironment.key.localeCompare(rightEnvironment.key);
  }
  // Keep legacy blocks together in mixed accounts and compare streaks only
  // within the same environment or among legacy blocks.
  return Number(!!rightEnvironment) - Number(!!leftEnvironment)
    || byAnchor(left, right) || byProjectName(left, right);
}

/** The project names more than one device uses. A name that is the account's
 *  own says which project it is; one two machines both use does not, and its
 *  blocks say the device after it. */
const clashingProjectNames = (projects) => clashingNames(projects, projectNameOf);

/** What each project in a set wears to say which device it is on, by project
 *  key: the `{ clash, deviceName, offline }` deviceTagHtml reads. Whether a name
 *  needs its device said is a fact about the whole set, so the set is asked once
 *  and every project reads itself out of that one answer. The rail's blocks and
 *  the toolbar's menu rows are both minted here, so they wear the same tag.
 *
 *  `offlineDeviceIds` is the set of devices listed offline in the cache. The
 *  toolbar omits it to show project identity alone. */
export function deviceTags(projects, devices = [], offlineDeviceIds = null) {
  const clashes = clashingProjectNames(projects);
  const known = new Map(devices.map((device) => [device.id, device]));
  return new Map(
    projects.map((project) => [
      project.projectKey,
      {
        clash: clashes.has(projectNameOf(project)),
        deviceName: known.get(project.deviceId)?.name || null,
        offline: offlineDeviceIds?.has(project.deviceId) ?? false,
      },
    ]),
  );
}

/** The device a project is on, said after its name — only on a name two
 *  devices share, so an account with one device reads exactly as it always has.
 *  Takes anything carrying `{ clash, deviceName, offline }`: the rail's blocks
 *  and the toolbar's menu rows both wear it, and they wear the same tag.
 *
 *  Cached offline presence takes the device name's slot regardless of whether
 *  the project name is shared. */
const deviceTagOf = (project) => {
  if (project?.offline) return OFFLINE_TAG;
  return project?.clash ? project.deviceName || "" : "";
};

export function deviceTagHtml(project) {
  return dimDeviceHtml(deviceTagOf(project));
}

/** The toolbar's order and the rail's tie breaker: names and cached device
 * names use locale collation; account-wide keys settle remaining ties.
 *  Connection status changes the displayed tag, never the sort order. */
export function byProjectName(left, right) {
  return left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
    || (left.deviceName || "").localeCompare(right.deviceName || "", undefined, { sensitivity: "base" })
    || (left.projectKey || left.key).localeCompare(right.projectKey || right.key);
}

/**
 * Which machine each project's rows are to say they are on, by project key —
 * null where the name says which project it is on its own.
 *
 * Built from the same set of projects the blocks are, and by the same rule, so
 * a row and the block it sits in never disagree about whether a name needs its
 * machine said. Asked once for a whole list, so the row painters are handed the
 * answer rather than deciding it a row at a time.
 */
export function rowDeviceNames({ items = [], projects = [], devices = [] } = {}) {
  const tags = deviceTags([...projectsNamed(projects, items).values()], devices);
  return new Map([...tags].map(([key, tag]) => [key, tag.clash ? tag.deviceName : null]));
}

/** Whether a block stands folded: the user's saved choice (`folds`: project
 *  key → folded), else open. Quiet rows stay behind the block's Recent. */
export function blockIsFolded(block, folds) {
  return !!folds?.get(block.projectKey);
}

/** The chevron that folds a block shut and unfolds it again, saying which of
 *  those a press would do. A block with nothing inside it has nothing to fold,
 *  so its chevron is disabled rather than absent: the heads stay in line. */
function foldAttributes(block, folded) {
  const foldable = block.entries.length > 0 || block.recent.length > 0;
  return `type="button" data-project-fold="${esc(block.projectKey)}" aria-expanded="${!folded}" aria-label="${folded ? "Unfold" : "Fold"} ${esc(block.name)}"${foldable ? "" : " disabled"}`;
}

function foldButtonHtml(block, folded) {
  return `<button class="iconbtn inbox-fold" ${foldAttributes(block, folded)}>${folded ? ICON_CHEVRON_RIGHT : ICON_CHEVRON_DOWN}</button>`;
}

/**
 * Hide puts the block away. A machine that has gone leaves its projects
 * on the rail for ever: nothing can refresh them, nothing can be done in them,
 * and an account that has retired a laptop reads its blocks every day for work
 * it will never pick up again. So a block can be dropped — from the cache,
 * which is all it is once its machine has gone (core/projectHide.js).
 *
 * It is hide, not delete: nothing on the machine is touched, and the project
 * comes back the moment that machine lists it again. It is offered on every
 * block, whatever this tab knows about the machine right now: which controls a
 * block has is what the cache holds, never whether a session has landed yet. On
 * a machine that is answering it simply comes back on the next pass.
 */
const blockHideHtml = (block) =>
  `<button class="iconbtn inbox-project-hide" type="button" data-project-hide="${esc(block.projectKey)}" aria-label="Hide project ${esc(block.name)}" title="Hide project ${esc(block.name)}">${ICON_EYE_OFF}</button>`;

/** Chat opens the project agent's conversation, the same destination its row
 *  opens (#1215). It stands on every head, listed agent or not, and carries no
 *  state: the agent's news is on its row, which is listed while it has any. */
const blockChatHtml = (block) =>
  `<button class="iconbtn inbox-project-chat" type="button" data-project-chat="${esc(block.projectKey)}" aria-label="Chat" title="Chat">${ICON_MESSAGE_CIRCLE}</button>`;

/** The block's head: the chevron and name that fold its rows, Chat,
 *  Hide, the + that starts another workspace, and a folded status dot.
 *  Expanded blocks leave status on their rows; folded blocks summarize
 *  their hidden entries. `ui.folded` is the set of folded project keys. */
export function projectHeadHtml(block, ui = {}) {
  const folded = !!(ui.folded && ui.folded.has(block.projectKey));
  const dot = folded ? statusDotHtml({ running: block.running, unread: block.unread }) : "";
  const create = `<button class="iconbtn inbox-project-create" type="button" data-project-create="${esc(block.projectKey)}" aria-label="New workspace in ${esc(block.name)}" title="New workspace in ${esc(block.name)}">${ICON_PLUS}</button>`;
  const device = block.offline || !block.environmentIdentity
    ? deviceTagHtml(block) : dimDeviceHtml(block.environmentIdentity.deviceLabel);
  const name = block.environmentIdentity ? projectIdentityHtml(block.environmentIdentity) : esc(block.name);
  return `<div class="inbox-project-head">
    ${foldButtonHtml(block, folded)}
    <button class="inbox-project-name" ${foldAttributes(block, folded)}>${name}</button>
    <span class="inbox-project-tools">${blockChatHtml(block)}<span class="inbox-project-device">${device}</span><span class="inbox-project-actions">${blockHideHtml(block)}${create}</span></span>
    ${dot}
  </div>`;
}

/** One block: its head, and the container its rows are reconciled into. The
 *  rows are not rendered here — they are the wiring's keyed list, so a row
 *  keeps its element across paints the way every inbox row does. `ui`:
 *  { folded, activeProjectId } — the active block is the one holding the
 *  branch or task the route stands on. */
export function projectBlockHtml(block, ui = {}) {
  const classes = [
    "inbox-project",
    block.offline ? "inbox-offline" : "",
    ui.folded && ui.folded.has(block.projectKey) ? "inbox-folded" : "",
    ui.activeProjectId === block.projectKey ? "active" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<div class="${classes}" data-key="${esc(block.key)}" data-project="${esc(block.projectKey)}">${projectHeadHtml(
    block,
    ui,
  )}<div class="inbox-project-rows"></div></div>`;
}

/** The one control at the head of the projects face. */
