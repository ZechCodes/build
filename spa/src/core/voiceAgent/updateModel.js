// What counts as an update worth speaking, which ones have been said, and the
// words for them. Everything here is read off cached tasks and conversations.
import { agentDisplayName } from "../agentName.js";
import { isFailedReason } from "../agentRailModel.js";
import { bridgeTime } from "../bridgeClock.js";
import { conversationUnreadCount } from "../conversationUnread.js";
import { deviceKey } from "../deviceKey.js";
import { projectRosterRows } from "../projectRosterFeed.js";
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

export function taskUpdates({ deviceId, id: projectId }, tasks) {
  return tasks.flatMap((task) => {
    const entity = `task:${deviceKey(deviceId, projectId)}/${task.id}`;
    const facts = { entity, deviceId, unseen: taskUnseen(task), number: task.number,
      detail: `Task ${task.number}: ${task.title}`, agent: agentEntity(deviceId, task.assignee?.agent_id) };
    return Object.entries(taskVersions).flatMap(([kind, versionOf]) => {
      const version = versionOf(task);
      return version === null ? [] : [{ ...facts, kind, version, key: `${kind}:${entity}`,
        changedAt: taskChangedAt(kind, task) }];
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
  return projectRosterRows(view).flatMap((row) => (row.agents || []).flatMap((agent) => {
    const kind = agentKinds[agent.unread_reason];
    if (!kind || !isCurrentReport(agent)) return [];
    const entity = agentEntity(deviceId, agent.id);
    const version = reportedAt(kind, agent);
    return [{ entity, deviceId, agent: entity, kind, key: `${kind}:${entity}`, detail: agentDisplayName(agent),
      version, changedAt: agentChangedAt(row, agent, version),
      unseen: !row.muted && !row.dismissed && conversationUnreadCount(agent) > 0 }];
  }));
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
      return [...sources.values()].flatMap(({ waiting, updates }) => {
        const news = updates.filter(({ key, kind, unseen }) => waiting.has(key) && unseen && choices[kind] === "spoken");
        waiting.clear();
        return news;
      });
    },
  };
}

const NAMED_TASKS = 3;
const wording = {
  decision: { task: ["needs a decision", "need a decision"] },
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

/** One entry per task or agent, at its most urgent. A task speaks for the
 *  agent assigned to it. */
function withoutRepeats(updates) {
  const spokenFor = new Set(updates.filter(({ entity, agent }) => entity !== agent).map(({ agent }) => agent));
  const kept = new Map();
  for (const update of updates) {
    if (update.entity === update.agent && spokenFor.has(update.agent)) continue;
    if (!kept.has(update.entity)) kept.set(update.entity, update);
  }
  return [...kept.values()];
}

/** The words to speak and show. They hold only counts and task numbers: titles
 *  and names are other people's text, so those stay on screen, in `detail`. */
export function updateSummary(updates) {
  const urgency = SPOKEN_UPDATE_ROWS.map(({ key }) => key);
  const sorted = [...updates].sort((first, next) => urgency.indexOf(first.kind) - urgency.indexOf(next.kind));
  const entries = withoutRepeats(sorted);
  const sentences = urgency.flatMap((kind) => {
    const isTask = ({ entity, agent }) => entity !== agent;
    const ofKind = entries.filter((entry) => entry.kind === kind);
    const tasks = ofKind.filter(isTask);
    const agents = ofKind.filter((entry) => !isTask(entry));
    return [tasks.length && taskSentence(tasks, wording[kind].task),
      agents.length && agentSentence(agents, wording[kind].agent)].filter(Boolean);
  });
  return { text: sentences.join(" "), detail: entries.map(({ detail }) => detail).join("\n") };
}
