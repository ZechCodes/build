import { rankedRows } from "../globalSearchModel.js";
import { createTaskLookupReader } from "../taskAggregateReads.js";
import { knownDeviceContext } from "../deviceContexts.js";
import { taskConversationKey } from "../inboxConversations.js";
import { columnName } from "../trackerModel.js";
import { inboxTaskRoute } from "../watchedTaskRows.js";
import { currentBuildContext } from "./context.js";
import { askedExactly, pendingTaskAsks, recentMessages, reviewChanges, reviewDirectoryName, reviewMetadata, taskDetail, voiceRpc } from "./dataReads.js";
import { displayText } from "./displayText.js";
import { bytesAsRead, leftOut, mostThatFit, onItsOwn, packedList, withClosest } from "./listAnswers.js";
import { namedPlaces, namedStatus } from "./placeFilters.js";
import { isRequest } from "./pendingRequests.js";
import { refused } from "./refusals.js";
import { nearNames } from "./resolve.js";
import { lookingAgain } from "./screenLookup.js";
import { targetIdentity } from "./targetIds.js";
import { agentNamed } from "./taskHolder.js";
import { chatRequestReading, taskReading, withComments } from "./taskReading.js";
import { assigneeOf, taskTitle } from "./voiceRows.js";
import { readWholeList } from "./wholeTaskList.js";

const NOUNS = Object.freeze({ devices: "devices", environments: "environments", projects: "projects",
  workspaces: "workspaces", agents: "agents", tasks: "tasks" });
/** The most projects whose whole list is read for one answer. */
const MOST_LISTS = 3;
/** The kinds a list can filter by status. */
const HAS_STATUS = new Set(["task", "agent"]);
const FINISHED = Object.freeze({
  projects: (count) => `${count} archived projects are not listed.`,
  agents: (count) => `${count} ended agents are not listed. Ask with status ended to see them.`,
  tasks: (count) => `${count} finished tasks are not listed. Ask with status Done or Closed to see them.`,
});

/** What a list cannot show because Build has not saved it yet. */
function gaps(directory, kind) {
  const missing = directory.unloaded[kind];
  const projects = kind === "tasks" ? directory.projectsWithoutTasks : 0;
  return [
    kind === "devices" && directory.hidden,
    missing.length && `Build has not loaded ${missing.join(", ")} yet, so some ${NOUNS[kind]} may be missing.`,
    projects && `Tasks in ${projects} projects are not loaded, so some may be missing.`,
  ];
}

/** The narrowest place a list was asked to keep to. */
const placeAsked = (args) => ["project", "environment", "device"].find((place) => args[place]);

/** What words were looked for in, when no row has them. */
function unfoundWords(noun, among, query, filtered) {
  const number = noun === "task" && exactNumber(query);
  if (number) return `No task${among} has the number ${number}.`;
  const found = `No ${noun} ${noun === "task" ? "title" : "name"}${among} contains "${displayText(query)}".`;
  return HAS_STATUS.has(noun) && !filtered ? `${found} The query does not search statuses. To filter by status, use status.` : found;
}

/** What an empty list looked for, so that nothing found isn't taken for more
 * than it is, such as words that name a status searched for in titles. */
function emptyNote(noun, args, status, whose = "") {
  const place = placeAsked(args);
  const where = `${whose}${place ? ` in that ${place}` : ""}`;
  if (args.query) return unfoundWords(noun, status ? `${where} with the status ${status}` : where, args.query, status);
  if (status) return `No ${noun}${where} has the status ${status}.`;
  return whose ? `No ${noun}${where}.` : place && `Only that ${place} was searched.`;
}

/** The rows of the agent named, or all of them when none is. */
function heldRows(rows, args, directory, within) {
  if (!args.agent) return { rows };
  const { agent, refusal } = agentNamed(args.agent, directory, placeAsked(args) && { within });
  return agent ? { rows: rows.filter(({ holder }) => agent.has(holder)), whose: agent.words } : { refusal };
}

