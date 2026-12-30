// What an alert is, and which alerts a place shows (#422).
//
// An alert is an update or an ask an agent, or Build, raised for the user:
// planning/v2/Alerts and Levels Contract.md. One cached collection per device
// (core/alertCache.js) feeds the panel, the bubbles and Needs you; the rules
// they share are here.
//
// No DOM, no app imports.

import { snoozeActive } from "./snooze.js";

export const isAsk = (alert) => alert?.kind === "ask";
export const isOpen = (alert) => alert?.state === "open";
export const heldByUser = (alert) => alert?.holder?.kind === "user";
export const isDetached = (alert) => Boolean(alert?.detached);

const raisedAt = (alert) => Date.parse(alert.created_at || "") || 0;

/** Newest first; the revision settles two raised in the same moment. */
export const newestFirst = (left, right) => raisedAt(right) - raisedAt(left) || right.revision - left.revision;

/** Asks before updates, newest first within each. */
export const inAlertOrder = (alerts) => [...alerts]
  .sort((left, right) => Number(isAsk(right)) - Number(isAsk(left)) || newestFirst(left, right));

// ─── The held collection ─────────────────────────────────────────────────────

/** Lay newer copies over the held ones; the higher revision always stands. */
export function mergeAlerts(held = {}, incoming = []) {
  const next = { ...held };
  for (const alert of incoming) {
    if (alert?.id && !(next[alert.id]?.revision >= alert.revision)) next[alert.id] = alert;
  }
  return next;
}

/** How many ended alerts a device keeps. Its messages and comments are cached
 *  with the alert as it was then, so these say how each one ended. */
export const ENDED_ALERTS_KEPT = 200;

const newestEnded = (alerts) => alerts.filter((alert) => !isOpen(alert))
  .sort((left, right) => right.revision - left.revision).slice(0, ENDED_ALERTS_KEPT);

/** What stands after a complete list read at `revision`: the listed alerts,
 *  every copy a push brought after the read, and the newest that have ended.
 *  `keeps` says which older open ones the list was not about. */
export function replaceOpenAlerts(held = {}, listed = [], revision = 0, keeps = () => false) {
  const alerts = Object.values(held);
  const kept = [...newestEnded(alerts), ...alerts.filter((alert) => alert.revision > revision || (isOpen(alert) && keeps(alert)))];
  return mergeAlerts(Object.fromEntries(kept.map((alert) => [alert.id, alert])), listed);
}

/** The alerts still open here: one whose answer or clear is on its way is not. */
export const openAlerts = ({ alerts = {}, pending = {} } = {}) =>
  Object.values(alerts).filter((alert) => isOpen(alert) && !pending[alert.id]);

// ─── Where an alert shows ────────────────────────────────────────────────────

// A task alert placed on an agent has no task_ids. Follow the cached links
// only in that case, stopping if records from different reads form a cycle.
function inTaskPanel({ source, place }, { taskId }, parents) {
  if (source?.kind !== "task") return false;
  if (source.task_id === taskId) return true;
  if (place?.task_ids?.length) return place.task_ids.includes(taskId);
  return hasAncestor(source.task_id, taskId, parents);
}

function hasAncestor(sourceId, taskId, parents) {
  const seen = new Set();
  for (let id = parents?.get(sourceId); id && !seen.has(id); id = parents.get(id)) {
    if (id === taskId) return true;
    seen.add(id);
  }
  return false;
}

/** An agent shows what counts there. A task shows what was raised there or below it. */
export const PANEL_PLACES = Object.freeze({
  agent: (alert, { agentId }) => alert.place?.agent_id === agentId,
  task: inTaskPanel,
});

export const showsInPanel = (alert, place, parents) => PANEL_PLACES[place.kind](alert, place, parents);

/** What a snooze is looked up by: the agent or task it was raised in. */
export const sourceKey = ({ source } = {}) =>
  (source?.kind === "task" ? `task:${source.task_id}` : `agent:${source?.agent_id}`);

/** Those that ask for the user's attention now, in Needs you and the bubbles. */
export const attentionAlerts = (alerts, snoozed = new Set(), now = Date.now()) =>
  alerts.filter((alert) => heldByUser(alert) && !snoozeActive(alert, now) && !snoozed.has(sourceKey(alert)));

/** Where an alert counts: the agent the bridge placed it on, else the task it
 *  asks from. Null for one that is on neither. */
export function placeKey({ place } = {}) {
  if (place?.agent_id) return `agent:${place.agent_id}`;
  return place?.task_ids?.length ? `task:${place.task_ids[0]}` : null;
}

