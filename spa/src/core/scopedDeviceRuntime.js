// Device journals own durable facts. Legacy pushes can still enrich existing
// projections with process observations and message dates absent from the journal.
import { mergeCachedRecordsTogether } from "./localCache.js";
import { entityIdOf } from "./entityId.js";
import { FEED_COLLECTIONS, stampRow } from "./feedMerge.js";
import { notePush, pushedSince } from "./pushFence.js";
import { deviceRuntimeRowFields as rowFields, deviceRuntimeAgentFields as agentFields,
  deviceRuntimeWorkspaceFields as workspaceFields, deviceRuntimeLifecycleFields as lifecycleRuntimeFields } from "./scopedDeviceFields.js";
const address = (deviceId, kind, entityId = "") => ({ deviceId, entityId, kind });
const changed = (before, after) => JSON.stringify(before) !== JSON.stringify(after) ? after : null;
const pick = (held, incoming, fields) => ({ ...held,
  ...Object.fromEntries(fields.filter((field) => Object.hasOwn(incoming, field)).map((field) => [field, incoming[field]])),
});
const sameGeneration = (left, right) => left.thread_id === right.thread_id
  && String(left.thread_generation_revision ?? "") === String(right.thread_generation_revision ?? "");

const inactive = { working: false, working_time: null, turn_open: false };

function reconcileSessionObservation(runtime, held, incoming) {
  const replacedSession = Object.hasOwn(incoming, "surface_session_generation")
    && incoming.surface_session_generation !== held.surface_session_generation;
  if (replacedSession) {
    if (!Object.hasOwn(incoming, "surfaces")) delete runtime.surfaces;
    if (!Object.hasOwn(incoming, "rejected_model")) delete runtime.rejected_model;
  }
  const replacesActivity = replacedSession || Object.hasOwn(incoming, "surfaces");
  if (replacesActivity && !Object.hasOwn(incoming, "surface_activity")) delete runtime.surface_activity;
  return runtime;
}

function inactiveAgent(runtime) {
  const stopped = { ...runtime, ...inactive };
  delete stopped.rejected_model;
  return stopped;
}

function absentRuntimeAgent(held, complete) {
  if (!complete || (!held.working && held.state !== "live" && !Object.hasOwn(held, "rejected_model"))) return held;
  const stopped = inactiveAgent({ ...held, state: "idle" });
  delete stopped.surface_activity;
  return stopped;
}

function runtimeAgent(held, incoming, complete) {
  if (!incoming) return absentRuntimeAgent(held, complete);
  if (!sameGeneration(held, incoming)) return held;
  const runtime = reconcileSessionObservation(pick(held, incoming, agentFields), held, incoming);
  if (incoming.state && incoming.state !== "live") return inactiveAgent(runtime);
  if (incoming.working === false) runtime.working_time = null;
  // A complete working observation from an older bridge uses the legacy color.
  if (Object.hasOwn(incoming, "working") && !Object.hasOwn(incoming, "turn_open")) delete runtime.turn_open;
  return runtime;
}

// Optional dates belong to the same digest. A partial activity update can
// end a completion hold, but only a full digest can report an empty chat.
function reconcileDigestObservations(runtime, incoming, complete) {
  const dated = Object.hasOwn(incoming, "last_message_at");
  if (complete && !dated) delete runtime.last_message_at;
  if (complete && !Object.hasOwn(incoming, "rejected_model")) delete runtime.rejected_model;
  if (incoming.working || ((dated || complete) && !Object.hasOwn(incoming, "ended_at"))) {
    delete runtime.ended_at;
  }
  return runtime;
}

// A project board row has a full digest for the pin, but no workers.
// Missing dates on that digest clear old dates. Missing workers stay put.
function runtimeAgents(held, incoming, { completeRoster, completeDigests }) {
  const byId = new Map(incoming.map((agent) => [agent.id, agent]));
  return held.map((agent) => {
    const observation = byId.get(agent.id);
    const next = runtimeAgent(agent, observation, completeRoster);
    if (!observation || next === agent) return next;
    return reconcileDigestObservations(next, observation, completeDigests);
  });
}

function runtimeRow(held, incoming, coverage) {
  if (!held) return null;
  const next = pick(held, incoming, rowFields);
  if (Array.isArray(held.agents) && Array.isArray(incoming.agents)) {
    next.agents = runtimeAgents(held.agents, incoming.agents, coverage);
  }
  return changed(held, next);
}

function runtimeFeed(held, entityId, incoming, coverage) {
  if (!held) return null;
  const next = { ...held };
  for (const field of FEED_COLLECTIONS) {
    if (Array.isArray(held[field])) next[field] = held[field].map((row) =>
      entityIdOf(row) === entityId ? runtimeRow(row, incoming, coverage) || row : row);
  }
  return changed(held, next);
}

const isProjectOwner = (row, roster) => row?.kind === "project" || Boolean(roster);

export function enrichDeviceRuntimeState(deviceId, entityId, incoming, active, { pushed = false, fence, complete = false, markPush = pushed } = {}) {
  const rowAddress = address(deviceId, "row", entityId);
  return mergeCachedRecordsTogether([rowAddress, address(deviceId, "feed"),
    address(deviceId, "project-agents", entityId)], ([row, feed, roster]) => {
    const current = row?.value, projectRoster = roster?.value;
    if (!active(projectRoster) || fence !== undefined && pushedSince(rowAddress, fence)) return null;
    if (markPush) notePush(rowAddress);
    // The wire calls project state pushes "branch" and carries only the pin.
    const coverage = { completeDigests: complete, completeRoster: complete && !(pushed && isProjectOwner(current, projectRoster)) };
    return [runtimeRow(current, incoming, coverage), runtimeFeed(feed?.value, entityId, incoming, coverage),
      runtimeRow(projectRoster, incoming, coverage)];
  });
}

