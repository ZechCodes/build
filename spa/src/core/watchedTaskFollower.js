// The inbox's watched tasks (#125), followed through the cache.
//
// Each project the rail lists has a cached `tasks.list` record, which the
// sync layer re-reads on every pass and on every `tasks` push
// (core/cacheSync.js). This follows those records, and keeps a cached
// `tasks.get` record for every watched task that is still open — the
// timeline is what says whether an agent has said something new — reading
// one only when the list says the task has moved since. A read's answer
// only writes the cache; the rail repaints on the cache's announcement.
//
// Every project the rail lists is followed, whether or not its machine has
// greeted this tab yet: what makes a row is the cached records, and a cold
// reload paints them before any machine answers. The record is proof enough of
// the bridge — only one that carries watching ever marks a task `watched` or
// gives it a level. Tasks at Messages or Alerts are rows (#578); only watched
// ones, at Messages, have their details read, since only they count unread.

import { subscribeCache } from "./localCache.js";
import { contextFor } from "./deviceContexts.js";
import { readReviewRowFacts, reviewRowsAddress } from "./taskReviewRowFacts.js";
import { isFinished } from "./trackerAgentTasks.js";
import { createTrackerTaskDetailsFeed } from "./trackerTaskDetailsFeed.js";
import { projectColumnsAddress } from "./projectColumnsCache.js";
import { tasksAddress, readTasksRecord } from "./trackerCache.js";
import { taskAgentIsRunning, watchedTaskEntries } from "./watchedTaskRows.js";
import { taskUnreadTally } from "./taskUnread.js";
import { createWatchedTaskDependencies } from "./watchedTaskDependencies.js";
import { sameContent } from "./sameContent.js";
import { sourceContent, withoutNotes } from "./watchedTaskContent.js";
import { trailingRead } from "./trailingRead.js";
import { createTaskUnreadDisplayOwner } from "./taskUnreadDisplay.js";

const sessionOf = (deviceId) => contextFor(deviceId)?.session || null;
const followsDetail = (task) => task?.watched === true && !isFinished(task);

/** Asks the machine for whatever session it is on when the read is made. */
const callOn = (deviceId) => (method, params) => {
  const context = contextFor(deviceId);
  return context ? context.rpc(method, params) : Promise.reject(new Error("This machine is not connected."));
};

/** One project's list and the details of its open watched tasks, and the
 *  Needs you rule its machine's tasks are read by (core/needsYouRule.js).
 *
 *  `standIn` is what the follower before it last showed, when a new session
 *  replaces one. It is what this one answers until its own records are read,
 *  so a connection that opens never empties the list or its counts (#2033).
 *  Only the project's list is taken from the new session at once, because that
 *  is where a change the user makes arrives. */
function followProject(project, onChange, dependencies, standIn = null) {
  const { deviceId, id: projectId } = project;
  let tasks = [];
  // The project's cached board columns name each row's status (#201).
  let columns = null;
  let askedOnly = false;
  let reviewSupport = {};
  let reviewFacts = standIn?.reviewFacts || new Map();
  let runningAgentIds = new Set();
  let projectAgentId = null;
  let workspaces = [];
  let taskSignature = null;
  let disposed = false;
  let invalidation = 0;
  // What was last told of, and the counts the rail has painted from it.
  let told = null;
  const painted = new Map();
  let tasksReady = false;
  let dependenciesReady = false;
  const ready = () => tasksReady && dependenciesReady;
  /** Tell of what is held now, unless it says what the last one did: most
   *  passes only write the same facts again (#2033). */
  const notify = () => {
    if (disposed || !ready()) return;
    const content = sourceContent(own());
    if (told && sameContent(told, content)) return keepPainted();
    told = content;
    standIn = null;
    painted.clear();
    onChange();
  };
  const display = createTaskUnreadDisplayOwner({ scope: { deviceId, projectId }, consumer: "inbox",
    active: () => !disposed, sessionOf: () => sessionOf(deviceId), onChange: notify });
  const details = createTrackerTaskDetailsFeed({ deviceId, projectId, callRpc: callOn(deviceId), onChange: notify });

  const currentRead = (before, session) => !disposed && before === invalidation && session === sessionOf(deviceId);

  async function readTasks() {
    if (disposed) return;
    const session = sessionOf(deviceId);
    const before = invalidation;
    const record = await readTasksRecord(deviceId, projectId);
    if (!currentRead(before, session)) return;
    const next = record?.tasks || [];
    const nextColumns = record?.columns || null;
    const signature = JSON.stringify([next, nextColumns]);
    if (signature === taskSignature) return;
    await display.updateTasks(next);
    if (!currentRead(before, session)) return;
    taskSignature = signature;
    tasks = next;
    columns = nextColumns;
    followInStandIn();
    notify();
    try {
      await details.updateTasks(tasks.filter(followsDetail));
    } finally {
      if (!tasksReady) firstShown();
    }
  }

  /** The first list shows with its details, which some counts come from. */
  function firstShown() {
    tasksReady = true;
    notify();
  }

  const reread = trailingRead(readTasks, { generationOf: () => sessionOf(deviceId) });
  const onTasksChange = (address) => {
    if (!address.kind) invalidation += 1;
    void reread();
  };
  const unsubscribeTasks = subscribeCache(tasksAddress(deviceId, projectId), onTasksChange);
  const unsubscribeColumns = subscribeCache(projectColumnsAddress(deviceId, projectId), onTasksChange);
  const unsubscribe = () => { unsubscribeTasks(); unsubscribeColumns(); };
  let reviewFactsSerial = 0;
  async function rereadReviewFacts() {
    const serial = ++reviewFactsSerial;
    const session = sessionOf(deviceId);
    const support = reviewSupport;
    const next = await readReviewRowFacts(deviceId, projectId, reviewSupport);
    if (disposed || serial !== reviewFactsSerial || support !== reviewSupport || session !== sessionOf(deviceId)) return;
    reviewFacts = next;
    notify();
  }
  const unsubscribeReviews = subscribeCache(reviewRowsAddress(deviceId, projectId), () => void rereadReviewFacts());
  const unsubscribeDependencies = dependencies.subscribe(project, (next) => {
    if (disposed) return;
    ({ askedOnly, reviewSupport, runningAgentIds, projectAgentId, workspaces } = next);
    void rereadReviewFacts();
    void details.updateTasks(tasks.filter(followsDetail));
    dependenciesReady = true;
    notify();
  });
  void reread();
  const own = () => ({ project, tasks: ready() ? tasks : [], columns, details: details.read(), askedOnly, reviewSupport, reviewFacts, runningAgentIds, projectAgentId, workspaces,
    unreadOf: display.preview });

  /** Bring the stand-in to the list as it is now. A task that says what it did
   *  keeps the count it had: what else that came from may not be read yet. */
  function followInStandIn() {
    if (!standIn) return;
    const { tasks: before, details: shownDetails, unreadOf } = standIn;
    const shown = new Map(before.map((task) => [task.id, withoutNotes(task)]));
    const unread = new Map(tasks.map((task) => [task.id, sameContent(shown.get(task.id), withoutNotes(task))
      ? unreadOf(task) : display.preview(task, shownDetails.get(task.id) || null)]));
    const next = { ...standIn, tasks, columns, unreadOf: ({ id }) => unread.get(id) };
    if (sameContent(sourceContent(standIn), sourceContent(next))) return;
    standIn = next;
    onChange();
  }

  /** What it shows, holding still: later writes and its disposal leave it be. */
  function lastShown() {
    if (!ready()) return standIn;
    const source = own();
    const unread = new Map(tasks.map((task) => [task.id, display.preview(task, source.details.get(task.id) || null)]));
    return { ...source, unreadOf: ({ id }) => unread.get(id) };
  }

  function noteRendered(taskId, unreadCount) {
    const task = tasks.find((one) => one.id === taskId);
    if (task) display.rendered(task, details.read().get(taskId) || null, unreadCount, tasksAddress(deviceId, projectId));
  }

  /** The same rows stand for the records as they are now written, so the
   *  display's own memory of them is kept against those. */
  function keepPainted() {
    for (const [taskId, unreadCount] of painted) noteRendered(taskId, unreadCount);
  }

  return {
    // A reconnect is a new session: reads the old one refused are asked again.
    session: sessionOf(deviceId),
    source: () => standIn || own(),
    lastShown,
    rendered(entry) {
      if (!ready()) return;
      painted.set(entry.taskId, entry.unreadCount);
      noteRendered(entry.taskId, entry.unreadCount);
    },
    dispose() {
      disposed = true;
      unsubscribe();
      unsubscribeDependencies();
      unsubscribeReviews();
      details.dispose();
      display.dispose();
    },
  };
}

