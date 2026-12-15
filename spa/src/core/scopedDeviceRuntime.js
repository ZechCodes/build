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

function runtimeAgent(held, incoming, complete) {
  if (!incoming) {
    return complete && (held.working || held.state === "live") ? { ...held, ...inactive, state: "idle" } : held;
  }
  if (!sameGeneration(held, incoming)) return held;
  const runtime = pick(held, incoming, agentFields);
  if (incoming.state && incoming.state !== "live") return { ...runtime, ...inactive };
  // A complete working observation from an older bridge uses the legacy color.
  if (Object.hasOwn(incoming, "working") && !Object.hasOwn(incoming, "turn_open")) delete runtime.turn_open;
  return runtime;
}

// Optional dates belong to the same digest. A partial activity update can
// end a completion hold, but only a full digest can report an empty chat.
function reconcileInboxDates(runtime, incoming, complete) {
  const dated = Object.hasOwn(incoming, "last_message_at");
  if (complete && !dated) delete runtime.last_message_at;
  if (incoming.working || ((dated || complete) && !Object.hasOwn(incoming, "ended_at"))) {
    delete runtime.ended_at;
  }
  return runtime;
}

function runtimeAgents(held, incoming, complete) {
  const byId = new Map(incoming.map((agent) => [agent.id, agent]));
  return held.map((agent) => {
    const observation = byId.get(agent.id);
    const next = runtimeAgent(agent, observation, complete);
    if (!observation || next === agent) return next;
    return reconcileInboxDates(next, observation, complete);
  });
}

function runtimeRow(held, incoming, complete = false) {
  if (!held) return null;
  const next = pick(held, incoming, rowFields);
  if (Array.isArray(held.agents) && Array.isArray(incoming.agents)) {
    next.agents = runtimeAgents(held.agents, incoming.agents, complete);
  }
  return changed(held, next);
}

function runtimeFeed(held, entityId, incoming, complete) {
  if (!held) return null;
  const next = { ...held };
  for (const field of FEED_COLLECTIONS) {
    if (Array.isArray(held[field])) next[field] = held[field].map((row) =>
      entityIdOf(row) === entityId ? runtimeRow(row, incoming, complete) || row : row);
  }
  return changed(held, next);
}

export function enrichDeviceRuntimeState(deviceId, entityId, incoming, active, { pushed = false, fence, complete = false } = {}) {
  const rowAddress = address(deviceId, "row", entityId);
  return mergeCachedRecordsTogether([rowAddress, address(deviceId, "feed"),
    address(deviceId, "project-agents", entityId)], ([row, feed, roster]) => {
    if (!active() || fence !== undefined && pushedSince(rowAddress, fence)) return null;
    if (pushed) notePush(rowAddress);
    return [runtimeRow(row?.value, incoming, complete), runtimeFeed(feed?.value, entityId, incoming, complete),
      runtimeRow(roster?.value, incoming, complete)];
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

function boardAgentObservations(deviceId, items) {
  const byOwner = new Map();
  for (const row of Array.isArray(items) ? items : []) {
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
    return next ? runtimeRow(held, next, next.kind !== "project") || held : held;
  }) };
}

function boardRuntimeWrites(held, observations, fence) {
  const observed = new Map();
  const writes = observations.flatMap(({ row, owner, rowAddress }, index) => {
    if (fence !== undefined && pushedSince(rowAddress, fence)) return [null, null];
    observed.set(owner, row);
    return [runtimeRow(held[index * 2]?.value, row, row.kind !== "project"),
      runtimeRow(held[index * 2 + 1]?.value, row)];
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
  const observations = boardAgentObservations(deviceId, pushed ? [] : incoming.items);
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
