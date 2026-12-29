// Voice gives one task to one agent (#2127). Assigning a task starts that agent
// on it, so the user is told so before they approve it.

import { refusedByBridge } from "../bridgeApi/v1/index.js";
import { sendTaskAction } from "../taskStatusMove.js";
import { taskStatus } from "../trackerModel.js";
import { taskIsBlocked } from "../trackerTaskReadiness.js";
import { voiceRpc } from "./dataReads.js";
import { isNamed, namedAnswer } from "./delivery.js";
import { displayText } from "./displayText.js";
import { LATE_CHANGE } from "./lateChange.js";
import { oneTask } from "./oneTask.js";
import { refused } from "./refusals.js";
import { agentNamed } from "./taskHolder.js";
import { GONE, NO_LONGER_FITS, NOT_REACHED, NOT_READ, REASON_BYTES, asShown, namedTask, readTaskNow, statusName, trackedSend } from "./taskMoves.js";
import { assigneeOf, taskTitle, workersOf } from "./voiceRows.js";
import { sameProject } from "./wholeTaskList.js";

const NOT_DONE = "Build could not assign it.";
const LATER = "once the tasks it waits for are finished";

/* ---- which agent ---- */

/** The agent of the task's project that was named. One of another project can't
 * have the task, and is said to be there. */
function agentFor(value, { project }, directory) {
  const { agent, refusal } = agentNamed(value, directory, { within: sameProject(project.target) });
  if (agent) return agent.row ? { agent } : { refusal: refused("assign_to_one_agent") };
  if (refusal.error === "ambiguous") return { refusal };
  const { row, named, choices } = directory.addressee(value);
  const other = row ?? (named && choices[0]);
  return { refusal: other ? refused("agent_in_other_project", { agent: other.name, theirs: other.project, project: project.name }) : refusal };
}

/** The agent as the bridge takes it. A project's own agent has no ID there. */
const assigneeFor = ({ target }) => target.projectAgent ? { kind: "project_agent" } : { kind: "agent", agent_id: target.agentId };

/** Who has the task now, in words. */
function holderName(entry, { sources }) {
  const { assignee } = entry.task;
  if (!assignee) return "nobody";
  if (assignee.kind === "user") return "you";
  return sources.agents.find((row) => workersOf(row).includes(assigneeOf(entry)))?.name ?? "another agent";
}

/* ---- sending it ---- */

const notAssigned = (reason, from, general = reason) =>
  namedAnswer(refused("not_assigned", reason), () => refused("not_assigned", general), from);

function whyNot(error, { count }, lifetime, from) {
  if (error.ended) return notAssigned(error.ended.reason, from);
  if (refusedByBridge(error)) return notAssigned(displayText(error.message, REASON_BYTES), from, NOT_DONE);
  if (count) return LATE_CHANGE;
  return notAssigned(lifetime.current() ? NOT_DONE : NOT_REACHED, from);
}

/** Assigns the task if its device still has it `asFound`, and says how that
 * ended. */
async function assign({ entry, row, asFound, told }, { lifetime, account, commit }) {
  const { project, task: { id: taskId, number } } = entry;
  const target = { deviceId: project.deviceId, projectId: project.id, taskId, number };
  const from = [project.deviceId];
  const known = await readTaskNow(target, number, lifetime);
  if (!known) return notAssigned(lifetime.current() ? NOT_READ : NOT_REACHED, from);
  if (!known.task) return notAssigned(GONE, from);
  if (!asFound(known.task)) return notAssigned(NO_LONGER_FITS, from);
  const send = trackedSend({ lifetime, commit }, known);
  try {
    const answer = await sendTaskAction(target, voiceRpc(target, account, send), (call) => call("tasks.assign", { task_id: taskId, assignee: assigneeFor(row) }));
    const isTheirs = answer?.task && workersOf(row).includes(assigneeOf({ project, task: answer.task }));
    return isTheirs ? told("assigned", { starts: answer.dispatch ? "now" : LATER }) : LATE_CHANGE;
  } catch (error) {
    return whyNot(error, send, lifetime, from);
  }
}

/* ---- the plan ---- */

async function planOf(args, directory, lifetime, account) {
  const { held, entry, isIt, refusal: noTask } = await oneTask(args, directory, lifetime);
  if (noTask) return noTask;
  const { agent, refusal: noAgent } = agentFor(args.agent, held, directory);
  if (noAgent) return noAgent;
  const { project, task } = entry;
  const { row } = agent;
  const { name, project: place, device } = directory.describe(row);
  const told = (status, more) => namedAnswer({ status, task: namedTask(entry), ...more, assigned_to: { agent: name, project: place, device } },
    () => ({ status, ...more }), [project.deviceId]);
  if (agent.has(assigneeOf(entry))) return told("already_assigned");
  const isBlocked = taskIsBlocked(task);
  const asFound = (now) => isIt(now) && asShown(task, now) && taskIsBlocked(now) === isBlocked
    && assigneeOf({ project, task: now }) === assigneeOf(entry);
  return {
    title: `Assign ${taskTitle(task)}`, target: row.qualified, confirmLabel: "Assign task", assigns: namedTask(entry),
    warning: isBlocked ? `This task waits for other tasks. ${row.name} starts work on it once they are finished.`
      : `${row.name} starts work on it right away.`,
    detail: `Status: ${statusName(taskStatus(task), held.columns)}\nAssigned now: ${holderName(entry, directory)}`,
    change: [project.deviceId, project.id, task.id, row.key],
    async revalidate() {
      const latest = (await directory.currentTasks(project)).find(({ id }) => id === task.id);
      return Boolean(latest && asFound(latest) && await directory.currentRow(row));
    },
    execute: (commit) => assign({ entry, row, asFound, told }, { lifetime, account, commit }),
  };
}

/** A refusal can name whatever voice was told of, and so is about all of its devices. */
export async function taskAssignPlan(args, directory, lifetime, account) {
  const plan = await planOf(args, directory, lifetime, account);
  return plan.error && !isNamed(plan) ? { ...plan, from: directory.devices.map(({ id }) => id) } : plan;
}
