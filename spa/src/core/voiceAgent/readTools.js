import { readCached } from "../localCache.js";
import { environmentsAddress, readCachedEnvironments } from "../environmentCache.js";
import { searchResults } from "../globalSearchModel.js";
import { createTaskLookupReader } from "../taskAggregateReads.js";
import { knownDeviceContext } from "../deviceContexts.js";
import { taskConversationKey } from "../inboxConversations.js";
import { inboxTaskRoute } from "../watchedTaskRows.js";
import { currentBuildContext, displayText, fromDevices, PAGE_SIZE, voiceDeviceName } from "./context.js";
import { isRequest } from "./pendingRequests.js";
import { refused } from "./refusals.js";
import { pendingTaskAsks, readTask, recentMessages, reviewChanges, reviewDirectoryName, reviewMetadata, taskDetail, voiceRpc } from "./dataReads.js";

const page = (rows, at, describe = (value) => value) => {
  const start = at ?? 0;
  const end = start + PAGE_SIZE;
  return { rows: rows.slice(start, end).map(describe), ...(rows.length > end ? { next_offset: end } : {}) };
};

const searchRows = (directory, tab, args, sources = directory.sources) => {
  const result = searchResults(sources, { tab, query: args.query });
  const rows = result.sections.flatMap((section) => section.rows);
  return page(rows, args.offset, directory.describe);
};

const coverage = (directory) => ({
  incomplete: !directory.projectsKnown || !directory.tasksKnown,
  missing_projects: directory.missingProjects,
});

const cachedResult = (value) => ({ status: "looked_up", cached: true, ...value });
/** `onShared` in a result runs once voice is really given the rest of it. */
const lookedUp = (title, target, load) => ({
  title, target, execute: async (commit) => {
    const { onShared, ...result } = await load(commit) ?? {};
    return commit(() => {
      if (result.error) return result;
      onShared?.();
      return { status: "looked_up", ...result };
    });
  },
});

async function environments(directory, offset) {
  const lists = await fromDevices(directory.devices.map(({ id }) => id), async (id) => {
    const known = await readCached(environmentsAddress(id));
    return { rows: await readCachedEnvironments(id), known: Array.isArray(known?.value), device: voiceDeviceName(id) };
  });
  const rows = lists.flatMap(({ rows, device }) => (rows ?? []).map((row) => ({
    name: displayText(row.name), device: displayText(device, 64),
  })));
  return cachedResult({ ...page(rows, offset), incomplete: lists.some(({ known }) => !known) });
}

const exactNumber = (text) => /^#?[1-9]\d{0,8}$/u.test(text ?? "") ? Number(text.replace("#", "")) : null;

const inProject = ({ target: project }) => ({ target }) =>
  target.deviceId === project.deviceId && target.projectId === project.projectId;

async function pointTask(project, number, directory, lifetime, commit) {
  const scope = { deviceId: project.target.deviceId, projectId: project.target.projectId };
  const context = knownDeviceContext(scope.deviceId);
  const reader = createTaskLookupReader({ scope, callRpc: voiceRpc(scope, lifetime, commit),
    capabilities: () => context?.adapter?.capabilities?.tasks, sessionOf: () => context?.session, active: lifetime.current });
  await reader.refresh(number);
  const result = await reader.read(number);
  if (result.status !== "found") return { status: "looked_up", rows: [], incomplete: result.status === "unknown" };
  const { task } = result;
  const listed = directory.sources.tasks.filter(inProject(project)).find(({ target }) => target.taskId === task.id);
  const row = listed ?? pointedRow(project, task);
  if (!listed) directory.remember(row);
  return { status: "looked_up", rows: [directory.describe(row)], incomplete: false };
}

/** A task the saved list does not hold yet. It has the key its listed row will
 * have, so both are one target. */
function pointedRow(project, task) {
  const { deviceId, projectId, projectKey } = project.target;
  const key = taskConversationKey({ projectKey, taskId: task.id });
  const route = inboxTaskRoute(project.target.project, task, null, []);
  return { kind: "task", key, device: project.device, name: task.title,
    number: task.number, status: task.status, qualified: `#${task.number} ${task.title} · ${project.qualified}`,
    target: { kind: "task", key, deviceId, projectId, projectKey, taskId: task.id, route } };
}

async function reviewDirectorySummary(target, snapshot, directory, lifetime, commit) {
  const listing = await reviewChanges(target, snapshot, directory, {}, lifetime, commit);
  const paths = listing?.files ?? listing?.changes;
  return { name: displayText(reviewDirectoryName(directory)),
    paths: (paths ?? []).slice(0, 4).map(({ path }) => displayText(path, 100)),
    incomplete: !paths || paths.length > 4 || listing.files_truncated === true };
}

const reviewerKind = (task) => task?.assignee?.kind ?? "user";

