import { environmentIdOf, environmentKeyOf } from "../environmentIdentity.js";
import { normalizedAgentName, projectAgentName } from "../agentName.js";
import { deviceKey } from "../deviceKey.js";
import { isFinished } from "../trackerModel.js";
import { taskConversationKey } from "../inboxConversations.js";
import { displayText } from "./displayText.js";
import { listedRequest } from "./requestText.js";

const PROJECT_AGENT = "Project Builder";
const LEGACY_PROJECT_AGENT = "Project agent";
const STARTED = new Set(["in_progress", "in_review"]);

const joined = (...parts) => parts.filter(Boolean).join(" · ");
export const taskTitle = ({ number, title, name = title }) => number ? `#${number} ${name}` : name;

/** Whether a row is in the place another row stands for. */
export const livesIn = (row, { place }) => ["deviceId", "environmentId", "projectId"]
  .every((part) => place[part] === undefined || place[part] === row.place[part]);

const deviceRow = ({ id, name }) => ({ kind: "device", key: `device:${id}`, name, device: name,
  place: { deviceId: id }, target: { kind: "device", deviceId: id } });

function environmentRow(row, device) {
  const place = { deviceId: row.deviceId, environmentId: environmentIdOf(row) };
  const name = row.name || place.environmentId;
  return { kind: "environment", key: `environment:${environmentKeyOf(row)}`, name, device, place,
    qualified: joined(name, device), target: { kind: "environment", deviceId: row.deviceId } };
}

const worker = (deviceId, projectId, id) => JSON.stringify([deviceId, projectId, id]);
/** Who has a task, to compare with `workersOf` an agent. */
export const assigneeOf = ({ project, task: { assignee } }) => assignee
  && worker(project.deviceId, project.id, assignee.agent_id ?? assignee.kind);
export const workersOf = ({ target }) => [target.agentId, target.projectAgent && "project_agent"].filter(Boolean)
  .map((id) => worker(target.deviceId, target.projectId, id));

/** Unfinished tasks by who has them, started ones first. */
function heldTasks(entries) {
  const held = Map.groupBy(entries.filter(({ task }) => task.assignee && !isFinished(task)), assigneeOf);
  for (const tasks of held.values()) tasks.sort((left, right) => STARTED.has(right.task.status) - STARTED.has(left.task.status));
  return held;
}

function taskWords(agent, held) {
  const [first, ...others] = workersOf(agent).flatMap((id) => held.get(id) ?? []);
  return first && `${taskTitle(first.task)}${others.length ? ` (and ${others.length} more)` : ""}`;
}

const agentStatus = ({ done, working }) => done ? "ended" : working ? "working" : "idle";

/** Preserve role-based addressing even when the coordinator has a chosen name. */
function projectAgentWords({ project, device, context }) {
  // The short role forms work as addresses. Including them in fuzzy
  // suggestions would rank “Kettle Recipes agent” ahead of “Recipe tester”.
  const projectName = normalizedAgentName(project);
  const legacyName = /(?:^| )bot$/i.test(projectName) ? projectName : `${projectName} Bot`;
  const exactAliases = [projectAgentName(project), `${project} agent`, legacyName,
    `${project}'s project builder`, `${project}'s project agent`];
  const aliases = [PROJECT_AGENT, LEGACY_PROJECT_AGENT].flatMap((role) =>
    [role, `${role} for ${project}`, `${project} ${role}`, `${role} for ${project} on ${device}`]);
  return { role: PROJECT_AGENT, context: joined(context, PROJECT_AGENT, LEGACY_PROJECT_AGENT, legacyName), aliases, exactAliases };
}

/** Tell apart rows that would otherwise read the same, by what else is known of them. */
function toldApart(rows) {
  const alike = Map.groupBy(rows, ({ qualified }) => qualified);
  return rows.map((row) => {
    if (alike.get(row.qualified).length === 1) return row;
    const lastActive = row.at ? new Date(row.at).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "";
    return { ...row, lastActive, qualified: joined(row.name, row.project, row.environment, row.device, row.workspace, row.task,
      lastActive && `last active ${lastActive}`) };
  });
}