/** Whether agents passed the alert up to the user (#579). The user holds others
 *  on a muted place only because no agent could. */
export const wasPassedUp = (alert) => heldByUser(alert) && Boolean(alert.surfaced?.length);

/** Whether an alert that asks for the user counts in any bubble. This is the
 *  one place that says so (#578): a muted agent or task brings the user
 *  nothing but what agents passed up from it, and one whose thread is gone has
 *  no row to explain it. Both stay in Needs you. `muted` holds the place keys
 *  at that level. */
export const countsInBubbles = (alert, muted) =>
  !isDetached(alert) && (wasPassedUp(alert) || !muted.has(placeKey(alert)));

// ─── Answers ─────────────────────────────────────────────────────────────────

export const MAX_ANSWER_BYTES = 4_000;
const encoder = new TextEncoder();
export const answerBytes = (text) => encoder.encode(text).length;

const optionsOf = (alert) => alert.options || [];
const chosenIn = (alert, optionIds = []) => optionsOf(alert).map(({ id }) => id).filter((id) => optionIds.includes(id));

/** What a press on an option leaves chosen. A single choice and a custom
 *  answer exclude each other, so choosing one sets the other aside. */
export function toggleOption(alert, draft, optionId) {
  const chosen = chosenIn(alert, draft.optionIds);
  const had = chosen.includes(optionId);
  if (alert.selection !== "multi") return { ...draft, optionIds: had ? [] : [optionId] };
  return { ...draft, optionIds: had ? chosen.filter((id) => id !== optionId) : chosenIn(alert, [...chosen, optionId]) };
}

/** What the draft would send, or why it cannot be sent. With one choice
 *  allowed, a chosen option is the answer and typed words wait in the draft. */
export function answerOf(alert, draft = {}) {
  const optionIds = chosenIn(alert, draft.optionIds);
  const text = wordsSent(alert, optionIds, draft);
  if (!optionIds.length && !text) return { problem: "empty" };
  if (answerBytes(text) > MAX_ANSWER_BYTES) return { problem: "too-long" };
  return { answer: { ...(optionIds.length ? { option_ids: optionIds } : {}), ...(text ? { text } : {}) } };
}

const wordsSent = (alert, optionIds, { text = "" }) =>
  (alert.selection === "multi" || !optionIds.length ? text.trim() : "");

export const draftHasAnswer = (draft) => Boolean(draft && ((draft.text || "").trim() || draft.optionIds?.length));

// ─── How an alert ended ──────────────────────────────────────────────────────

const REASONS = Object.freeze({
  by_raiser: "Withdrawn by the agent that raised it",
  condition_ended: "No longer needed",
  agent_removed: "Its agent was removed",
});

/** Who a resolution or a holder names, as the reader knows them. */
export function actorName(actor, nameOf = () => null) {
  if (actor?.kind === "user") return "you";
  if (actor?.kind === "build") return "Build";
  return nameOf(actor?.agent_id) || "an agent";
}

const ENDINGS = Object.freeze({
  answered: (alert, who) => `Answered by ${who}`,
  cleared: (alert, who) => `${isAsk(alert) ? "Dismissed" : "Cleared"} by ${who}`,
  withdrawn: (alert) => REASONS[alert.resolution?.reason] || "Withdrawn",
});

/** How it ended, in one line; "" while it is open. */
export function endingText(alert, nameOf) {
  return ENDINGS[alert?.state]?.(alert, actorName(alert.resolution?.by, nameOf)) || "";
}

/** The answer itself: the chosen labels, then any words. For an alert an
 *  agent cleared or withdrew, the words are its reason. */
export function resolutionDetail(alert) {
  const { option_ids: optionIds, text } = alert?.resolution || {};
  const labels = optionsOf(alert || {}).filter(({ id }) => optionIds?.includes(id)).map(({ label }) => label);
  return { labels, text: text || "" };
}

/** The same in one line. */
export function resolutionWords(alert) {
  const { labels, text } = resolutionDetail(alert);
  return [labels.join(", "), text].filter(Boolean).join(". ");
}

const ENDS_AS = Object.freeze({ answer: "answered", clear: "cleared" });

/** An open alert as it will stand once the reader's own write, still on its
 *  way, has arrived. */
export const endedByWrite = (alert, { verb, answer }) =>
  ({ ...alert, state: ENDS_AS[verb], resolution: { by: { kind: "user" }, ...answer } });