async function reviewSummary(row, lifetime, commit) {
  const target = row.target;
  const found = await reviewMetadata(target, lifetime, commit);
  if (!found) return refused("review_not_read");
  const snapshot = found.value?.snapshots?.at(-1);
  if (!snapshot) return refused("no_review");
  const directories = await Promise.all(snapshot.directories.slice(0, 3)
    .map((directory) => reviewDirectorySummary(target, snapshot, directory, lifetime, commit)));
  const verdict = found.value.pull_request?.status ?? found.value.state;
  const task = (await taskDetail(target, lifetime, commit))?.value.task;
  return { cached: found.cached, revision: snapshot.number, directories, verdict,
    reviewer: reviewerKind(task),
    incomplete: snapshot.directories.length > 3 || directories.some((directory) => directory.incomplete) };
}

/** Pending requests, and the tasks known to be waiting whose request Build could not read. */
async function listRequests(args, directory) {
  const listing = await directory.requestListing(args.offset, coverage(directory));
  const { rows, ...rest } = page(listing.entries, args.offset);
  return cachedResult({ rows: rows.map(directory.describe), ...rest, ...listing.covered,
    ...(!listing.entries.every(isRequest) && { incomplete: true,
      note: "Rows of kind task are waiting on the user too, but Build could not read what they ask." }),
    onShared() {
      directory.keepRequestListing(listing);
      directory.giveRequests(rows);
    } });
}

function findProjectTasks(args, directory, lifetime) {
  const found = directory.resolve(args.project, ["projects"], { orOpen: true });
  if (!found.row) return directory.refuse(found);
  const project = found.row;
  const number = exactNumber(args.query);
  const plan = number
    ? lookedUp(`Look up task #${number}`, project.qualified, (commit) => pointTask(project, number, directory, lifetime, commit))
    : lookedUp("Find tasks", project.qualified, () => cachedResult({
      ...searchRows(directory, "tasks", args, { ...directory.sources, tasks: directory.sources.tasks.filter(inProject(project)) }),
      ...coverage(directory),
    }));
  return { ...plan, revalidate: () => directory.currentRow(project) };
}

function searchPlan(tab, name, args, directory, incomplete) {
  return lookedUp(name, directory.scopeLabel, () => cachedResult({
    ...searchRows(directory, tab, args), incomplete,
  }));
}

export const READ_TOOL_PLANS = {
  get_context: (_, directory, lifetime) => lookedUp("Read Build context", directory.scopeLabel,
    () => currentBuildContext(directory, directory.describe, lifetime.revision, directory.sharedSelection)),
  list_devices: (args, directory) => lookedUp("List Build devices", directory.scopeLabel, () =>
    cachedResult(page(directory.devices.map(({ id }) => ({ name: displayText(voiceDeviceName(id)), kind: "device" })), args.offset))),
  list_environments: (args, directory) => lookedUp("List environments", directory.scopeLabel, () => environments(directory, args.offset)),
  list_workspaces: (args, directory) => searchPlan("workspaces", "List workspaces", args, directory, !directory.workspacesKnown),
  list_agents: (args, directory) => searchPlan("agents", "List agents", args, directory, !directory.agentsKnown),
  find_tasks: (args, directory, lifetime) => {
    if (args.project) return findProjectTasks(args, directory, lifetime);
    return lookedUp("Find tasks", directory.scopeLabel, () => cachedResult({
      ...searchRows(directory, "tasks", args), ...coverage(directory),
    }));
  },
  find_conversations: (args, directory) => lookedUp("Find conversations", directory.scopeLabel, () => {
    const { agents, tasks } = directory.sources;
    const rows = searchResults({ agents, tasks, projects: [], workspaces: [], uncachedProjects: 0 },
      { query: args.query, expanded: new Set(["agents", "tasks"]) }).sections.flatMap((section) => section.rows);
    return cachedResult({ ...page(rows, args.offset, directory.describe), ...coverage(directory) });
  }),
  status: (args, directory) => withTarget(args.name, directory, ["agents", "tasks", "workspaces", "projects"],
    (row) => lookedUp("Read status", row.qualified, () => cachedResult(directory.describe(row)))),
  read_task: (args, directory, lifetime) => withTarget(args.task, directory, ["tasks"],
    (row) => lookedUp("Read task", row.qualified, async (commit) => {
      const { requests = [], ...result } = await readTask(row.target, lifetime, commit);
      return { ...result, onShared: () => directory.giveRequests(requests) };
    })),
  recent_messages: (args, directory, lifetime) => withTarget(args.agent, directory, ["agents"],
    (row) => lookedUp("Read recent messages", row.qualified, (commit) => recentMessages(row.target, lifetime, commit))),
  read_review: (args, directory, lifetime) => withTarget(args.task, directory, ["tasks"],
    (row) => lookedUp("Read review", row.qualified, (commit) => reviewSummary(row, lifetime, commit))),
  list_requests: (args, directory) => lookedUp("List pending requests", directory.scopeLabel, () => listRequests(args, directory)),
};

function withTarget(value, directory, kinds, plan) {
  const found = directory.resolve(value, kinds, { orOpen: true });
  return found.row ? { ...plan(found.row), revalidate: () => directory.currentRow(found.row) } : directory.refuse(found);
}

export function sameOpenAsk(detail, request) {
  if (!detail?.task) return false;
  const asks = pendingTaskAsks(detail);
  return asks.some((entry) => entry.id === request.requestId && entry.body === request.text)
    && JSON.stringify(asks.map(({ id }) => id)) === JSON.stringify(request.pendingSet);
}