const asksInTask = ({ task }) => task.has_pending_asks === true && !isFinished(task);

/** Rows that say where they live, so the model never has to guess which of two
 * same-named things is which. `asking(target)` says whether alerts have an ask
 * for the user there, and nothing on a device that keeps no alerts. */
export function placedRows(sources, { devices, projects, environments, taskLists, asking = () => undefined }) {
  const deviceNames = new Map(devices.map(({ id, name }) => [id, name]));
  const environmentRows = environments.map((row) => environmentRow(row, deviceNames.get(row.deviceId)));
  const environmentNames = new Map(environmentRows.map(({ key, name }) => [key, name]));
  const homes = new Map(projects.map((project) => [deviceKey(project.deviceId, project.id), project]));
  const entries = taskLists.flatMap(({ project, tasks }) => tasks.map((task) => ({ project, task })));
  const held = heldTasks(entries);

  function placed(row) {
    const { deviceId, projectId } = row.target;
    const home = homes.get(deviceKey(deviceId, projectId));
    const environmentId = home?.environment_id;
    return { ...row,
      device: deviceNames.get(deviceId) ?? "",
      environment: environmentNames.get(`environment:${deviceKey(deviceId, environmentId)}`) ?? home?.environment_name,
      project: home?.name || row.projectName || projectId,
      place: { deviceId, environmentId, projectId } };
  }

  const agents = toldApart(sources.agents.map(placed).map((row) => {
    const words = row.target.projectAgent ? projectAgentWords(row) : {};
    return { ...row, status: agentStatus(row.target), waiting: asking(row.target) ?? false, workspace: row.target.detail, task: taskWords(row, held), ...words,
      qualified: joined(row.name, row.project, row.device) };
  }));
  const workers = new Map(agents.flatMap((row) => workersOf(row).map((id) => [id, row.name])));
  const rawTasks = new Map(entries.map((entry) =>
    [taskConversationKey({ projectKey: entry.project.projectKey, taskId: entry.task.id }), entry]));
  const tasks = toldApart(sources.tasks.map(placed).map((row) => {
    const entry = rawTasks.get(row.key);
    return { ...row, waiting: asking(row.target) ?? asksInTask(entry), holder: assigneeOf(entry), assignee: workers.get(assigneeOf(entry)),
      qualified: joined(taskTitle(row), row.project, row.device) };
  }));
  return { agents, tasks, environments: environmentRows, devices: devices.map(deviceRow),
    projects: toldApart(sources.projects.map(placed).map((row) => ({ ...row, qualified: joined(row.name, row.device) }))),
    workspaces: toldApart(sources.workspaces.map(placed).map((row) => ({ ...row, qualified: joined(row.name, row.project, row.device) }))) };
}

const NAME_BYTES = 120;
// The bridge accepts 200 bytes of project name, plus the generated " Builder".
const PROJECT_AGENT_BYTES = 208;
const PLACE_BYTES = 64;
export const voiceRowName = row => displayText(row.name, (row.chat ?? row.target)?.projectAgent ? PROJECT_AGENT_BYTES : NAME_BYTES);

const text = (key, value, limit = PLACE_BYTES) => value ? { [key]: displayText(value, limit) } : null;
const PLACES = ["project", "environment", "device"];

/** What the model is given of a row: an ID to act on, what it is, where it lives.
 * `requestOf` says how much of a request to give. */
export function publicRow(row, ids, requestOf = listedRequest) {
  const where = PLACES.filter((place) => place !== row.kind).map((place) => text(place, row[place]));
  return Object.assign({ id: ids.of(row) },
    row.name && { name: voiceRowName(row) }, text("role", row.role), row.number && { number: row.number },
    text("status", row.status), row.waiting && { waiting_on_user: true }, row.requestId && row.text && requestOf(row),
    text("assignee", row.assignee, PROJECT_AGENT_BYTES), text("workspace", row.workspace), text("task", row.task, NAME_BYTES),
    ...where, text("last_active", row.lastActive));
}
