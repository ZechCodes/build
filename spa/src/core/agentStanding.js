// How an agent stands, read from its roster record alone: failed, working,
// waiting for the reader, starting or idle. Pure, no DOM. The Agents overview
// says it in words; the Agents menu colours its robot by it.
import { AGENT_STARTING, isFailedReason } from "./agentRailModel.js";
import { agentWorkLabel, agentWorkMode } from "./agentRunning.js";
import { conversationUnreadCount } from "./conversationUnread.js";
import { unreadReasonText } from "./inbox.js";

/** What an agent whose own loop waits is running through (#216): the agents
 *  in its activity panel. */
export const agentsRunningText = (agent) => `${agent.agents_running} agent${agent.agents_running === 1 ? "" : "s"} running`;

/** The one word a waiting row wears, by what made it unread; the full sentence
 *  (core/inbox.js) is its tooltip. */
const WAITING_WORD = {
  agent_message: "Unread",
  done: "Finished",
  blocked: "Blocked",
  review_blocked: "Blocked",
  idle_unreported: "Went idle",
  interrupted: "Interrupted",
  merged: "Merged",
  abandoned: "Abandoned",
};

export const OVERVIEW_STATES = Object.freeze({
  working: "working", waiting: "waiting", error: "error", starting: "starting", idle: "idle",
});

const failedStart = (agent) => (agent.start_error
  ? { state: OVERVIEW_STATES.error, word: "Failed to start", detail: String(agent.start_error) } : null);
const failedRun = (agent) => (conversationUnreadCount(agent) > 0 && isFailedReason(agent.unread_reason)
  ? { state: OVERVIEW_STATES.error, word: "Failed", detail: unreadReasonText(agent.unread_reason, "agent") } : null);
const waitingOnReader = (agent) => (conversationUnreadCount(agent) > 0
  ? { state: OVERVIEW_STATES.waiting, word: WAITING_WORD[agent.unread_reason] || "Unread",
    detail: unreadReasonText(agent.unread_reason, "agent") || `${agent.unread_count} unread` } : null);
function workingNow(agent) {
  const mode = agentWorkMode(agent);
  if (!mode) return null;
  if (mode === "background") return { state: OVERVIEW_STATES.working, word: "Background", detail: agentWorkLabel(mode) };
  return { state: OVERVIEW_STATES.working, word: "Working", detail: agent.working ? "Working now" : agentsRunningText(agent) };
}
const startingUp = (agent) => (agent.state === AGENT_STARTING
  ? { state: OVERVIEW_STATES.starting, word: "Starting", detail: "Starting a session" } : null);
const IDLE = Object.freeze({ state: OVERVIEW_STATES.idle, word: "Idle", detail: "" });

/** The readings in the order they win: a failed start is the thing to know
 *  whatever else the agent has said, then a failed run, then work in flight,
 *  then what is waiting for the reader, then a session on its way. Work in
 *  flight beats the waiting word because that word is from before this run: an
 *  agent that finished and was handed more is working, not "Finished" (#201).
 *  Its unread still counts on the row and the workspace heading. */
const STATE_READINGS = [failedStart, failedRun, workingNow, waitingOnReader, startingUp];

/** How an agent stands: `state` is one of
 *  OVERVIEW_STATES, `word` the short label the row wears, `detail` the longer
 *  sentence behind it. */
export function overviewState(agent) {
  const standing = agent || {};
  for (const read of STATE_READINGS) {
    const reading = read(standing);
    if (reading) return reading;
  }
  return IDLE;
}
