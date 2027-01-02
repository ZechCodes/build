// One task's discussion as a chat, mounted (#1665, under #1661).
//
// The inbox opens a task here instead of on its full page
// (core/trackerTaskPage.js): the title, where it stands and who it is with,
// the tasks it is tied to (core/taskChatRelations.js), what was said, what the
// agent did, and a box to reply in. It is a second face on the same
// record, so it keeps nothing of its own:
//
//   - it paints from the task's cache record and repaints when that record is
//     written (core/trackerCache.js); the read path only writes there
//     (core/taskChatReads.js);
//   - the task's own message and its controls are the full page's
//     (core/taskChatMessage.js, core/taskChatControls.js);
//   - a reply is a task comment and the draft is the task's draft
//     (core/taskChatComposer.js);
//   - reading is reported with the task's own verb (core/taskChatReadMarks.js);
//   - only the task's own, attributed events are drawn as agent actions
//     (core/taskChatModel.js).
//
// The shell owns where this stands and what leaving means. The chat never
// navigates: Back and Open in project are told to the shell, which also fills
// `[data-task-chat-header-slot]`, an element this module never paints into.
//
//   const chat = mountTaskChat(host, {
//     deviceId, projectId, projectKey, taskId, callRpc, writeOperations,
//     feed: () => snapshot,
//     header: "single" | "compact", backLabel, onBack(),
//     onOpenInProject(route),     // { name: "trackerTask", deviceId, projectId, taskId }
//     shown: () => boolean,       // false while the shell keeps the chat mounted but hidden
//     readOnly: () => boolean,    // true while the task's project is archived
//     navigate(route),            // a control leads to another page
//     catalog(), refreshCatalog(), // the models the assignee picker offers
//   });
//   chat.setHeader(mode); chat.feedMoved(); chat.focusComposer();
//   chat.visibilityChanged(); chat.dispose();

// The avatar and the comment body are the task page's; the chat can be the
// first thing on screen that draws them.
import "../styles/tasks.css";
import "../styles/chatHead.css";
import "../styles/taskChat.css";
import { mountReadReceipts } from "./taskReadReceipts.js";
import { App } from "../app.js";
import { isFinished } from "./trackerModel.js";
import { onDevicesChanged } from "../devices.js";
import { projectDeviceName } from "./projectDevice.js";
import { messageOf } from "./text.js";
import { notifyError } from "./notify.js";
import { onBridgeGreeted } from "./changeEvents.js";
import { subscribeCache } from "./localCache.js";
import { readTaskRecord, taskAddress, taskRecordAt } from "./trackerCache.js";
import { projectColumnsAddress, readProjectColumns } from "./projectColumnsCache.js";
import { columnsOf } from "./trackerModel.js";
import { projectBadgeAt } from "./environmentIdentity.js";
import { agentLabels, agentProviders, assignableAgents, projectName } from "./trackerAssignee.js";
import { subscribeReferenceIndex } from "./referenceIndex.js";
import { isPlainClick } from "./plainClick.js";
import { patchInnerHtml } from "./domPatch.js";
import { watchTaskOpeningPreview } from "./taskOpeningPreview.js";
import { createTaskOpeningHistory, taskHistorySelection } from "./taskOpeningHistory.js";
import { createTaskTimelineVisit } from "./taskTimelineReading.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";
import { captureTaskAction, dispatchTaskAction, DISMISS_TASK_ASK } from "./taskActionDispatch.js";
import { matchesTaskRecord } from "./trackerTimeline.js";
import { taskChatTimeline } from "./taskChatModel.js";
import { taskChatBranchHtml, taskChatCrumbHtml, taskChatFrameHtml, taskChatRoute, taskChatIdentityHtml, taskChatMentionOptions } from "./taskChatRender.js";
import { mountTaskChatRelations } from "./taskChatRelations.js";
import { createTaskChatReads } from "./taskChatReads.js";
import { createTaskChatReadMarks } from "./taskChatReadMarks.js";
import { watchTaskCommentOutbox } from "./taskCommentOutbox.js";
import { createTaskChatMessage } from "./taskChatMessage.js";
import { createTaskChatControls } from "./taskChatControls.js";
import { commentReadSupport } from "./commentReadCache.js";
import { taskMetadataEditsAddress } from "./taskMetadataEdits.js";
import { createTaskChatTranscript } from "./taskChatTranscript.js";
import { createAlertPanelSlot } from "./alertPanel.js";
import { createTaskReplyNavigation, commentReplyIndex } from "./taskCommentReplies.js";
import { OLDER_PAGES_PER_ASK, walkOlderPages, WALK } from "./olderPageWalk.js";
import { onAlertsChanged } from "./alertStore.js";
import { mountTaskChatComposer } from "./taskChatComposer.js";
import { taskChatSession } from "./taskChatSession.js";
import { mountTaskSecrets } from "./taskSecretPage.js";
import { watchTaskCommentSecretCoverage } from "./taskCommentSecretCoverage.js";

