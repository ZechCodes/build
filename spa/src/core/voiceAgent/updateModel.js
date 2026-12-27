// What counts as an update worth speaking, which ones have been said, and the
// words for them. Everything here is read off cached tasks, conversations and
// alerts.
import { agentDisplayName, projectAgentName } from "../agentName.js";
import { isFailedReason } from "../agentRailModel.js";
import { isAsk } from "../alertModel.js";
import { bridgeTime } from "../bridgeClock.js";
import { conversationUnreadCount } from "../conversationUnread.js";
import { deviceKey } from "../deviceKey.js";
import { cachedProjectPin, projectRosterRows } from "../projectRosterFeed.js";
import { snoozeActive } from "../snooze.js";
import { isPullRequestTask, taskStatus } from "../trackerModel.js";
import { taskIsBlocked } from "../trackerTaskReadiness.js";
import { SPOKEN_UPDATE_ROWS } from "./updateRows.js";

// Each reads a task's version of one kind of update, or null when it has none.
// An empty version is a standing state: leaving it and coming back is news.
const taskVersions = {
  decision: (task) => task.has_pending_asks === true ? String(task.ask_resolution ?? "none") : null,
  blocker: (task) => taskIsBlocked(task) ? "" : null,
  review: (task) => isPullRequestTask(task) ? openRevision(task.review_summary) : standing(taskStatus(task) === "in_review"),
  finished: (task) => taskStatus(task) === "done" ? String(task.done_at ?? "") : null,
};
const standing = (holds) => holds ? "" : null;
const openRevision = ({ status, latest_published_snapshot_id: revision }) =>
  status === "open" ? String(revision ?? "") : null;

/** The latest of some bridge timestamps, or 0 when none can be read. */
const latest = (...times) => Math.max(...times.map((time) => Date.parse(time) || 0));
const taskChangedAt = (kind, task) => latest((kind === "finished" && task.done_at) || task.updated_at);

// The unread count leaves out what the user did, so their own changes are not news.
const taskUnseen = (task) => task.watched === true && !snoozeActive(task) && Number(task.unread_count) > 0;

const taskEntity = (deviceId, projectId, taskId) => `task:${deviceKey(deviceId, projectId)}/${taskId}`;
const taskLabel = ({ number, title }) => `Task ${number}: ${title}`;
// What an open ask can already speak for: a task's review, or an agent's message.
const reviewItem = (entity) => `review:${entity}`;
const messageItem = (entity, sentAt) => `message:${entity}@${sentAt}`;

/** On a device that keeps alerts, a task's asks are `askUpdates`' to report. */
export function taskUpdates({ deviceId, id: projectId }, tasks, { keepsAlerts = false } = {}) {
  const { decision, ...work } = taskVersions;
  const kinds = Object.entries(keepsAlerts ? work : { decision, ...work });
  return tasks.flatMap((task) => {
    const entity = taskEntity(deviceId, projectId, task.id);
    const facts = { entity, deviceId, unseen: taskUnseen(task), number: task.number,
      detail: taskLabel(task), agent: agentEntity(deviceId, task.assignee?.agent_id) };
    return kinds.flatMap(([kind, versionOf]) => {
      const version = versionOf(task);
      return version === null ? [] : [{ ...facts, kind, version, key: `${kind}:${entity}`,
        changedAt: taskChangedAt(kind, task), ...(kind === "review" && { item: reviewItem(entity) }) }];
    });
  });
}

const agentEntity = (deviceId, agentId) => agentId ? `agent:${deviceId}/${agentId}` : null;
const agentKinds = { done: "finished", blocked: "blocker", review_blocked: "blocker",
  run_failed: "blocker", stage_failed: "blocker", recovery_failed: "blocker" };
// Anything but a failure is from before the run in flight.
const isCurrentReport = ({ working, unread_reason: reason }) => !working || isFailedReason(reason);

const reportedAt = (kind, agent) => String((kind === "finished" && agent.ended_at) || agent.last_message_at || "");
// A failure sends no message. The bridge dates it on the agent's row.
const agentChangedAt = (row, agent, reported) => isFailedReason(agent.unread_reason)
  ? latest(row.last_activity, agent.last_context_at, reported) : latest(reported);

/** `view` is the device's own part of the feed. */
export function agentUpdates(deviceId, view) {
  const coordinators = new Map();
  for (const project of view.projects || []) {
    const pin = cachedProjectPin(project, view.items);
    if (pin) coordinators.set(pin.id, projectAgentName(project.name, pin));
  }
  return projectRosterRows(view).flatMap((row) => (row.agents || []).flatMap((agent) => {
    const kind = agentKinds[agent.unread_reason];
    if (!kind || !isCurrentReport(agent)) return [];
    const entity = agentEntity(deviceId, agent.id);
    const version = reportedAt(kind, agent);
    return [{ entity, deviceId, agent: entity, kind, key: `${kind}:${entity}`, detail: coordinators.get(agent.id) || agentDisplayName(agent),
      version, changedAt: agentChangedAt(row, agent, version),
      // A failure sends no message, so the last one is not what it is about.
      ...(!isFailedReason(agent.unread_reason) && { item: messageItem(entity, agent.last_message_at) }),
      unseen: !row.muted && !row.dismissed && conversationUnreadCount(agent) > 0 }];
  }));
}

// Where an ask was raised, and what else in the cache is that same thing.
const askSources = {
  task: (deviceId, { source, place, title, raised_by: raiser }) => {
    const entity = taskEntity(deviceId, place?.project_id, source.task_id);
    return { entity, agent: agentEntity(deviceId, raiser?.agent_id), number: source.number,
      detail: taskLabel({ number: source.number, title }), ...(raiser?.kind === "build" && { item: reviewItem(entity) }) };
  },
  agent: (deviceId, { source, title, created_at: sentAt }) => {
    const entity = agentEntity(deviceId, source.agent_id);
    return { entity, agent: entity, detail: title, item: messageItem(entity, sentAt) };
  },
};