function runtimeWorkspace(held, incoming) {
  const next = pick(held, incoming, workspaceFields);
  if (incoming.lifecycle && typeof incoming.lifecycle === "object") {
    next.lifecycle = pick(held.lifecycle, incoming.lifecycle, lifecycleRuntimeFields);
  }
  return next;
}

function runtimeWorkspaces(held, incoming) {
  const byId = new Map(incoming.map((workspace) => [workspace.id || workspace.workspace_id, workspace]));
  return held.map((workspace) => {
    const next = byId.get(workspace.id || workspace.workspace_id);
    return next ? runtimeWorkspace(workspace, next) : workspace;
  });
}

const runtimeBoardCollections = { pending: "pending", external_worktrees: "externalWorktrees", plans: "plans", runs: "runs" };
export const hasDeviceRuntimeCollections = (incoming) => Object.keys(runtimeBoardCollections).some((field) => Array.isArray(incoming[field]));

function boardAgentObservations(deviceId, board) {
  const byOwner = new Map();
  // Runs include unwatched workspaces. Prefer the item where both are
  // present because its digest also includes the detailed surface state.
  const rows = [board.runs, board.items].filter(Array.isArray).flat();
  for (const row of rows) {
    const owner = entityIdOf(row);
    if (owner && Array.isArray(row.agents)) byOwner.set(owner, row);
  }
  return [...byOwner].map(([owner, row]) => ({
    row, owner, rowAddress: address(deviceId, "row", owner), rosterAddress: address(deviceId, "project-agents", owner),
  }));
}

function runtimeBoardItems(feed, observed) {
  if (!Array.isArray(feed?.items) || !observed.size) return feed;
  return { ...feed, items: feed.items.map((held) => {
    const next = observed.get(entityIdOf(held));
    return next ? runtimeRow(held, next.row, next.coverage) || held : held;
  }) };
}

function boardRuntimeWrites(held, observations, fence) {
  const observed = new Map();
  const writes = observations.flatMap(({ row, owner, rowAddress }, index) => {
    if (fence !== undefined && pushedSince(rowAddress, fence)) return [null, null];
    const current = held[index * 2]?.value, roster = held[index * 2 + 1]?.value;
    const coverage = { completeDigests: true, completeRoster: row.kind !== "project" && !isProjectOwner(current, roster) };
    observed.set(owner, { row, coverage });
    return [runtimeRow(current, row, coverage), runtimeRow(roster, row, coverage)];
  });
  return { observed, writes };
}

// Run bodies still supply review goal/state/base facts. Their conversation
// digests must never compete with device-owned rosters, read marks or sessions.
const runConversationFields = new Set(["agents", "pinned_agent_id", "owned_conversation", "thread", "thread_id",
  "thread_generation_revision", "generation_revision", "read_through_sequence", "watch_started_after", "last_sequence",
  "item_count", "last_event", "agent_id", "conversation_id", "session_started_ms", "last_activity_ms", "retained_last_activity_ms",
  "anchor", "last_activity", "needs_attention", "unread", "unread_count", "unread_reason", "muted", "dismissed", "attention"]);
const runtimeRunBody = (row) => Object.fromEntries(Object.entries(row).filter(([field]) => !runConversationFields.has(field)));

function boardWorkspaceObservations(incoming) {
  const rows = new Map((incoming.workspaces || []).map((row) => [row.id || row.workspace_id, row]));
  for (const summary of incoming.workspace_summaries || []) {
    rows.set(summary.workspace_id, { ...rows.get(summary.workspace_id), workspace_id: summary.workspace_id,
      work_summary: summary.work_summary, can_finish: summary.can_finish === true, finish_blockers: summary.finish_blockers || [] });
  }
  return [...rows.values()];
}

function runtimeBoardFeed(held, incoming, deviceId, workspaces, agentRows) {
  const feed = runtimeBoardItems(held, agentRows);
  const next = { ...feed };
  let observed = feed !== held;
  for (const [wire, field] of Object.entries(runtimeBoardCollections)) {
    if (!Array.isArray(incoming[wire])) continue;
    next[field] = incoming[wire].map((row) => stampRow(field === "runs" ? runtimeRunBody(row) : row, deviceId));
    observed = true;
  }
  if (Array.isArray(held?.workspaces) && workspaces.length) {
    next.workspaces = runtimeWorkspaces(held.workspaces, workspaces);
    observed = true;
  }
  return observed ? changed(held, next) : null;
}

/** Runtime board observations own no device membership. Missing properties
 * are partial pushes; only a present array (including []) replaces its field. */
export function enrichDeviceRuntimeBoard(deviceId, incoming, active, { fence, pushed = false } = {}) {
  const feedAddress = address(deviceId, "feed");
  const observations = pushed ? [] : boardAgentObservations(deviceId, incoming);
  const agentAddresses = observations.flatMap(({ rowAddress, rosterAddress }) => [rowAddress, rosterAddress]);
  return mergeCachedRecordsTogether([address(deviceId, "workspaces"), feedAddress, ...agentAddresses], ([workspaces, feed, ...agents]) => {
    if (!active() || fence !== undefined && pushedSince(feedAddress, fence)) return null;
    const rows = workspaces?.value, view = feed?.value;
    const work = boardWorkspaceObservations(incoming);
    const { observed, writes } = boardRuntimeWrites(agents, observations, fence);
    const nextFeed = runtimeBoardFeed(view, incoming, deviceId, work, observed);
    if (nextFeed && pushed) notePush(feedAddress);
    return [Array.isArray(rows) && work.length ? changed(rows, runtimeWorkspaces(rows, work)) : null, nextFeed, ...writes];
  });
}