let chatsMounted = 0;

const headerOf = (mode) => (mode === "compact" ? "compact" : "single");

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

/** The header, written in place. The shell's slot is not among its parts. */
function createHeader(host, view) {
  const part = (name) => host.querySelector(`[data-task-chat-${name}]`);
  const parts = { back: part("back-label"), title: part("title"), crumb: part("crumb"), identity: part("identity") };
  const singleOnly = [...host.querySelectorAll("[data-task-chat-single]")];

  function paintTask(task, identity) {
    setText(parts.title, String(task.title || ""));
    patchInnerHtml(parts.identity, identity);
    parts.identity.hidden = !identity;
  }

  return (task, context, preview) => {
    host.dataset.header = view.header;
    patchInnerHtml(parts.crumb, taskChatCrumbHtml(task ?? preview, context));
    singleOnly.forEach((element) => { element.hidden = view.header === "compact"; });
    if (parts.back) setText(parts.back, view.backLabel);
    // The record brings the controls, which say the status and the assignee.
    if (task) paintTask(task, taskChatBranchHtml(task));
    else if (preview) paintTask(preview, taskChatIdentityHtml(preview, context));
    else {
      setText(parts.title, "");
      patchInnerHtml(parts.identity, "");
      parts.identity.hidden = true;
    }
  };
}

function mountState(options) {
  return {
    deviceId: options.deviceId, projectId: options.projectId, projectKey: options.projectKey, taskId: options.taskId,
    callRpc: options.callRpc, writeOperations: options.writeOperations || null, feed: options.feed || (() => null),
    task: null, rows: [], readRows: [], cursor: null, head: null, partial: false, identities: {}, columns: columnsOf(null),
    disposed: false,
  };
}