/** One kind of thing, narrowed by place, status, words and who has it.
 * `missing` says what may not be in it. */
function listPlan(title, kind, args, directory, missing) {
  const { within, refusal: noPlace } = namedPlaces(args, directory);
  const { status, refusal: noStatus } = namedStatus(args.status, kind, directory);
  if (noPlace || noStatus) return noPlace ?? noStatus;
  const { rows: inPlace, whose, refusal: noAgent } = heldRows(directory.sources[kind].filter(within), args, directory, within);
  if (noAgent) return noAgent;
  return lookedUp(title, directory.scopeLabel, () => {
    const wanted = status ? inPlace.filter((row) => row.status === status) : inPlace;
    const rows = rankedRows(wanted, { query: args.query, finished: Boolean(status) });
    const finished = args.query || status ? 0 : inPlace.filter((row) => row.finished).length;
    const closest = rows.length || !args.query ? [] : nearNames(wanted, args.query);
    const described = rows.map(directory.describe);
    const notes = [!rows.length && emptyNote(NOUNS[kind].slice(0, -1), args, status, whose), finished && FINISHED[kind]?.(finished), missing, ...gaps(directory, kind)].filter(Boolean);
    const near = closest.map(directory.describe);
    return (limit) => withClosest(packedList(described, { at: args.offset, notes, limit }), near, limit);
  });
}

const NO_ROOM = Object.freeze({ error: "no_room",
  hint: "The other answers of this reply left no room for this one. Look it up again on its own." });

/** What was found, within the bytes there is room for. */
function answerWithin(found, limit) {
  const result = typeof found === "function" ? found(limit) : found ?? {};
  if (result.error) return result;
  const answer = { status: "looked_up", ...result };
  return bytesAsRead(answer) <= limit ? answer : NO_ROOM;
}

/** `load` finds an answer, or a function that makes one within so many bytes. It
 * makes it anew when the answer is given, as things can change while that waits.
 * `onShared` in the answer runs once voice is really given the rest of it. */
const lookedUp = (title, target, load) => ({
  title, target, execute: async (commit, fit = onItsOwn) => {
    const found = await load(commit);
    const room = bytesAsRead(await fit((limit) => answerWithin(found, limit)));
    return commit(() => {
      const { onShared, ...answer } = answerWithin(found, room);
      onShared?.();
      return answer;
    });
  },
});

const exactNumber = (text) => /^#?[1-9]\d{0,8}$/u.test(text ?? "") ? Number(text.replace("#", "")) : null;

const inProject = ({ target: project }) => ({ target }) =>
  target.deviceId === project.deviceId && target.projectId === project.projectId;

async function pointTask(project, number, directory, lifetime, commit, holder) {
  const scope = { deviceId: project.target.deviceId, projectId: project.target.projectId };
  const context = knownDeviceContext(scope.deviceId);
  const reader = createTaskLookupReader({ scope, callRpc: voiceRpc(scope, lifetime, commit),
    capabilities: () => context?.adapter?.capabilities?.tasks, sessionOf: () => context?.session, active: lifetime.current });
  await reader.refresh(number);
  const result = await reader.read(number);
  if (result.status !== "found") {
    return packedList([], { notes: result.status === "unknown" ? ["Build could not check that number just now."]
      : [`That project has no task with the number ${number}.`] });
  }
  const { task } = result;
  if (holder && !holder.has(assigneeOf({ project: { id: scope.projectId, deviceId: scope.deviceId }, task }))) {
    return packedList([], { notes: [`Task #${number} is not one of the tasks${holder.words}.`] });
  }
  const listed = directory.sources.tasks.filter(inProject(project)).find(({ target }) => target.taskId === task.id);
  const row = listed ?? pointedRow(project, task);
  if (!listed) directory.remember(row);
  return packedList([directory.describe(row)]);
}

/** A task the saved list does not hold yet. It has the key its listed row will
 * have, so both are one target. */