/** The asks among a device's `alerts`. Each is news once, by its own ID. */
export const askUpdates = (deviceId, alerts) => alerts.filter(isAsk).map((alert) => ({
  ...askSources[alert.source.kind](deviceId, alert), deviceId, kind: "decision", alertId: alert.id,
  key: `ask:${deviceId}/${alert.id}`, version: alert.id, changedAt: latest(alert.created_at, alert.surfaced?.at(-1)?.at), unseen: true }));

/** Whether an open ask that voice speaks is already about the same thing. */
function spokenForByAsk(updates, choices) {
  const asked = new Set(updates.filter(({ alertId, kind }) => alertId && choices[kind] === "spoken").map(({ item }) => item));
  return ({ alertId, item }) => !alertId && item !== undefined && asked.has(item);
}

/** Remembers what each source held, so an update is news once. A source's
 *  first read is where it starts, and says nothing. Neither does anything that
 *  last changed before `startedAt`: a list catching up brings old work too. */
export function createUpdateLedger(startedAt) {
  const sources = new Map();
  const isNews = ({ unseen, deviceId, changedAt }) => unseen && changedAt > bridgeTime(deviceId, startedAt);

  function note(held, update) {
    if (isNews(update) && held.versions.get(update.key) !== update.version) held.waiting.add(update.key);
    held.versions.set(update.key, update.version);
  }

  function begin(source, updates) {
    const versions = new Map(updates.map(({ key, version }) => [key, version]));
    sources.set(source, { versions, waiting: new Set(), updates });
  }

  function record(source, updates) {
    const held = sources.get(source);
    if (!held) { begin(source, updates); return; }
    held.updates = updates;
    const present = new Set(updates.map(({ key }) => key));
    for (const [key, version] of held.versions) {
      if (version === "" && !present.has(key)) held.versions.delete(key);
    }
    for (const update of updates) note(held, update);
  }

  return {
    record,
    forget: (source) => { sources.delete(source); },
    waiting: () => [...sources.values()].some(({ waiting }) => waiting.size > 0),
    /** Everything waiting that still holds and is wanted. The rest is dropped. */
    take(choices) {
      const held = [...sources.values()];
      const isRepeat = spokenForByAsk(held.flatMap(({ updates }) => updates), choices);
      return held.flatMap(({ waiting, updates }) => {
        const news = updates.filter((update) => waiting.has(update.key) && update.unseen
          && choices[update.kind] === "spoken" && !isRepeat(update));
        waiting.clear();
        return news;
      });
    },
  };
}

const NAMED_TASKS = 3;
const wording = {
  decision: { task: ["needs a decision", "need a decision"], agent: ["needs a decision", "need a decision"] },
  blocker: { task: ["is blocked", "are blocked"], agent: ["needs attention", "need attention"] },
  review: { task: ["is ready for review", "are ready for review"] },
  finished: { task: ["is finished", "are finished"], agent: ["is finished", "are finished"] },
};
const listOf = (numbers) => numbers.length < 2 ? String(numbers[0])
  : `${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}`;

function taskSentence(tasks, [one, many]) {
  if (tasks.length === 1) return `Task ${tasks[0].number} ${one}.`;
  if (tasks.length > NAMED_TASKS) return `${tasks.length} tasks ${many}.`;
  return `Tasks ${listOf(tasks.map(({ number }) => number))} ${many}.`;
}
const agentSentence = (agents, [one, many]) =>
  agents.length === 1 ? `An agent ${one}.` : `${agents.length} agents ${many}.`;

/** Asks to count and not to place: a burst, or several from one task or agent. */
const asksToCount = (asks) =>
  asks.length > NAMED_TASKS || new Set(asks.map(({ entity }) => entity)).size < asks.length ? asks.length : 0;

/** One entry per task or agent, at its most urgent. A task speaks for the
 *  agent assigned to it, except for what that agent asks. */
function withoutRepeats(updates) {
  const spokenFor = new Set(updates.filter(({ entity, agent }) => entity !== agent).map(({ agent }) => agent));
  const kept = new Map();
  for (const update of updates) {
    if (!update.alertId && update.entity === update.agent && spokenFor.has(update.agent)) continue;
    if (!kept.has(update.entity)) kept.set(update.entity, update);
  }
  return [...kept.values()];
}

/** The words to speak and show, asks first. They hold only counts and task numbers: titles
 *  and names are other people's text, so those stay on screen, in `detail`. */
export function updateSummary(updates) {
  const urgency = SPOKEN_UPDATE_ROWS.map(({ key }) => key);
  const sorted = [...updates].sort((first, next) => urgency.indexOf(first.kind) - urgency.indexOf(next.kind));
  const entries = withoutRepeats(sorted);
  const counted = asksToCount(updates.filter(({ alertId }) => alertId));
  const placed = entries.filter(({ alertId }) => !(counted && alertId));
  const sentences = urgency.flatMap((kind) => {
    const isTask = ({ entity, agent }) => entity !== agent;
    const ofKind = placed.filter((entry) => entry.kind === kind);
    const tasks = ofKind.filter(isTask);
    const agents = ofKind.filter((entry) => !isTask(entry));
    return [tasks.length && taskSentence(tasks, wording[kind].task),
      agents.length && agentSentence(agents, wording[kind].agent)].filter(Boolean);
  });
  if (counted) sentences.unshift(`${counted} new requests are waiting for you.`);
  return { text: sentences.join(" "), detail: entries.map(({ detail }) => detail).join("\n") };
}