export function mountTaskChat(host, options) {
  chatsMounted += 1;
  const domId = `task-chat-${chatsMounted}`;
  const inputId = `${domId}-reply`;
  const state = mountState(options);
  let preview = null, openingSelection = null;
  const view = { header: headerOf(options.header), backLabel: options.backLabel || "Back" };
  const openRuns = new Set();
  const dismissingAsks = new Set();
  const stopReadReceipts = mountReadReceipts(host);
  const visit = createTaskTimelineVisit();
  const shown = options.shown || (() => true);
  // The shell mounts a new chat each time the reader chooses this task. Where
  // they were reading and what they had selected come back with them.
  const session = taskChatSession(state);

  host.classList.add("task-chat");
  // The frame is fixed markup; the id is this module's own counter.
  host.innerHTML = taskChatFrameHtml({ inputId, hosted: options.hosted });

  const context = () => {
    const feed = state.feed();
    const groups = assignableAgents(feed, state.projectKey);
    return {
      deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId, domId,
      projectName: projectName(feed, state.projectKey), projectBadge: projectBadgeAt(feed, state.projectKey),
      deviceName: projectDeviceName(state, App.devices),
      agentGroups: groups, agentLabels: agentLabels(groups), agentProviders: agentProviders(groups),
      replyIndex: commentReplyIndex(state.rows), canSeekComment: Boolean(state.cursor),
      taskFinished: isFinished(state.task), readOnly: readOnly(),
      identities: state.identities, columns: state.columns, openRuns, dismissingAsks,
      taskSecrets: taskSecrets.model(), pendingRows: composer.pendingRows(), outgoing: outgoing.read(),
    };
  };
  const timeline = (rows) => (state.task
    ? { task: state.task, rows, partial: state.partial, head: state.head } : null);

  const paintHeader = createHeader(host, view);
  const relations = mountTaskChatRelations(host.querySelector("[data-task-chat-panels]"), {
    deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId, call: state.callRpc,
  });
  const loading = host.querySelector("[data-task-chat-loading]");

  function paintIdentity(drawn) {
    paintHeader(state.task, drawn, preview);
    controls.paint(state.task, drawn);
    loading.hidden = Boolean(state.task) || !preview;
  }
  const readOnly = options.readOnly || (() => false);
  const message = createTaskChatMessage(host, state, { readOnly, refresh: () => reads.refresh(), onChange: () => paint() });
  const transcript = createTaskChatTranscript(host, state, {
    visit, context, shown, session, message, onSettled: () => readMarks.schedule(),
  });
  const comments = createTaskReplyNavigation(transcript.scroller, {
    reveal: readBackTo, rowOf: (commentId) => document.getElementById(`${domId}-${commentId}`),
  });
  const reads = createTaskChatReads(state, { host: transcript.scroller });
  const controls = createTaskChatControls(host, state, {
    reads, body: message, readOnly, catalog: options.catalog, refreshCatalog: options.refreshCatalog,
    navigate: (to) => options.navigate?.(to), onChange: () => { paintIdentity(context()); composer.sync(); },
  });
  // Finding the boundary takes priority. Once it is visible, only a
  // bounded number of context pages may be needed above a folded run.
  let fillPages = 0;
  const openingHistory = createTaskOpeningHistory(state, {
    selection: () => openingSelection,
    eligible: () => shown() && !visit.first() && (visit.pending()
      || (state.cursor && fillPages < OLDER_PAGES_PER_ASK && transcript.needsFoldedHistory())),
    read(cursor) {
      if (!visit.pending()) fillPages += 1;
      return reads.readOlder(cursor, { quiet: true });
    },
  });
  const readMarks = createTaskChatReadMarks(state, {
    scroller: transcript.scroller, timeline: () => timeline(state.readRows),
    ready: () => !transcript.landing(), shown,
  });
  const composer = mountTaskChatComposer(host, state, {
    inputId, session, toEnd: transcript.toEnd, refresh: () => reads.refresh(), mentions: () => taskChatMentionOptions(state.task, context()),
    readOnly, openStatus: controls.openStatus, reviewSupport: controls.reviewSupport, onSecrets: () => paint({ ifChanged: true }),
  });
  // Replies on their way. It listens after the composer, so a box has let go
  // of its words when their row is drawn.
  const outgoing = watchTaskCommentOutbox(state, () => paint());
  const alertPanel = createAlertPanelSlot({
    visible: shown,
    deviceId: state.deviceId, nameOf: (agentId) => context().agentLabels[agentId],
    goTo: ({ commentId }) => comments.go(commentId),
  });
  // A sent comment's secrets: what each may still do, and the ones a page of
  // comments arrived without.
  const taskSecrets = mountTaskSecrets(host, { ...state, onChange: () => paint({ ifChanged: true }) });
  const commentSecrets = watchTaskCommentSecretCoverage({
    owner: () => captureTaskAction(state), rows: () => state.rows,
    active: () => !state.disposed && taskSecrets.model().supported,
  });

  /** Take a cached record as what is painted. Answers whether it was this
   *  task's. */
  function take(record) {
    if (!matchesTaskRecord(record, state)) return false;
    state.task = record.task;
    const { visible, all } = taskChatTimeline(record, state);
    state.rows = visible;
    state.readRows = all;
    openingSelection = taskHistorySelection(record);
    state.cursor = record.next_cursor || null;
    state.head = record.timeline_read_through || null;
    state.partial = record.has_more === true;
    state.identities = { ...record.timeline_identities, ...record.task.identities };
    visit.take(timeline(state.rows));
    return true;
  }

  function paint(how) {
    if (state.disposed) return;
    const drawn = context();
    paintIdentity(drawn);
    relations.update(state.task, drawn);
    transcript.paint(how, drawn);
    comments.wire();
    composer.sync();
    alertPanel.show(host.querySelector("[data-alert-panel]"), { kind: "task", taskId: state.taskId });
    commentSecrets.refresh();
    openingHistory.advance();
    readMarks.schedule();
  }

  let columnsRead = 0;
  async function paintColumnsFromCache() {
    const serial = ++columnsRead;
    const columns = await readProjectColumns(state.deviceId, state.projectId);
    if (state.disposed || serial !== columnsRead) return;
    state.columns = columnsOf(columns);
    paint();
  }

  async function paintFromCache() {
    const [cached, at] = await Promise.all([
      readTaskRecord(state.deviceId, state.projectId, state.taskId),
      taskRecordAt(state.deviceId, state.projectId, state.taskId),
    ]);
    if (state.disposed || state.task || !take(cached)) return;
    reads.seen(at); // this copy is as old as the cache's stamp, not as old as now
    paint();
  }

  /** A cache write is an announcement. Read what it named, then paint. */
  async function repaintTask({ detailChanged }) {
    const cached = await readTaskRecord(state.deviceId, state.projectId, state.taskId);
    const previousFirst = state.rows[0]?.key;
    if (state.disposed || !take(cached)) return;
    if (detailChanged) reads.succeeded();
    paint({ olderItemsPrepended: Boolean(previousFirst) && state.rows.findIndex((row) => row.key === previousFirst) > 0 });
    transcript.reachable();
  }

  const historyReady = () => Boolean(state.task && (!state.partial || state.cursor));

  async function waitForHistory() {
    // Cached answers can be pressed before the task's timeline has painted.
    await firstCachePaint;
    if (state.disposed || historyReady()) return;
    await firstRead;
    if (!state.disposed && !historyReady()) await repaintTask({ detailChanged: false });
  }

  /** Read earlier messages until the comment is among them. Null when a read
   *  failed or this visit no longer owns the jump. */
  async function readBackTo(commentId) {
    const held = () => state.rows.some((row) => row.key === commentId);
    if (!historyReady()) await waitForHistory();
    if (state.disposed) return null;
    if (held()) return true;
    if (!historyReady()) return null;
    if (!state.cursor) return false;
    const ended = await walkOlderPages({
      async readPage() {
        if (!await reads.readOlder(state.cursor)) return false;
        await repaintTask({ detailChanged: false });
        return !state.disposed;
      },
      reached: held, floor: () => state.cursor, hasOlder: () => Boolean(state.cursor), limit: Infinity,
    });
    if (ended === WALK.exhausted) return false;
    return ended === WALK.reached ? true : null;
  }

  function toggleRun(key) {
    if (!openRuns.delete(key)) openRuns.add(key);
    // The press stays under the pointer: nothing above it changed.
    transcript.paint({ inPlace: true });
  }

  async function dismissAsk(commentId) {
    if (dismissingAsks.has(commentId)) return;
    const authority = captureTaskAction(state);
    dismissingAsks.add(commentId);
    paint();
    try {
      await wrapTaskMutationCall(state.deviceId, DISMISS_TASK_ASK, () => dispatchTaskAction(authority,
        DISMISS_TASK_ASK, { task_id: authority.taskId, comment_id: commentId }));
      if (!state.disposed) void reads.refresh();
    } catch (error) {
      if (!state.disposed) notifyError("Could not dismiss this ask", messageOf(error));
    } finally {
      dismissingAsks.delete(commentId);
      paint();
    }
  }

  function openTask(event) {
    if (!isPlainClick(event) || !options.onOpenInProject) return;
    event.preventDefault();
    options.onOpenInProject(taskChatRoute(state));
  }

  const PRESSES = [
    ["[data-reply-to]", (pressed) => composer.selectReply(pressed.dataset.replyTo, { ...context(), rows: state.rows })],
    ["[data-task-chat-run]", (pressed) => toggleRun(pressed.dataset.taskChatRun)],
    ["[data-task-chat-dismiss]", (pressed) => void dismissAsk(pressed.dataset.taskChatDismiss)],
    ["[data-task-chat-earlier]", () => void reads.readOlder(state.cursor)],
    ["[data-task-chat-back]", () => options.onBack?.()],
    ["[data-task-chat-open]", (_, event) => openTask(event)],
  ];
  const onClick = (event) => {
    for (const [selector, act] of PRESSES) {
      const pressed = event.target.closest(selector);
      if (pressed) return void act(pressed, event);
    }
  };
  host.addEventListener("click", onClick);

  const stops = [
    onBridgeGreeted((deviceId) => {
      if (deviceId !== state.deviceId) return;
      commentSecrets.reconnect();
      openingHistory.advance();
    }),
    subscribeCache(taskAddress(state.deviceId, state.projectId, state.taskId), () => void repaintTask({ detailChanged: true })),
    // A status, priority or label edit shows before the bridge has taken it.
    subscribeCache(taskMetadataEditsAddress(state.deviceId, state.projectId, state.taskId), () => void repaintTask({ detailChanged: false })),
    subscribeCache(commentReadSupport(state.deviceId), () => void repaintTask({ detailChanged: false })),
    subscribeCache(projectColumnsAddress(state.deviceId, state.projectId), () => void paintColumnsFromCache()),
    // The bar's device chip: the list can arrive, or rename, after the chat opens.
    onDevicesChanged(() => paintIdentity(context())),
    // A reference in a comment becomes a link once the index knows its target.
    subscribeReferenceIndex(() => paint()),
    // A comment says how the alert it raised ended.
    onAlertsChanged((deviceId) => { if (deviceId === state.deviceId) paint(); }),
  ];

  const stopPreview = watchTaskOpeningPreview(state, {
    needed: () => !state.task,
    paint(task) { preview = task; paintIdentity(context()); },
    listChanged: () => void paintColumnsFromCache(),
  });
  outgoing.observe();
  paint();
  void paintColumnsFromCache();
  const firstCachePaint = paintFromCache();
  const firstRead = reads.refreshForMount();

  return {
    /** The shell changed layout: same chat, the other header. */
    setHeader(mode) {
      view.header = headerOf(mode);
      if (!state.disposed) paintIdentity(context());
    },
    /** The feed moved: the names agents are drawn under may have. */
    feedMoved: () => paint({ ifChanged: true }),
    focusComposer: () => composer.focus(),
    /** The shell showed or hid the chat without unmounting it. */
    visibilityChanged() {
      alertPanel.visibilityChanged();
      transcript.visibilityChanged();
      if (!shown()) composer.hidden();
      openingHistory.advance();
      readMarks.schedule();
    },
    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      stopReadReceipts();
      host.removeEventListener("click", onClick);
      stops.forEach((stop) => stop());
      stopPreview();
      relations.dispose();
      controls.dispose();
      message.dispose();
      openingHistory.dispose();
      composer.dispose();
      outgoing.dispose();
      alertPanel.dispose();
      comments.dispose();
      taskSecrets.dispose();
      readMarks.dispose();
      reads.dispose();
      transcript.dispose();
    },
  };
}