function pointedRow(project, task) {
  const { deviceId, projectId, projectKey } = project.target;
  const key = taskConversationKey({ projectKey, taskId: task.id });
  const route = inboxTaskRoute(project.target.project, task, null, []);
  const { device, environment, place } = project;
  return { kind: "task", key, device, environment, place, project: project.name, name: task.title,
    number: task.number, status: columnName(null, task.status), qualified: `${taskTitle(task)} · ${project.qualified}`,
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
  const incomplete = snapshot.directories.length > 3 || directories.some((directory) => directory.incomplete);
  return (limit) => mostThatFit(directories, (shown) => ({ status: "looked_up", revision: snapshot.number, directories: shown, verdict,
    reviewer: reviewerKind(task), incomplete, ...leftOut(directories.length - shown.length) }), limit);
}

const NOT_ALL_READ = "Build could not read every task there just now, so some may be missing.";
const ONLY_LOADED = "Only the tasks Build has loaded were searched, so some may be missing.";

/** Reads the whole list of the projects that a holder's tasks are in, and says
 * what may still be missing. */
async function readListsOf(args, directory, lifetime) {
  const { within } = namedPlaces(args, directory);
  const { agent } = agentNamed(args.agent, directory, placeAsked(args) && { within });
  const projects = args.project ? directory.sources.projects.filter(within) : [agent.row].filter(Boolean);
  if (!projects.length || projects.length > MOST_LISTS) return ONLY_LOADED;
  const lists = await Promise.all(projects.map(({ target }) => readWholeList(target, lifetime)));
  return lists.every(Boolean) ? null : NOT_ALL_READ;
}

/** Whose tasks they are can only be answered from the whole list: the saved one
 * may hold some of them, and nothing on it says so. */
function holderPlan(args, directory, lifetime) {
  const plan = listPlan("Find tasks", "tasks", args, directory);
  if (!plan.execute) return plan;
  return { ...plan, execute: async (...call) => {
    const missing = await readListsOf(args, directory, lifetime);
    const latest = listPlan("Find tasks", "tasks", args, await directory.again(), missing);
    return latest.execute ? latest.execute(...call) : { error: "stale" };
  } };
}

/** A number names one task, so Build asks for it when the saved list lacks it. */
function findTasks(args, directory, lifetime) {
  const number = exactNumber(args.query);
  const found = number && args.project ? directory.resolve(args.project, ["projects"], { orOpen: true }) : {};
  if (!found.row) return args.agent ? holderPlan(args, directory, lifetime) : listPlan("Find tasks", "tasks", args, directory);
  const project = found.row;
  const { agent: holder, refusal } = args.agent ? agentNamed(args.agent, directory, { within: inProject(project) }) : {};
  if (refusal) return refusal;
  return planFor(found, directory, () =>
    lookedUp(`Look up task #${number}`, project.qualified, (commit) => pointTask(project, number, directory, lifetime, commit, holder)));
}

const UNREAD_REQUESTS = "Rows without a request are waiting on the user too, but Build could not read what they ask.";
const CUT_REQUESTS = "A request marked request_cut is not all there. Before the user answers it, use read_task with its ID to read it whole.";

const updatesNote = (count) => `There ${count === 1 ? "is also 1 update" : `are also ${count} updates`} in Alerts. Updates need no answer.`;

/** What is known only of alerts, and what may be missing without them. */
const listingNotes = ({ alerts, ...directory }, args) => [
  !placeAsked(args) && alerts.updates && updatesNote(alerts.updates), ...(alerts.everywhere ? [] : gaps(directory, "tasks"))];

/** Pending requests, and the tasks known to wait on the user whose request
 * Build could not read. */
function listRequests(args, directory) {
  const { within, refusal } = namedPlaces(args, directory);
  if (refusal) return refusal;
  return lookedUp("List pending requests", directory.scopeLabel, async () => {
    const at = args.offset ?? 0;
    const listing = await directory.requestListing(at, listingNotes(directory, args));
    const entries = listing.entries.filter(within);
    const described = entries.map(directory.describe);
    const notes = [!described.length && emptyNote("request", args), described.some(({ request_cut }) => request_cut) && CUT_REQUESTS,
      !entries.every(isRequest) && UNREAD_REQUESTS, ...listing.gaps].filter(Boolean);
    return (limit) => {
      const answer = packedList(described, { at, notes, limit });
      return { ...answer, onShared() {
        directory.keepRequestListing(listing);
        directory.giveRequests(entries.slice(at), answer.rows);
      } };
    };
  });
}

/** What `reading` makes within so many bytes. Only the requests of `rows` it
 * had room for were given to voice. */
const givingRequests = (rows, directory, reading) => (limit) => {
  const answer = reading(limit);
  return { ...answer, onShared: () => directory.giveRequests(rows, answer.requests ?? []) };
};

async function readTaskPage(row, directory, lifetime, commit) {
  const read = await taskDetail(row.target, lifetime, commit);
  if (!read) return refused("task_not_read");
  const { detail, asked } = await withComments(read, await directory.requestsOf(row), row.target, lifetime, commit);
  return givingRequests(asked.rows, directory, (limit) => taskReading(detail, asked, directory.ids, limit));
}

async function readChatRequest(row, directory, lifetime, commit) {
  return givingRequests([row], directory, await chatRequestReading(row, directory.ids, lifetime, commit));
}

async function readTask(args, directory, lifetime) {
  const found = await directory.taskOrRequest(args.task);
  return planFor(found, directory, (row) => row.target.taskId
    ? lookedUp("Read task", row.qualified, (commit) => readTaskPage(row, directory, lifetime, commit))
    : lookedUp("Read request", row.qualified, (commit) => readChatRequest(row, directory, lifetime, commit)));
}

const listOf = (title, kind) => (args, directory) => listPlan(title, kind, args, directory);

export const READ_TOOL_PLANS = {
  // Voice reads this before each request, so the page doesn't say each time that it did.
  get_context: (_, directory) => ({ reportDone: false,
    ...lookingAgain(directory, (seen) => lookedUp("Read Build context", seen.scopeLabel, () => currentBuildContext(seen))) }),
  list_devices: listOf("List Build devices", "devices"),
  list_environments: listOf("List environments", "environments"),
  list_projects: listOf("List projects", "projects"),
  list_workspaces: listOf("List workspaces", "workspaces"),
  list_agents: listOf("List agents", "agents"),
  find_tasks: findTasks,
  status: (args, directory) => withTarget(args.name, directory, ["agents", "tasks", "workspaces", "projects"],
    (row) => lookedUp("Read status", row.qualified, () => packedList([directory.describe(row)]))),
  read_task: readTask,
  recent_messages: (args, directory, lifetime) => withTarget(args.agent, directory, ["agents"],
    (row) => lookedUp("Read recent messages", row.qualified, (commit) => recentMessages(row.target, lifetime, commit))),
  read_review: (args, directory, lifetime) => withTarget(args.task, directory, ["tasks"],
    (row) => lookedUp("Read review", row.qualified, (commit) => reviewSummary(row, lifetime, commit))),
  list_requests: listRequests,
};

const withTarget = (value, directory, kinds, plan) => planFor(directory.resolve(value, kinds, { orOpen: true }), directory, plan);

/** `identity` is the exact thing it is about, as two can have the same name. */
function planFor({ row, ...found }, directory, plan) {
  return row ? { ...plan(row), identity: targetIdentity(row), revalidate: () => directory.currentRow(row) } : directory.refuse(found);
}

export function sameOpenAsk(detail, request) {
  if (!detail?.task) return false;
  const asks = pendingTaskAsks(detail);
  return asks.some((entry) => entry.id === request.requestId && entry.body === request.text)
    && JSON.stringify(askedExactly(asks)) === JSON.stringify(request.pendingSet);
}