const projectKeyOf = (project) => `${project.deviceId}|${project.id}`;

/**
 * Follow the watched tasks of `projects` as the rail lists them. `onChange`
 * is called whenever a followed record changes; `entries()` answers the rows
 * as the cache holds them now, and `taskUnread()` the watched tasks' unread
 * (core/taskUnread.js). Call `follow(projects)` whenever the rail's
 * projects or a machine's connection change.
 */
export function followWatchedTasks({ onChange = () => {} } = {}) {
  const followed = new Map();
  const devices = new Map();

  function drop(key) {
    followed.get(key)?.dispose();
    followed.delete(key);
  }

  function follow(projects = []) {
    const wanted = new Map(projects.map((project) => [projectKeyOf(project), project]));
    for (const key of followed.keys()) if (!wanted.has(key)) drop(key);
    for (const [key, project] of wanted) {
      const standing = followed.get(key);
      if (standing && standing.session === sessionOf(project.deviceId)) continue;
      const shown = standing?.lastShown();
      drop(key);
      if (!devices.has(project.deviceId)) devices.set(project.deviceId, createWatchedTaskDependencies(project.deviceId));
      followed.set(key, followProject(project, onChange, devices.get(project.deviceId), shown));
    }
    retireUnusedDevices(projects);
  }

  function retireUnusedDevices(projects) {
    const deviceIds = new Set(projects.map((project) => project.deviceId));
    for (const [deviceId, dependency] of devices) {
      if (deviceIds.has(deviceId)) continue;
      dependency.dispose();
      devices.delete(deviceId);
    }
  }

  const sources = () => [...followed.values()].map((one) => one.source());

  return {
    follow,
    entries: options => watchedTaskEntries(sources(), options),
    /** Only the mounted Inbox renderer records a selected display. Reading
     * entries, filtering Recent, and the aggregate reader cannot seed it. */
    renderEntry(entry, renderHtml) {
      const html = renderHtml();
      followed.get(`${entry.deviceId}|${entry.projectId}`)?.rendered(entry);
      return html;
    },
    /** Where the rail wears each watched task's unread (#104). */
    taskUnread: () => taskUnreadTally(sources()),
    /** Folded project heads also carry running watched tasks with no Needs-you
     *  row. A task's status alone never says its agent is running. */
    runningProjectKeys: () => new Set(sources()
      .filter(({ tasks, runningAgentIds, projectAgentId }) => tasks.some((task) => task.watched === true && !isFinished(task) && taskAgentIsRunning(task, runningAgentIds, projectAgentId)))
      .map(({ project }) => project.projectKey)),
    dispose() {
      [...followed.keys()].forEach(drop);
      devices.forEach((dependency) => dependency.dispose());
      devices.clear();
    },
  };
}
