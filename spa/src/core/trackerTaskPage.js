import { mountTaskSecretForm } from "./taskSecretForm.js";
import { pendingTaskComment } from "./taskSecretSubmission.js";
import { confirmAction } from "./confirm.js";
import { mountArchivedProjectView } from "./archivedProjectView.js";
import { projectColumnsAddress, readProjectColumns } from "./projectColumnsCache.js";
import { registerScopedSync, taskSyncScope } from "./scopedSyncRegistry.js";
import { scopedSyncOwns, wakeScopedSync } from "./scopedSyncRuntime.js";
// One task's page, mounted.
//
// Cache-first like every other detail surface: what `tasks.get` last answered
// is on disk under the project (core/trackerCache.js), so a revisit paints
// before the bridge is asked and the live read follows. The page writes that
// record through itself — the sync layer keeps the LIST warm, and a page is the
// only thing that knows a reader ever opened this task.
//
// It subscribes the project (`kinds: ["tasks"]`) and re-reads when an item
// names this task. An item is content-free beyond the ids and is dropped past
// 200 of them, so a truncated item re-reads too: "refetch" is what truncation
// means.

import { messageOf } from "./text.js";
import { onBridgeGreeted, watchChanges } from "./changeEvents.js";
import { tasksPushKinds } from "./trackerPush.js";
import { notifyError } from "./notify.js";
import {
  advanceTaskReadThrough,
  captureTaskDetailRead,
  taskAddress,
  tasksAddress,
  taskRecordAt,
  readTaskRecord,
  writeTaskRecord,
} from "./trackerCache.js";
import { readCached, readCachedMany, subscribeCache } from "./localCache.js";
import { mountTaskReviewPage } from "./taskReviewPage.js";
import { reviewAddress } from "./taskReviewCache.js";
import { readReviewSupport, reviewSupportAddress } from "./taskReviewSupport.js";
import { createReadRetry } from "./transientRead.js";
import { deviceSession, deviceWatch } from "./deviceReconnect.js";
import { trailingRead } from "./trailingRead.js";
import { onReaderReturns, readerIsHere } from "./readerPresence.js";
import { isFinished, taskOutcomeLabel } from "./trackerModel.js";
import { timelineRows } from "./trackerTimeline.js";
import { taskLinkRows } from "./trackerLinks.js";
import { agentModelsFromFeed } from "./agentModelBadge.js";
import { agentLabels, agentProviders, projectName, assignableAgents } from "./trackerAssignee.js";
import {
  canComment,
  COMMENT_INPUT_ID,
  commentSendLabel,
  taskPageFrame,
  taskHeadingMarksHtml,
  taskHeadWorkHtml,
  TASK_COMMENT_BAR,
  REVIEW_COMMENTS_FRAME,
  isReviewTask,
  taskMissingHtml,
  taskPageParts,
} from "./trackerTaskRender.js";
import { patchParts } from "./partPatch.js";
import { patchList } from "./patchList.js";
import { anchorTop, followConversation, paintKeepingPlace, wireReaderMotion } from "./paintKeepingPlace.js";
import { createOpeningPosition } from "./openingPosition.js";
import { subscribeReferenceIndex } from "./referenceIndex.js";
import { mountTaskReferenceLookups } from "./taskReferenceLookups.js";
import { mountComposerAttachments } from "./composer.js";
import { mountTaskSecrets } from "./taskSecretPage.js";
import { taskAttachmentRefusal, uploadedTaskFiles } from "./taskAttachments.js";
import { carriesWatching, watchStateOf } from "./trackerWatch.js";
import { subscribeTaskMutations, taskMutationsPendingFor, wrapTaskMutationCall } from "./taskMutationFence.js";
import { cacheTaskWaitingOnResponse } from "./taskWaitingOnCache.js";
import { contextFor, deviceContextIdentity, onDeviceStateChanged } from "./deviceContexts.js";
import { authenticatedAccountId } from "./accountIdentity.js";
import { createTaskReadQueue } from "./serialTaskReads.js";
import { ANSWER_TIMEOUT_MS, DEFAULT_RPC_TIMEOUT_MS } from "./sessionRpc.js";
import { captureTaskContentRead, taskFullRefreshKey } from "./taskContentAuthority.js";
import { admitTaskPageWatchDispatch, beginTaskWatchMutation, settleTaskWatchMutation, readTaskWatchState, taskWatchControlAddress } from "./taskWatchAuthority.js";
import { summaryAddress } from "./taskSummaryCache.js";
import { syncWatchButton, WATCH_BUTTON_SELECTOR } from "./watchToggle.js";
import { notifyCommandFailure } from "./commandRefusal.js";
import { createTaskHeader } from "./trackerTaskHeader.js";
import { createTaskHeaderScroll } from "./taskHeaderScroll.js";
import { parentBreadcrumbHtml } from "./taskSubtaskSectionRender.js";
import { enqueueTaskMetadataEdit, taskMetadataEditsAddress } from "./taskMetadataEdits.js";
import { patchInnerHtml } from "./domPatch.js";
import { createThreadState, wireThreadAttachments } from "./thread.js";
import { createTaskAttachmentBodies } from "./taskAttachmentBodies.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { createTaskTimelineVisit, createTaskViewportRead, unreadJumpBelow, taskReadingViewport, taskTimelineLandingTop, taskTimelineLandingSpace, clearTaskTimelineLanding } from "./taskTimelineReading.js";
import { mountTaskCommentBar } from "./taskCommentBar.js";
import { mountTaskCommentReviewActions } from "./taskCommentReviewActions.js";
import { mountNewMessagesPill } from "./newMessagesPill.js";
import { scrollWithin } from "./scrollWithin.js";
import { createTaskBodyWrites } from "./taskBodyWrites.js";
import { createTaskBodyDisclosure } from "./taskBodyDisclosure.js";
import { createTaskBodyEditor } from "./taskBodyEditor.js";
import { readTaskChecklistSupport, taskChecklistSupportAddress } from "./taskChecklistSupport.js";
import { createTaskReplyNavigation } from "./taskCommentReplies.js";
import { createTaskSubtaskRegion } from "./taskSubtasksPage.js";
import { taskWorkReviewHtml } from "./taskWorkReview.js";
import { mountTaskCommentRecovery } from "./taskCommentRecovery.js";
import { provenExpiredFailure } from "./writeOperationIntent.js";
import { isTaskTimelineCursorFence, keepTaskTimelineAnchor, prependTaskTimeline, requestTaskDetail, taskDetailRecord } from "./taskTimelinePages.js";
import { watchTaskCommentSecretCoverage } from "./taskCommentSecretCoverage.js";
import { timelineAskResolution } from "./taskTimelineWindow.js";

/** Whether one flush of `tasks` items says anything about this task. */
const namesTask = (items, taskId) =>
  (items || []).some((item) => item.tasks && (item.tasks.truncated || (item.tasks.task_ids || []).includes(taskId)));
const DISMISS_TASK_ASK = "tasks.dismiss_ask";

function captureTaskAction(state) {
  const { deviceId, projectId, taskId, callRpc } = state;
  const captured = { deviceId, projectId, taskId, callRpc, number: state.task?.number,
    context: contextFor(deviceId), identity: deviceContextIdentity(deviceId), session: deviceSession(deviceId) };
  return { ...captured, accept: () => sameTaskVisit(state, captured) && currentTaskOwner(captured) };
}

const isComment = (row) => row.type === "comment";

const sameTaskVisit = (state, captured) => state.deviceId === captured.deviceId && state.projectId === captured.projectId
  && state.taskId === captured.taskId && state.callRpc === captured.callRpc;
const currentTaskOwner = ({ deviceId, context, identity, session }) => contextFor(deviceId) === context
  && deviceContextIdentity(deviceId) === identity && deviceSession(deviceId) === session
  && (!context || context.active());

function matchingTaskAction(task, authority) {
  if (task?.id !== authority.taskId || task.project_id !== authority.projectId || task.number !== authority.number) {
    throw new Error("Expected a matching full task action response");
  }
}

const compactReadAnswer = (through, answer) => through !== undefined
  && (!Object.hasOwn(answer || {}, "task") || exactCompactReadTask(answer.task, through));
const exactCompactReadTask = (task, through) => Boolean(task) && Object.keys(task).length === 1
  && task.read_through === through;

/** Acknowledged effects belong to their captured owner even after the page
 * leaves. Rendering disposal does not revoke account/device/session authority. */
async function dispatchTaskAction(authority, method, params, readThrough) {
  const contentRead = await captureTaskContentRead(taskAddress(authority.deviceId, authority.projectId, authority.taskId), { revalidate: "full" });
  const issuedRead = contentRead.readOrder;
  if (!authority.accept()) throw new Error("This task's session changed before sending the action.");
  const answer = await authority.callRpc(method, params);
  if (!authority.accept()) throw new Error("This task's session changed while the action was running.");
  const action = taskActionAnswer(method, params, answer);
  if (compactReadAnswer(readThrough, answer)) {
    await advanceTaskReadThrough(authority.deviceId, authority.projectId, authority.taskId, readThrough,
      { accept: authority.accept, issuedRead });
    return answer;
  }
  if (action) {
    matchingTaskAction(action.task, authority);
    await cacheTaskWaitingOnResponse(authority.deviceId, authority.projectId, action, {
      accept: authority.accept, issuedRead, contentRead,
      readAcknowledgment: readThrough !== undefined && typeof action.task.watched === "boolean",
    });
  }
  return answer;
}

function taskActionAnswer(method, params, answer) {
  if (method !== DISMISS_TASK_ASK) return answer && Object.hasOwn(answer, "task") ? { task: answer.task } : null;
  if (answer?.comment_id !== params.comment_id || !answer?.task) throw new Error("Expected a matching dismissed task ask.");
  return { task: answer.task, dismissedAsk: answer.comment_id };
}

const orderTaskWatchCalls = createTaskReadQueue();

async function dispatchTaskWatchPress(authority) {
  const { deviceId, projectId, taskId, accept } = authority;
  const key = JSON.stringify([authenticatedAccountId(), deviceId, projectId, taskId]);
  const owner = await beginTaskWatchMutation({ deviceId, projectId }, taskId, { paintReplicas: true, accept });
  if (!owner) throw new Error("Could not save this task's watch change.");
  // Queue only the RPC and its settlement. The press has already painted,
  // and dispatch admission skips it if a newer cache owner took its place.
  return orderTaskWatchCalls(key, null, async () => {
    try {
      return await sendTaskWatchPress(authority, owner);
    } catch (error) {
      await settleTaskWatchMutation(owner, { rollback: true, accept });
      throw error;
    }
  });
}

async function sendTaskWatchPress(authority, owner) {
  const captured = await captureTaskContentRead(owner.scope);
  const contentRead = await admitTaskPageWatchDispatch(owner, captured, authority.accept);
  if (!contentRead) {
    await settleTaskWatchMutation(owner, { rollback: true, accept: authority.accept });
    return;
  }
  const method = owner.watched ? "tasks.watch" : "tasks.unwatch";
  if (!authority.accept()) throw new Error("This task's session changed before sending the action.");
  const answer = await callTaskWatch(authority, method);
  if (!authority.accept()) throw new Error("This task's session changed while the action was running.");
  validateTaskWatchReply(answer, authority, owner.watched);
  await settleTaskWatchMutation(owner, { answer, contentRead, accept: authority.accept });
  return answer;
}

async function callTaskWatch(authority, method) {
  const controller = new AbortController();
  let timer;
  // Bound the whole call, including greeting or refresh gates before the
  // transport's path and answer deadlines start.
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("The bridge did not answer the watch request before the deadline.");
      controller.abort(error);
      reject(error);
    }, DEFAULT_RPC_TIMEOUT_MS + ANSWER_TIMEOUT_MS);
  });
  try {
    const answer = authority.callRpc(method, { task_id: authority.taskId }, { signal: controller.signal });
    return await Promise.race([answer, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function validateTaskWatchReply(answer, authority, watched) {
  if (!Object.hasOwn(answer || {}, "task")) return;
  matchingTaskAction(answer.task, authority);
  if (typeof answer.task.body !== "string" || answer.task.watched !== watched) {
    throw new Error("Expected a matching full task watch response");
  }
}

/** Mark a routed comment after a cache paint. The row already has a stable ID
 *  for conversation action links; this also moves the task's own scroller. */
export function focusTaskComment(host, commentId, { scroll = true } = {}) {
  if (!commentId) return false;
  const row = [...host.querySelectorAll(".task-comment[id]")]
    .find((entry) => entry.id === `comment-${commentId}`);
  if (!row) return false;
  row.classList.add("task-comment-target");
  if (scroll) scrollWithin(host, row, { block: "center", behavior: "auto" });
  return true;
}

export function mountTaskPage(host, options) {
  const archiveView = mountArchivedProjectView(host, { ...options, onArchiveChanged: () => paint() });
  options = { ...options, callRpc: archiveView.callRpc };
  wireReaderMotion(host);
  const replyNavigation = createTaskReplyNavigation(host, { reveal: readCommentAnchor });
  // A plain visit can acquire a saved revision in its URL without selecting a
  // review target. Explicit comment and review links own their own position.
  const explicitReview = options.reviewRoute && !options.automaticReviewOpening;
  const timelineOpening = options.commentId || explicitReview ? null : createOpeningPosition(resumeTimelineReading, () => paint());
  const readingPolicy = followConversation({ scrollEnd: timelineOpening ? timelineEnd : undefined, endSlack: 1 });
  const olderReadingPolicy = followConversation({ olderItemsPrepended: true });
  const visit = createTaskTimelineVisit();
  const readViewport = createTaskViewportRead(host);
  let canKeepOpeningPosition = null;
  let waitingForLayout = Boolean(options.layoutReady);
  let selectedAnchor = options.commentId || null;
  let selectedAnchorPage = null;
  let anchorIncarnation = null;
  let anchorAskResolution;
  const dismissingAsks = new Set();
  let anchorSelection = 0;
  let reviewPage = null;
  let commentRecovery = null;
  let consumingCommentDraft = null;
  let checkingCommentOwnership = null;
  let checkedCommentOwnership = null;
  const ownedCommentOperations = new Map();
  const commentFailures = new WeakMap();
  const state = {
    ...options,
    task: null,
    rows: [],
    anchorRows: [],
    timelineCursor: null,
    timelineHead: null,
    partialTimeline: false,
    timelinePaged: false,
    timelineIdentities: {},
    reviewSnapshots: [],
    review: null,
    reviewForTaskSupported: false,
    reviewSupport: {},
    columns: [],
    draft: "",
    draftOperationId: null,
    sending: false,
    loaded: false,
    disposed: false,
    checklistSupported: false,
    // The tray's entries are the VIEW's draft, not the DOM's: a bridge that
    // gains attachments stands up a new box, and an upload started before
    // that has to settle into the tray after it.
    files: [],
  };
  const referenceLookups = mountTaskReferenceLookups(host, { deviceId: state.deviceId, projectId: state.projectId });
  let attemptedFullRefresh = null;
  let admittingRepairRead = null;
  let metadataRefreshing = false;
  let contentHeader = null;
  let checklistFocus = null;
  const subtasks = createTaskSubtaskRegion({
    deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId,
    call: (method, params) => state.callRpc(method, params),
    onSupport: () => paint(),
  });
  const bodyWrites = createTaskBodyWrites({
    deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId,
    call: (method, params) => state.callRpc(method, params),
    refresh: () => refresh(),
    onPending: (pending) => {
      if (state.disposed) return;
      if (pending) checklistFocus = checklistFieldSnapshot();
      syncChecklist();
      bodyEditor.sync();
      if (!pending) restoreChecklistFocus();
    },
    onFailure: (error) => {
      if (state.disposed) return;
      if (error?.code === "stale_body") notifyError("This task changed elsewhere; reloaded it.");
      else notifyError("Could not save this checklist", messageOf(error));
    },
  });
  const secretFormScope = { deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId, call: state.callRpc };
  const bodySecrets = mountTaskSecretForm({
    ...secretFormScope, target: "body", eligible: () => Boolean(state.task && bodyEditor.editing() && !archiveView.readOnly()),
    onChange: () => { syncChecklist(); paint(); }, onAccepted: () => { bodyEditor.accepted(); void refresh(); },
  });
  const commentSecretsForm = mountTaskSecretForm({
    ...secretFormScope, target: "comment", eligible: () => Boolean(state.task) && !isFinished(state.task) && !archiveView.readOnly(),
    onChange: () => { syncCommentSecrets(); paint(); },
    onAccepted: async (_answer, attempt, current) => {
      if (state.draft.trim() === attempt.params.body && current()) await clearCommentDraft();
      void refresh();
    },
  });
  const bodyReadingPolicy = anchorTop(".task-timeline > .task-entry[data-key]");
  const bodyDisclosure = createTaskBodyDisclosure(host, state, (paintBody, toggle) => {
    const repaint = () => {
      paintBody();
      syncCommentBar();
    };
    if (toggle.getBoundingClientRect().bottom > taskReadingViewport(host).top) repaint();
    else paintKeepingPlace(host, repaint, { opening: () => false, policy: bodyReadingPolicy });
  });
  const bodyEditor = createTaskBodyEditor(host, {
    onEditing: bodyDisclosure.setEditing,
    readBody: () => state.task?.body,
    readRefs: () => state.task?.secrets,
    secrets: bodySecrets, refresh: () => refresh(),
    supported: () => state.checklistSupported,
    busy: bodyWrites.busy,
    save: bodyWrites.save,
  });
  const update = (field, whatFailed) => (value) => write({ field, value, ...(field === "status" ? { columns: state.columns } : {}) }, whatFailed);
  const header = createTaskHeader({
    scope: { ...secretFormScope, onEdgesChanged: () => void refresh() },
    catalog: state.catalog, refreshCatalog: state.refreshCatalog,
    navigate: state.navigate,
    actions: {
      status: update("status", "Could not move this task"),
      priority: update("priority", "Could not set the priority"),
      labels: (label, present) => write({ field: "labels", label, present }, "Could not set the labels"),
      subtasks: subtasks.open,
      editBody: (opener) => { if (!archiveView.readOnly()) bodyEditor.open(opener); },
    },
  });
  const headerScroll = createTaskHeaderScroll(host, header.hideDetails, () => {
    header.reposition();
    scheduleRead();
  });
  const commentDraft = watchUiState(uiAddress({
    deviceId: state.deviceId,
    entityId: state.taskId,
    view: "tracker-task",
    kind: "draft",
    sub: state.projectId,
  }), (saved) => {
    if (typeof saved?.body !== "string" || state.disposed) return;
    state.draft = saved.body;
    state.draftOperationId = saved.submittedOperationId || null;
    paint();
  }, { debounceMs: 180 });

  const groups = () => assignableAgents(state.feed(), state.projectKey);
  const projectWorkspaces = () => (state.feed()?.workspaces || [])
    .filter((workspace) => workspace.projectKey === state.projectKey);

  /** Only automatic read marks need the bridge's watch capability. The switch
   *  itself draws from the cached task before any greeting has arrived. */
  let canMarkRead = carriesWatching(state.deviceId);

  let markedThrough = null;
  let readPending = false;
  const timelineWindow = () => ({
    task: state.task, rows: state.rows, partial: state.partialTimeline, head: state.timelineHead,
  });
  const timelineNavigation = mountNewMessagesPill(host, {
    scrollEnd: timelineEnd,
    toolbar: () => host.querySelector("[data-task-comment-navigation]"),
    unreadBelow: () => unreadJumpBelow(host, state.task, [...state.anchorRows, ...state.rows], markedThrough),
    onLayout: scheduleRead,
  });

  // The review navigation can extend below the comments. An unread landing
  // can also reserve extra room past the timeline's ordinary end.
  function timelineEnd() {
    const column = host.querySelector(reviewTemplate ? ".task-review-comments" : ".task-page-main");
    const extra = taskTimelineLandingSpace(host);
    const maximum = Math.max(0, host.scrollHeight - host.clientHeight - extra);
    if (!column?.getClientRects().length) return maximum;
    const bottom = host.getBoundingClientRect().top + host.clientTop + host.clientHeight;
    const clearance = (parseFloat(getComputedStyle(host).paddingBottom) || 0) - extra;
    const target = host.scrollTop + column.getBoundingClientRect().bottom + clearance - bottom;
    return Math.min(maximum, Math.max(0, Math.ceil(target)));
  }

  function markRead() {
    if (!state.task || !readerIsHere() || !timelineReadyToRead()) return;
    const through = readViewport(timelineWindow(), markedThrough);
    if (through && canMarkRead && !readPending) sendReadMark(through);
  }

  function timelineReadyToRead() {
    if (!reviewCommentsVisible() || timelineOpening?.waiting()) return false;
    return !state.commentId || commentFocused;
  }

  function sendReadMark(through) {
    const authority = captureTaskAction(state);
    markedThrough = through;
    readPending = true;
    timelineNavigation.update();
    const send = () => dispatchTaskAction(authority, "tasks.read_through", { task_id: authority.taskId, event_id: through }, through);
    void wrapTaskMutationCall(state.deviceId, "tasks.read_through", send).then(() => {
      readPending = false;
      scheduleRead();
    }, () => {
      readPending = false;
      markedThrough = null;
      timelineNavigation.update();
    });
  }

  const view = host.ownerDocument.defaultView;
  let readFrame = null;
  function scheduleRead() {
    if (state.disposed || readFrame !== null) return;
    readFrame = view.requestAnimationFrame(() => {
      readFrame = null;
      markRead();
    });
  }

  function resumeTimelineReading() {
    if (!canKeepOpeningPosition?.()) host.classList.remove("task-opening-position");
    scheduleRead();
  }

  host.addEventListener("scroll", scheduleRead, { passive: true });
  const stopWaitingForReader = onReaderReturns(scheduleRead);

  const place = () => ({ projectId: state.projectId, deviceId: state.deviceId, projectKey: state.projectKey });

  /** What this page does when a read fails because the wire went away rather
   *  than because the bridge said no: keeps what is on screen, marks when it
   *  was read, and reads again when the machine is back — without a word, as
   *  long as there is something to keep. */
  const reads = createReadRetry({
    host,
    watch: deviceWatch(state.deviceId),
    retry: () => void refresh(),
    hasContent: () => Boolean(state.task),
  });

  // ---- painting ------------------------------------------------------------

  /** What the page last drew, part by part (core/partPatch.js). A repaint
   *  replaces only the parts whose HTML changed: the feed moves every time an
   *  agent's state does, a draft write comes back through the cache on every
   *  pause in typing, and a part stood up again under the reader takes their
   *  caret, and the height of every picture in it, with it (#153). */
  const held = { main: new Map(), body: new Map(), timeline: new Map() };
  let commentBar = null;
  let commentReviewActions = null;
  /** Whether the host holds the task page's frame, or something else (the
   *  missing notice, or nothing yet). */
  let framed = false;
  let reviewTemplate = false;
  let continuingReviewComments = false;
  let unframed = null;
  let commentFocused = false;
  let commentAnchorOpened = false;
  let openedAtTop = false;

  // Checklist inputs can be replaced when the cached body changes.
  const fieldSnapshot = () => {
    const active = document.activeElement;
    if (active?.matches('.task-page-body input[data-task-index]') && host.contains(active)) {
      return { element: active, checklistIndex: active.dataset.taskIndex };
    }
    if (!active?.id || !host.contains(active)) return null;
    return { element: active, id: active.id, start: active.selectionStart, end: active.selectionEnd, scrollTop: active.scrollTop };
  };
  const restoreField = (snapshot) => {
    if (!snapshot || snapshot.element.isConnected) return;
    const field = snapshot.checklistIndex != null
      ? host.querySelector(`.task-page-body input[data-task-index="${snapshot.checklistIndex}"]`)
      : host.querySelector(`#${snapshot.id}`);
    if (!field) return;
    field.focus({ preventScroll: true });
    if (typeof snapshot.start === "number" && field.setSelectionRange) field.setSelectionRange(snapshot.start, snapshot.end);
    field.scrollTop = snapshot.scrollTop;
  };

  const pageContext = () => ({
    route: options.route,
    columns: state.columns,
    agentLabels: agentLabels(groups()),
    agentProviders: agentProviders(groups()),
    agentGroups: groups(),
    agentModels: agentModelsFromFeed(state.feed(), state.projectKey),
    workspaces: projectWorkspaces(),
    identities: { ...state.timelineIdentities, ...state.task.identities },
    deviceId: state.deviceId,
    projectId: state.projectId,
    projectName: projectName(state.feed(), state.projectKey),
    rows: [...state.rows, ...timelineRows([pendingTaskComment(commentSecretsForm.pending())])],
    pendingBody: bodySecrets.pending(),
    taskSecrets: taskSecrets.model(),
    anchorRows: state.anchorRows,
    timelineMore: Boolean(state.timelineCursor),
    partialTimeline: state.partialTimeline,
    canSeekComment: state.timelinePaged,
    reviewSnapshots: state.reviewSnapshots,
    review: state.review,
    reviewSupport: state.reviewSupport,
    subtaskSupport: subtasks.support(),
    reviewAssignee: state.task.assignee,
    forTask: state.reviewForTaskSupported,
    unreadFrom: visit.boundary(),
    links: taskLinkRows(state.task, place(), state.feed()),
    watch: {}, // The held head button paints its current cached attributes in place.
    readOnly: archiveView.readOnly(),
    dismissingAsks,
    canEditBody: bodyEditor.canEdit() && !archiveView.readOnly(),
  });

  /** Anything but a task: the missing notice, or nothing while the first
   *  read is out. */
  const paintUnframed = (html) => {
    if (!framed && html === unframed) return;
    framed = false;
    unframed = html;
    Object.values(held).forEach((parts) => parts.clear());
    header.dispose();
    headerScroll.unmount();
    bodyDisclosure.dispose();
    commentReviewActions?.dispose();
    commentReviewActions = null;
    commentBar?.dispose();
    commentBar = null;
    host.innerHTML = html;
    timelineOpening?.reset();
    canKeepOpeningPosition = null;
    host.classList.remove("task-opening-position");
    clearTaskTimelineLanding(host);
    timelineNavigation.sync();
    reads.mark(); // the host was just rewritten; the mark lives among its children
  };

  const frame = () => {
    const nextTemplate = isReviewTask(state.task, { review: state.review });
    if (framed && nextTemplate === reviewTemplate) return;
    reviewPage?.dispose();
    reviewPage = null;
    if (framed && nextTemplate) {
      upgradeReviewFrame();
      reviewTemplate = true;
      return;
    }
    header.dispose();
    headerScroll.unmount();
    if (!framed) host.replaceChildren();
    reviewTemplate = nextTemplate;
    framed = true;
    unframed = null;
    Object.values(held).forEach((parts) => parts.clear());
    host.querySelector(".task-page")?.remove();
    host.insertAdjacentHTML("afterbegin", taskPageFrame(reviewTemplate));
    if (!commentBar) {
      host.insertAdjacentHTML("beforeend", TASK_COMMENT_BAR);
      const bar = host.querySelector("[data-task-comment-bar]");
      commentBar = mountTaskCommentBar(host, bar, bar.querySelector("textarea"), timelineEnd);
      commentReviewActions = mountTaskCommentReviewActions(host, bar.querySelector("[data-task-comment-review]"));
      wireComposer();
    }
    reads.mark();
  };

  function upgradeReviewFrame() {
    const page = host.querySelector(".task-page");
    const main = host.querySelector(".task-page-main");
    const width = main.getBoundingClientRect().width;
    continuingReviewComments = host.scrollTop > 0 || composerOwnsPlace();
    migrateReviewComments(main);
    page.classList.add("review-task-template");
    if (continuingReviewComments) {
      // A new review must not narrow prose that is already being read. Keep
      // its measured reading width until an explicit review selection.
      page.classList.add("task-review-reading");
      page.style.setProperty("--task-review-reading-width", `${width}px`);
      page.dataset.reviewView = "comments";
    }
    held.main.get("review")?.nodes.forEach((node) => node.remove());
    held.main.delete("review");
  }

  function migrateReviewComments(main) {
    const template = host.ownerDocument.createElement("template");
    template.innerHTML = REVIEW_COMMENTS_FRAME;
    const comments = template.content.firstElementChild;
    const timeline = main.querySelector(".task-timeline");
    const oldTimeline = held.main.get("timeline");
    main.insertBefore(comments, oldTimeline?.nodes[0] || null);
    const placeholder = comments.querySelector(".task-timeline");
    if (timeline) moveReadingNode(comments, timeline, placeholder);
    placeholder.remove();
    if (!timeline) comments.append(placeholder);
    oldTimeline?.nodes.filter((node) => node !== timeline).forEach((node) => node.remove());
    held.main.set("timeline", { key: "review-comments", nodes: [comments] });
  }

  function moveReadingNode(container, node, before = null) {
    if (typeof container.moveBefore === "function") container.moveBefore(node, before);
    else container.insertBefore(node, before);
  }

  const paint = ({ olderItemsPrepended = false } = {}) => {
    if (state.disposed || waitingForLayout) return;
    if (!state.task) return paintUnframed(state.loaded ? taskMissingHtml() : "");
    const pending = bodySecrets.pending();
    const shown = pending ? { ...state.task, body: pending.params.body } : state.task;
    const context = pageContext();
    const parts = taskPageParts(shown, context);
    const typing = fieldSnapshot();
    const repaint = () => paintParts(parts, typing, context);
    paintTimelineOpening(repaint, olderItemsPrepended);
    markRoutedComment();
    syncCommentBar();
    scheduleRead();
  };

  function paintTimelineOpening(repaint, olderItemsPrepended) {
    const landing = prepareTimelineOpening();
    if (landing?.opening) {
      paintAtOpening(repaint, landing);
    } else {
      if (landing && !landing.canLand()) host.classList.remove("task-opening-position");
      keepReadingPlace(repaint, olderItemsPrepended);
      if (!landing) landRevealedTimeline();
    }
    if (reviewCommentsVisible()) timelineOpening?.painted(host.querySelector(".task-page"));
    continueOpeningHistory();
  }

  function reviewCommentsVisible() {
    if (!isReviewTask(state.task, { review: state.review })) return true;
    const comments = host.querySelector(".task-review-comments");
    return Boolean(comments && getComputedStyle(comments).display !== "none");
  }

  function prepareTimelineOpening() {
    if (!timelineOpening || !reviewCommentsVisible()) return null;
    return timelineOpening.prepare(host, {
      hasItems: true, target: visit.boundary(), waitingForHistory: visit.pending() && !visit.first(),
    });
  }

  function paintAtOpening(repaint, landing) {
    canKeepOpeningPosition = landing.canLand;
    host.classList.add("task-opening-position");
    const atTop = visit.first() || visit.pending();
    paintKeepingPlace(host, repaint, {
      opening: () => true,
      policy: followConversation({
        ...landing, unreadSelector: atTop ? null : ".task-unread-line", fallbackToStart: atTop,
        scrollEnd: timelineEnd, unreadTop: taskTimelineLandingTop,
        onLand(settled, restore) {
          if (headerScroll.land()) restore();
          syncCommentBar();
          landing.onLand(settled, restore);
        },
      }),
    });
  }

  // A phone's Comments tap has already passed the capture listeners by the
  // time its paint reveals the timeline. Bind the opening at that point.
  function landRevealedTimeline() {
    const landing = prepareTimelineOpening();
    if (landing?.opening) paintAtOpening(() => {}, landing);
  }

  function keepReadingPlace(repaint, olderItemsPrepended = false) {
    // Apply a pending viewport change before capturing whether the reader is
    // at the end. Its extra clearance should not count as new timeline content.
    commentBar?.syncViewport();
    // The bar stays put independently of the reader’s timeline position.
    if (olderItemsPrepended && framed && !timelineOpening) paintKeepingPlace(host, repaint, { opening: () => false, policy: olderReadingPolicy });
    else if (!framed || host.scrollTop === 0) repaint();
    else paintKeepingPlace(host, repaint, { opening: () => false, policy: readingPolicy });
  }

  function composerOwnsPlace() {
    const field = host.querySelector(".task-composer :focus");
    if (!field) return false;
    const box = field.getBoundingClientRect();
    const viewport = host.getBoundingClientRect();
    return box.bottom > viewport.top && box.top < viewport.bottom;
  }

  function paintParts(parts, typing, context) {
    frame();
    const main = host.querySelector(".task-page-main");
    const painted = new Set(patchParts(main, held.main, parts.main));
    syncHeader(main.querySelector(".task-page-head"), context, painted.has("head"));
    patchBody(main, parts.body, painted);
    if (patchTimeline(parts.timeline, painted.has("timeline"))) painted.add("timeline");
    wire(painted);
    syncCommentBox();
    commentRecovery?.sync();
    syncCommentBar();
    syncSubtasks(context);
    restoreField(typing);
  }

  function patchBody(main, parts, painted) {
    if (painted.has("body")) {
      held.body.clear();
      bodyEditor.wire();
    }
    const preview = main.querySelector("[data-task-body-preview]");
    if (patchParts(preview, held.body, parts).length) painted.add("body-preview");
    bodyEditor.sync();
    bodyDisclosure.sync(preview.querySelector("[data-task-body-disclosure]"),
      state.rows.some(isComment) || state.anchorRows.some(isComment));
  }

  function syncSubtasks(context) {
    const selector = reviewTemplate ? "[data-review-subtask-asks]" : "[data-task-subtasks]";
    const region = host.querySelector(selector);
    subtasks.sync(region, state.task, {
      asksOnly: reviewTemplate,
      reviewsHtml: region ? taskWorkReviewHtml(state.task, context) : "",
      readOnly: context.readOnly,
    });
  }

  function syncHeader(head, context, mounted) {
    if (mounted) {
      header.mount(head);
      wireWatch();
    }
    head.querySelector(".task-head-content").classList.toggle("task-review-title", reviewTemplate);
    patchInnerHtml(head.querySelector("[data-task-head-marks]"), taskHeadingMarksHtml(state.task, context));
    patchInnerHtml(head.querySelector("[data-task-head-parent]"), parentBreadcrumbHtml(state.task, context));
    syncHeaderTitles(head, state.task.title);
    patchInnerHtml(head.querySelector("[data-task-head-work]"), taskHeadWorkHtml(state.task, context));
    header.sync(state.task, context);
    if (mounted) headerScroll.mount(head);
  }

  function syncHeaderTitles(head, value) {
    for (const title of head.querySelectorAll(".task-page-title, .task-head-short-title")) {
      if (title.textContent !== value) title.textContent = value;
    }
  }

  /** The timeline's rows, patched inside the list the `timeline` part stood
   *  up; a list just stood up holds none yet. Answers whether any row was
   *  painted or taken out, so only new and changed rows are rewired. */
  function patchTimeline(rows, newList) {
    if (newList) held.timeline.clear();
    const list = host.querySelector(".task-timeline");
    if (!list) return false;
    const changed = held.timeline.size !== rows.length || rows.some((row) => held.timeline.get(row.name) !== row.html);
    patchList(list, rows, { keyOf: (row) => row.name, render: (row) => row.html, signatureOf: (row) => row.html });
    if (changed) {
      held.timeline.clear();
      rows.forEach((row) => held.timeline.set(row.name, row.html));
    }
    return changed;
  }

  /** The comment box's live state, set on the one box this mount made: its
   *  draft, whether it is sending, and whether it can be sent. A value is
   *  only written when it differs — the reader's own keystrokes come back
   *  through the cache as the value already in the box — so a restored or
   *  cleared draft lands and a typed one is never touched. */
  function syncCommentBox() {
    const field = host.querySelector(`#${COMMENT_INPUT_ID}`);
    if (!field) return;
    const send = field.form.querySelector('button[type="submit"]');
    const terminal = syncTerminalComment(field);
    if (field.value !== state.draft) {
      takeDraftInto(field, state.draft);
      commentBar.fit();
    }
    resolveSubmittedCommentOwnership();
    syncCommentControls(field, send, terminal);
    consumeSubmittedCommentDraft();
  }

  function syncCommentControls(field, send, terminal) {
    const pending = Boolean(commentSecretsForm.pending());
    const busy = state.sending || commentSecretsForm.busy();
    field.readOnly = terminal || busy || pending;
    const hasAttachments = state.files.length > 0 || commentSecretsForm.hasContent();
    send.disabled = !canComment(state.draft, field.readOnly || hasSubmittedComment(), hasAttachments);
    const label = commentSendLabel(state.sending);
    if (send.textContent !== label) send.textContent = label;
  }

  function syncTerminalComment(field) {
    const task = state.task;
    const terminal = isFinished(task);
    const notice = field.form.querySelector("[data-task-comment-terminal]");
    const pr = task?.review_summary?.mode === "pull_request";
    const message = terminal ? `This task is ${taskOutcomeLabel(task)}. ${pr
      ? taskOutcomeLabel(task) === "Closed" ? "Reopen the review to comment." : ""
      : "Change its status to an active status to comment."}`.trim() : "";
    field.form.querySelector("[data-task-comment-restriction]").hidden = notice.hidden = !terminal;
    if (notice.textContent !== message) notice.textContent = message;
    const status = field.form.querySelector("[data-task-comment-status]");
    status.hidden = !terminal || pr || archiveView.readOnly();
    if (terminal) field.setAttribute("aria-describedby", notice.id);
    else field.removeAttribute("aria-describedby");
    field.form.querySelector(".composer-attach").hidden = terminal;
    return terminal;
  }

  /** Put a draft that came from elsewhere — another tab writing the same
   *  record, a restore, a send clearing it — into the box without moving the
   *  reader: assigning a value throws the caret to its end and the field's
   *  own scroll to wherever that is, so both are put back, the selection
   *  clamped to what the new text holds. */
  function takeDraftInto(field, draft) {
    const { selectionStart: start, selectionEnd: end, scrollTop } = field;
    field.value = draft;
    if (document.activeElement === field && typeof start === "number") {
      field.setSelectionRange(Math.min(start, draft.length), Math.min(end, draft.length));
    }
    field.scrollTop = scrollTop;
  }

  /** The comment a link routed to: marked on every paint that stood its row
   *  up, scrolled to once, and the page opened at the top — once — while the
   *  row is not there yet. */
  function markRoutedComment() {
    if (!state.commentId) return;
    openRoutedReviewAnchor();
    if (!reviewCommentsVisible()) return;
    const found = focusTaskComment(host, state.commentId, { scroll: !commentFocused });
    if (found) {
      if (!commentFocused) headerScroll.land();
      commentFocused = true;
    }
    else if (!commentFocused && !openedAtTop) host.scrollTop = 0;
    openedAtTop = true;
  }

  function openRoutedReviewAnchor() {
    const row = [...state.anchorRows, ...state.rows].find((entry) => entry.key === state.commentId);
    if (reviewTemplate && state.review && row?.anchor && !commentAnchorOpened && reviewPage) {
      commentAnchorOpened = true;
      const target = reviewPage;
      void target.ready.then(() => target.openAnchor(row.anchor));
    }
  }

  /** Take the cached task and its timeline together. */
  function take(record, { live = true } = {}) {
    state.loaded = live;
    if (!record?.task) {
      state.task = null;
      state.rows = [];
      state.anchorRows = [];
      state.timelineCursor = null;
      return;
    }
    const firstTask = !state.task;
    state.task = record.task;
    // Whoever mounted this page may want to say which task is open — the
    // route names an id, but only a read knows its number and title.
    state.onTaskRead?.(record.task);
    takeTimeline(record);
    visit.take(timelineWindow());
    if (firstTask && visit.first()) bodyDisclosure.expandForVisit();
    paintWatch();
  }

  function takeTimeline(record) {
    const resolved = record.task.has_pending_asks === false
      || (record.task.ask_resolution ?? null) !== (timelineAskResolution(record) ?? null);
    const rowModels = (timeline) => timelineRows(timeline).map((row) => resolved && row.askPending ? { ...row, askPending: false } : row);
    state.rows = rowModels(record.timeline);
    state.timelineCursor = record.next_cursor || null;
    state.timelineHead = record.timeline_read_through || null;
    state.partialTimeline = record.has_more === true;
    state.timelinePaged = Object.hasOwn(record, "next_cursor");
    const anchor = takeSelectedAnchor(record);
    state.timelineIdentities = { ...record.timeline_identities, ...anchor?.timeline_identities };
    const shown = new Set(state.rows.map((row) => row.key));
    state.anchorRows = rowModels(anchor?.timeline).filter((row) => !shown.has(row.key));
    void referenceLookups.update({ body: record.task.body, rows: [...state.anchorRows, ...state.rows] });
    commentSecrets.refresh();
  }

  function takeSelectedAnchor(record) {
    const incarnation = record.timeline_incarnation || null;
    const askResolution = timelineAskResolution(record);
    if (incarnation !== anchorIncarnation || askResolution !== anchorAskResolution) selectedAnchorPage = null;
    anchorIncarnation = incarnation;
    anchorAskResolution = askResolution;
    const pages = record.timeline_anchor_pages || {};
    if (selectedAnchor && Object.hasOwn(pages, selectedAnchor)) selectedAnchorPage = pages[selectedAnchor];
    else if (record.has_more !== true) selectedAnchorPage = null;
    // Slot eviction is cache pressure, not deletion of the comment already
    // painted in this mounted view. A new incarnation or complete head clears it.
    return selectedAnchorPage;
  }

  function requestFullContent(task, authority) {
    // The metadata write already owns a read after its acknowledgment. A
    // repair announced while publishing that reply can join that refresh.
    if (metadataRefreshing) return;
    const key = taskFullRefreshKey(task, contentHeader);
    if (!key || key === attemptedFullRefresh || repairIsAdmitting(key)) return;
    void requestOwnedTaskRead(authority, key);
  }

  const summaryTarget = summaryAddress({ deviceId: state.deviceId, projectId: state.projectId }, state.taskId);
  let summaryReadSerial = 0;
  async function readContentHeader() {
    const serial = ++summaryReadSerial, authority = captureTaskAction(state);
    try {
      const [detail, record] = await readCachedMany([
        taskAddress(state.deviceId, state.projectId, state.taskId), summaryTarget,
      ]);
      if (state.disposed || serial !== summaryReadSerial || !authority.accept()) return;
      contentHeader = record?.value?.task;
      requestFullContent(detail?.value?.task, authority);
    } catch { /* A failed cache snapshot admits no repair or automatic retry. */ }
  }
  const contentHeaderWatcher = subscribeCache(summaryTarget, () => void readContentHeader());
  void readContentHeader();

  let watchControlOwner = null, watchControlSerial = 0, lastWatchControlHint = null;
  let stopWatchControl = () => {};
  const sameWatchControlOwner = (owner, next) => owner?.context === next.context
    && owner?.identity === next.identity && owner?.session === next.session;
  async function readWatchControl(owner) {
    const serial = ++watchControlSerial;
    try {
      const watch = await readTaskWatchState({ deviceId: state.deviceId, projectId: state.projectId });
      if (serial !== watchControlSerial || owner !== watchControlOwner || state.disposed || !owner.accept()) return;
      if (!watch.eligible) return;
      const hint = JSON.stringify([watch.controlGeneration, watch.watchEpoch]);
      if (hint === lastWatchControlHint) return;
      lastWatchControlHint = hint;
      void requestOwnedTaskRead(owner);
    } catch { /* A failed/unknown eligibility check admits no read or retry. */ }
  }
  function bindWatchControl() {
    const next = captureTaskAction(state);
    if (state.disposed || watchControlOwner && sameWatchControlOwner(watchControlOwner, next)) return;
    stopWatchControl(); watchControlSerial += 1; lastWatchControlHint = null; watchControlOwner = next;
    stopWatchControl = subscribeCache(taskWatchControlAddress({ deviceId: state.deviceId, projectId: state.projectId }), () => void readWatchControl(next));
  }
  bindWatchControl();
  const stopWatchControlLifetime = onDeviceStateChanged(bindWatchControl);

  let columnsReadSerial = 0;
  async function paintFromCache() {
    const columnsSerial = ++columnsReadSerial;
    const [cached, columns, at, checklistSupported] = await Promise.all([
      readTaskRecord(state.deviceId, state.projectId, state.taskId),
      readProjectColumns(state.deviceId, state.projectId),
      taskRecordAt(state.deviceId, state.projectId, state.taskId),
      readTaskChecklistSupport(state.deviceId),
      subtasks.ready,
    ]);
    if (state.disposed) return;
    state.checklistSupported = checklistSupported;
    if (columnsSerial === columnsReadSerial) state.columns = columns || [];
    if (!cached?.task || state.task) return;
    take(cached, { live: false });
    reads.seen(at); // this copy is as old as the cache's stamp, not as old as now
    paint();
  }

  async function paintColumnsFromCache() {
    const serial = ++columnsReadSerial;
    const columns = await readProjectColumns(state.deviceId, state.projectId);
    if (state.disposed || serial !== columnsReadSerial) return;
    state.columns = columns || [];
    paint();
  }
  const onColumnsChanged = () => { void paintColumnsFromCache(); };
  const columnsWatcher = subscribeCache(projectColumnsAddress(state.deviceId, state.projectId), onColumnsChanged);
  const listColumnsWatcher = subscribeCache(tasksAddress(state.deviceId, state.projectId), onColumnsChanged);

  /** What a reference written on this page names is the shared index's
   *  answer (core/referenceIndex.js, #229): the project's task list, the
   *  feed's workspaces and agents, every project's. This page is often the
   *  FIRST thing opened on a device and those land behind it, so a change that
   *  could move an answer repaints — prose becomes a link while the reader
   *  looks. The paint is part-patched, so nothing that did not move is touched. */
  const referencesWatcher = subscribeReferenceIndex(() => paint());
  const readReviewCreationSupport = async () => {
    const support = await readReviewSupport(state.deviceId);
    if (state.disposed) return;
    state.reviewForTaskSupported = support.forTask;
    state.reviewSupport = support;
    paint();
  };
  const stopReviewCreationSupport = subscribeCache(reviewSupportAddress(state.deviceId), () => void readReviewCreationSupport());
  void readReviewCreationSupport();

  /** Detail writes are announcements, never payload delivery. Re-read the
   *  record they named and only then let it reach the renderer. */
  const taskWatcher = subscribeCache(taskAddress(state.deviceId, state.projectId, state.taskId), () => void repaintTask(true));
  const editsWatcher = subscribeCache(taskMetadataEditsAddress(state.deviceId, state.projectId, state.taskId), () => void repaintTask(false));
  async function repaintTask(detailChanged) {
    const cached = await readTaskRecord(state.deviceId, state.projectId, state.taskId);
    if (state.disposed || !cached) return;
    const previousFirst = state.rows[0]?.key;
    const previousAskResolution = anchorAskResolution;
    take(cached);
    if (detailChanged) {
      void readContentHeader();
      reads.succeeded();
    }
    paint({ olderItemsPrepended: Boolean(previousFirst) && state.rows.findIndex((row) => row.key === previousFirst) > 0 });
    if (selectedAnchor && previousAskResolution !== anchorAskResolution) {
      anchorReads.clear();
      void readCommentAnchor(selectedAnchor);
    } else void readRoutedComment();
  }

  const checklistSupportWatcher = subscribeCache(taskChecklistSupportAddress(state.deviceId), async () => {
    const supported = await readTaskChecklistSupport(state.deviceId);
    if (state.disposed) return;
    state.checklistSupported = supported;
    syncChecklist();
    bodyEditor.sync();
    paint();
  });

  // Review metadata has its own cache record. Repaint only the timeline rows
  // whose visible snapshot label changes; the keyed review pane stays mounted.
  const savedReviewAddress = reviewAddress({ deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId });
  let reviewReadSerial = 0;
  const readReviewSnapshots = async () => {
    const serial = ++reviewReadSerial;
    const cached = await readCached(savedReviewAddress);
    if (state.disposed || serial !== reviewReadSerial) return;
    state.review = cached?.value?.review || null;
    state.reviewSnapshots = state.review?.snapshots || [];
    paint();
  };
  const reviewWatcher = subscribeCache(savedReviewAddress, () => void readReviewSnapshots());
  void readReviewSnapshots();

  /** Read the task again. Agents commenting push every flush, so a read
   *  asked for while one is out waits for it and runs once after it (#126, as
   *  #119 for the list): every answer lands, and a push is never answered by a
   *  read begun before it. A write awaiting this while a read is out settles
   *  with the read after it, so the page paints what was written. */
  let taskReads = null;
  let queuedOwnedRead = null, queuedRepairRead = null, normalReadDemand = false;
  let lastTaskReadOwner = null;
  let deferredTaskRead = null;
  const ordinaryScope = { deviceId: state.deviceId, projectId: state.projectId };
  function recoverDeferredTaskRead() {
    const owner = deferredTaskRead;
    if (!owner) return;
    if (state.disposed || !owner.accept()) { deferredTaskRead = null; return; }
    if (taskMutationsPendingFor(ordinaryScope, state.taskId)) return;
    deferredTaskRead = null;
    void requestOwnedTaskRead(owner);
  }
  function deferTaskRead(owner) {
    if (state.disposed || !owner.accept()) return;
    deferredTaskRead = owner;
    // Settlement can occur after commit but before the writer's observer.
    recoverDeferredTaskRead();
  }
  const stopOrdinaryMutations = subscribeTaskMutations(state.deviceId, (event) => {
    if (event.phase === "retired" || event.phase === "session") { deferredTaskRead = null; return; }
    if (event.task?.projectId !== state.projectId || event.task.taskId !== state.taskId) return;
    if (event.phase === "settled" && event.task.pending === 0) recoverDeferredTaskRead();
  });
  function refreshForMount() {
    if (state.disposed || lastTaskReadOwner?.accept()) return;
    return refresh();
  }
  function refresh() {
    normalReadDemand = true;
    return requestTaskRead();
  }
  function requestOwnedTaskRead(owner, repairKey = null) {
    if (!normalReadDemand) queuedOwnedRead = owner;
    if (repairKey) queuedRepairRead = { owner, key: repairKey };
    return requestTaskRead();
  }
  function requestTaskRead() {
    taskReads ||= trailingRead(readTask, { generationOf: () => deviceSession(state.deviceId) });
    return taskReads();
  }
  function consumeTaskReadDemand() {
    // A trailing control or repair hint keeps its captured owner. Ordinary
    // invalidation demand remains valid through the existing read owner.
    const owner = queuedOwnedRead, repair = queuedRepairRead, normal = normalReadDemand;
    queuedOwnedRead = null; queuedRepairRead = null; normalReadDemand = false;
    if (state.disposed || !normal && owner && !owner.accept()) return null;
    return { repairKey: repair?.owner.accept() ? repair.key : null };
  }

  function admitTaskReadOwner() {
    const authority = captureTaskAction(state);
    if (state.disposed || !authority.accept()) return null;
    // Mount joins only a real admitted attempt, including one which failed.
    // This local scheduling marker confers no cached content/watch authority.
    lastTaskReadOwner = authority;
    return authority;
  }

  function repairIsAdmitting(key) {
    return admittingRepairRead?.key === key && admittingRepairRead.owner.accept();
  }

  function reserveRepairRead(owner, key) {
    if (!key) return null;
    const reservation = { owner, key };
    admittingRepairRead = reservation;
    return reservation;
  }

  function releaseRepairRead(reservation) {
    // An older completion cannot clear a replacement owner's reservation.
    if (admittingRepairRead === reservation) admittingRepairRead = null;
  }

  function acceptsTaskReadDispatch(authority, demand) {
    if (state.disposed || !authority.accept()) return false;
    // Only actual dispatch consumes the coherent snapshot's repair key.
    // Retirement while capturing read bases must not consume it either.
    if (demand.repairKey) attemptedFullRefresh = demand.repairKey;
    return true;
  }

  async function readTask() {
    if (scopedSyncOwns(state.deviceId, taskSyncScope(state.taskId))) {
      await wakeScopedSync(state.deviceId, (scope) => scope.kind === "task" && scope.task_id === state.taskId);
      return;
    }
    const demand = consumeTaskReadDemand();
    if (!demand) return;
    const authority = admitTaskReadOwner();
    if (!authority) return;
    const reservation = reserveRepairRead(authority, demand.repairKey);
    try {
      const [checklistBasis, detailBasis, contentRead] = await Promise.all([
        bodyWrites.readBasis(), captureTaskDetailRead(state.deviceId, state.projectId, state.taskId),
        captureTaskContentRead(taskAddress(state.deviceId, state.projectId, state.taskId), { revalidate: "full" }),
      ]);
      if (!acceptsTaskReadDispatch(authority, demand)) return;
      const request = await requestTaskDetail({ ...authority, active: () => !state.disposed && authority.accept() });
      if (!request?.accept()) return;
      const answer = request.answer;
      // The pull is a writer. The subscription above owns the read and paint.
      await writeTaskRecord(state.deviceId, state.projectId, state.taskId, taskDetailRecord(answer), {
        accept: (held) => request.accept() && bodyWrites.acceptsRead(checklistBasis, held)
          && !scopedSyncOwns(state.deviceId, taskSyncScope(state.taskId)),
        detailBasis, contentRead, onOrdinaryDeferred: () => deferTaskRead(authority),
      });
    } catch (error) {
      if (state.disposed) return;
      // The wire going away is not news about this task. With the task on
      // screen the page keeps it and waits; with nothing on screen it waits
      // too, and says so if the read still fails once the machine is back.
      if (reads.failed(error)) return;
      state.loaded = true;
      paint();
      notifyError("Could not read this task", messageOf(error));
    } finally {
      releaseRepairRead(reservation);
    }
  }

  let olderHistoryRead = null;
  let openingHistoryCursor = null;
  const anchorReads = new Map();
  let routedAnchorAttempted = false;

  async function paintCachedHistory(owner) {
    const record = await readTaskRecord(owner.deviceId, owner.projectId, owner.taskId);
    if (state.disposed || !owner.accept() || !record) return false;
    const previousFirst = state.rows[0]?.key;
    take(record);
    paint({ olderItemsPrepended: Boolean(previousFirst) && state.rows.findIndex((row) => row.key === previousFirst) > 0 });
    return true;
  }

  async function readHistoryPage(selectors, acceptSelection = () => true) {
    const owner = captureTaskAction(state);
    const address = taskAddress(owner.deviceId, owner.projectId, owner.taskId);
    const [detailBasis, contentRead] = await Promise.all([
      captureTaskDetailRead(owner.deviceId, owner.projectId, owner.taskId),
      captureTaskContentRead(address, { revalidate: "full" }),
    ]);
    const request = await requestTaskDetail({ ...owner, ...selectors,
      active: () => !state.disposed && owner.accept() && acceptSelection() });
    if (!request?.accept()) return false;
    let written;
    if (request.legacy) written = await writeTaskRecord(owner.deviceId, owner.projectId, owner.taskId, taskDetailRecord(request.answer), {
      detailBasis, contentRead, accept: request.accept,
    });
    else written = selectors.anchor
      ? await keepTaskTimelineAnchor(address, selectors.anchor, request.answer, request.accept)
      : await prependTaskTimeline(address, selectors.before, request.answer, request.accept);
    return written && paintCachedHistory(owner);
  }

  function continueOpeningHistory() {
    const cursor = state.timelineCursor;
    if (!timelineOpening || visit.first() || !visit.pending()) return;
    if (!cursor || olderHistoryRead || cursor === openingHistoryCursor) return;
    openingHistoryCursor = cursor;
    void readOlderHistory({ quiet: true }).then(continueOpeningHistory);
  }

  function readOlderHistory({ quiet = false } = {}) {
    if (olderHistoryRead) return olderHistoryRead;
    if (state.disposed || !state.timelineCursor) return Promise.resolve(false);
    olderHistoryRead = readHistoryPage({ before: state.timelineCursor }).catch((error) => olderHistoryFailure(error, quiet))
      .finally(() => { olderHistoryRead = null; });
    return olderHistoryRead;
  }

  async function olderHistoryFailure(error, quiet) {
    if (state.disposed) return false;
    if (isTaskTimelineCursorFence(error)) {
      await Promise.resolve(refresh()).catch(() => {});
      return false;
    }
    if (!quiet) notifyError("Could not load older history", messageOf(error));
    return false;
  }

  function readCommentAnchor(anchor) {
    if (state.disposed) return Promise.resolve(false);
    if (selectedAnchor === anchor && anchorReads.has(anchor)) return anchorReads.get(anchor);
    selectedAnchor = anchor;
    selectedAnchorPage = null;
    const selection = ++anchorSelection;
    const accepts = () => selection === anchorSelection;
    const pending = readSelectedComment(anchor, accepts).catch((error) => {
      if (!state.disposed) notifyError("Could not load this comment", messageOf(error));
      return false;
    }).finally(() => { if (anchorReads.get(anchor) === pending) anchorReads.delete(anchor); });
    anchorReads.set(anchor, pending);
    return pending;
  }

  async function readSelectedComment(anchor, accepts) {
    await paintCachedHistory(captureTaskAction(state));
    if (state.disposed || !accepts()) return false;
    if ([...state.anchorRows, ...state.rows].some((row) => row.key === anchor)) return true;
    return readHistoryPage({ anchor }, accepts);
  }

  function readRoutedComment() {
    if (!state.commentId || routedAnchorAttempted || !state.task || !state.timelinePaged) return;
    routedAnchorAttempted = true;
    return readCommentAnchor(state.commentId);
  }

  // ---- the writes ----------------------------------------------------------

  async function dispatchMetadata(owner, method, params) {
    metadataRefreshing = true;
    try {
      const answer = await dispatchTaskAction(owner, method, params);
      if (!state.disposed && owner.accept()) await requestOwnedTaskRead(owner);
      return answer;
    } finally {
      metadataRefreshing = false;
      // A distinct repair, such as a newer summary arriving after dispatch,
      // can still be required after the write's own read completes.
      if (!state.disposed) void readContentHeader();
    }
  }

  function write(edit, whatFailed) {
    if (archiveView.readOnly()) return Promise.resolve(false);
    const owner = captureTaskAction(state);
    return enqueueTaskMetadataEdit({
      owner, base: taskAddress(owner.deviceId, owner.projectId, owner.taskId), edit,
      dispatch: dispatchMetadata,
      onFailure: (error) => { if (!state.disposed) notifyError(whatFailed, messageOf(error)); },
    });
  }

  /// What a comment would carry, or null when there is nothing to send yet.
  /// A comment that is only a screenshot is a comment, so the tray can carry
  /// one on its own — but a file still going up is not one yet.
  function commentUnavailable() {
    return state.sending || hasSubmittedComment() || comments?.busy() || commentSecretsForm.pending() || commentSecretsForm.busy();
  }

  function commentToSend() {
    if (isFinished(state.task) || commentUnavailable()) return null;
    const body = state.draft.trim();
    const files = comments?.attachments() || [];
    if (!body && !files.length && !commentSecretsForm.hasContent()) return null;
    return {
      task_id: state.taskId,
      body,
      ...(files.length ? { attachments: files } : null),
    };
  }

  async function prepareCommentDraft() {
    try {
      await commentDraft.flush();
    } catch (error) {
      notifyError("Could not add this comment", messageOf(error));
      return false;
    }
    if (comments?.hasFailed()) {
      notifyError("Remove the failed attachment before sending this comment.");
      return false;
    }
    return true;
  }

  async function sendComment() {
    if (isFinished(state.task) || !await prepareCommentDraft()) return;
    const params = commentToSend();
    if (!params) return;
    state.sending = true;
    paint();
    try {
      const secretAnswer = await commentSecretsForm.submit(params);
      if (secretAnswer) return;
      const result = await postComment(params);
      await clearCommentDraft();
      if (result?.phase === "ack") void refresh();
      else await refresh();
    } catch (error) {
      if (!state.disposed) reportCommentFailure(error);
    } finally {
      state.sending = false;
      paint();
    }
  }

  function reportCommentFailure(error) {
    const terminal = error.code === "task_terminal" || error.error_code === "task_terminal";
    if (terminal || !commentFailures.get(error)) notifyError("Could not add this comment", messageOf(error));
    if (terminal) void refresh();
  }

  async function postComment(params, draft = null) {
    const operationId = crypto.randomUUID();
    if (state.draft.trim() === params.body) {
      await commentDraft.write({ body: state.draft, submittedOperationId: operationId });
    }
    try {
      return await state.callRpc("tasks.comment", params, {
        operationId,
        owner: { kind: "task-comment", taskId: state.taskId, projectId: state.projectId },
        draft: draft || {
          body: params.body,
          attachments: params.attachments || [],
          files: state.files.map(({ name, size, mime, descriptor }) => ({ name, size, mime, descriptor, status: "ready" })),
        },
      });
    } catch (error) {
      const operation = commentOperation(operationId);
      if (!operation || unappliedComment(operation)) await releaseCommentDraft(operationId);
      const failure = error instanceof Error ? error : new Error(String(error));
      commentFailures.set(failure, operation);
      throw failure;
    }
  }

  function ownsCommentOperation(row) {
    return row?.owner?.kind === "task-comment" && row.owner.taskId === state.taskId && row.owner.projectId === state.projectId;
  }

  function commentOperation(operationId) {
    return state.writeOperations?.readOperations().find((row) => row.operationId === operationId && ownsCommentOperation(row))
      || ownedCommentOperations.get(operationId);
  }

  function hasSubmittedComment() {
    return Boolean(submittedComment()) || Boolean(state.draftOperationId && state.writeOperations
      && checkedCommentOwnership !== state.draftOperationId);
  }

  function resolveSubmittedCommentOwnership() {
    const operationId = state.draftOperationId;
    if (!operationId || checkedCommentOwnership === operationId) return;
    if (commentOperation(operationId) || !state.writeOperations?.get) {
      checkedCommentOwnership = operationId;
      return;
    }
    if (checkingCommentOwnership === operationId) return;
    checkingCommentOwnership = operationId;
    void state.writeOperations.get(operationId).then((row) => {
      if (ownsCommentOperation(row)) ownedCommentOperations.set(operationId, row);
      checkedCommentOwnership = operationId;
      checkingCommentOwnership = null;
      if (!state.disposed) paint();
    }).catch(() => {});
  }

  function unappliedComment(operation) {
    return provenExpiredFailure(operation)
      || operation.state === "failed" && (operation.effect || operation.confirmation?.effect) === "unapplied";
  }

  function submittedComment() {
    const operation = commentOperation(state.draftOperationId);
    return operation && !unappliedComment(operation) ? operation : null;
  }

  async function clearCommentDraft() {
    if (state.draft || state.draftOperationId) await commentDraft.write({ body: "" });
    if (state.files.length) comments?.clear();
  }

  async function releaseCommentDraft(operationId) {
    if (state.draftOperationId !== operationId) return;
    await commentDraft.write({ body: state.draft }).catch(() => {});
  }

  function consumeSubmittedCommentDraft() {
    const operation = submittedComment();
    if (!operation || consumingCommentDraft) return;
    const operationId = operation.operationId;
    consumingCommentDraft = operationId;
    void commentDraft.ready.then(async () => {
      if (state.disposed || state.draftOperationId !== operationId || !submittedComment()) return;
      await clearCommentDraft();
    }).finally(() => { consumingCommentDraft = null; }).catch(() => {});
  }

  async function restoreCommentDraft(saved) {
    await commentDraft.ready;
    if (state.sending) return false;
    if (state.disposed || !saved || state.draft || state.files.length) return true;
    state.files = saved.files || [];
    comments?.restoreDraft();
    await commentDraft.write({ body: saved.body || "" });
    return true;
  }

  async function retryComment(row) {
    await refresh();
    if (isFinished(state.task)) throw new Error("Change the task status before retrying.");
    const draft = row.draft || {};
    const params = { task_id: state.taskId, body: draft.body || "", ...(draft.attachments?.length ? { attachments: draft.attachments } : {}) };
    try {
      await postComment(params, draft);
    } catch (error) {
      if (!state.disposed) reportCommentFailure(error);
      throw error;
    }
    if (state.draft === draft.body) {
      await clearCommentDraft();
    }
    void refresh();
  }

  /// The tray stays mounted with the comment bar as uploads settle.
  let comments = null;
  let commentChips = "", restoredSecretComment = null;
  function syncCommentSecrets() {
    const form = host.querySelector("[data-task-composer]");
    if (!form || !comments) return;
    comments.setSecretAttachable(commentSecretsForm.attachable() && !state.sending);
    const refused = commentSecretsForm.refused();
    if (refused && restoredSecretComment !== refused.localId) restoreRefusedComment(refused);
    const tray = form.querySelector(".composer-tray");
    const chips = commentSecretsForm.chipsHtml();
    if (chips !== commentChips) {
      commentChips = chips;
      comments.refresh();
    }
    commentSecretsForm.wireChips(tray);
    commentSecretsForm.wireStatus(form);
    const discard = form.querySelector("[data-task-comment-discard]");
    discard.hidden = !commentSecretsForm.hasContent() || Boolean(commentSecretsForm.pending());
    discard.disabled = state.sending || commentSecretsForm.busy();
  }

  function restoreRefusedComment(attempt) {
    restoredSecretComment = attempt.localId;
    if (state.files.length || !attempt.params.attachments?.length) return;
    state.files = uploadedTaskFiles(attempt.params.attachments);
    comments.restoreDraft();
  }

  async function discardSecretComment() {
    const sure = await confirmAction({
      title: "Discard this comment?", intro: "The draft and its attached secrets will be discarded.",
      confirmLabel: "Discard", cancelLabel: "Keep writing", danger: true,
    });
    if (!sure || state.disposed) return;
    try {
      await commentSecretsForm.discard();
      await clearCommentDraft();
    } catch (error) {
      if (!state.disposed) notifyError("Could not discard this comment", messageOf(error));
    }
  }

  function wireCommentAttachments(form) {
    comments = mountComposerAttachments(form, {
      ids: { input: COMMENT_INPUT_ID },
      upload: (file, base64) =>
        state.callRpc("tasks.attach", {
          project_id: state.projectId,
          filename: file.name,
          content_b64: base64,
        }).catch((error) => { throw new Error(taskAttachmentRefusal(error)); }),
      onError: (message) => notifyError("Could not attach that file", message),
      accepting: () => !isFinished(state.task) && !state.sending && !commentSecretsForm.pending(),
      projectOnlySecrets: true, onSecret: commentSecretsForm.open, extraChipsHtml: commentSecretsForm.chipsHtml,
      wireExtraChips: commentSecretsForm.wireChips, hasExtra: commentSecretsForm.hasContent,
      readAttachments: () => state.files,
      writeAttachments: (entries) => {
        state.files = entries;
      },
      // The send press turns on the moment a file is in the tray, and off
      // again when the last one is taken out.
      onChange: syncCommentBox,
    });
  }

  function wireComposer() {
    const form = host.querySelector("[data-task-composer]");
    const field = host.querySelector(`#${COMMENT_INPUT_ID}`);
    wireCommentAttachments(form);
    const status = form.querySelector("[data-task-comment-status]");
    status.onclick = () => header.openStatus(status);
    form.querySelector("[data-task-comment-discard]").onclick = () => void discardSecretComment();
    syncCommentSecrets();
    field.oninput = () => {
      state.draft = field.value;
      state.draftOperationId = null;
      commentDraft.schedule({ body: field.value });
      syncCommentBox();
    };
    const hasCommentDraft = () => field.value.trim() || comments?.attachments().length || comments?.hasFailed() || commentSecretsForm.hasContent();
    field.onkeydown = (event) => {
      if (event.isComposing || event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      if (!hasCommentDraft()) return;
      form.requestSubmit();
    };
    const send = form.querySelector('button[type="submit"]');
    send.onmousedown = (event) => {
      if (form.ownerDocument.activeElement === field) event.preventDefault();
    };
    form.onsubmit = (event) => {
      event.preventDefault();
      field.focus({ preventScroll: true });
      void sendComment();
    };
  }

  /// The files filed with the task (#57), loaded through the conversation's
  /// own wiring: one attachment story in this client rather than two, so the
  /// refusal and the wire-went-away deferral are already answered for.
  ///
  /// `tasks.attachment` is the verb this asks for, and a bridge that does not
  /// have it yet refuses — which `wireThreadAttachments` draws as unavailable
  /// rather than as a picture that never arrives.
  ///
  /// The bytes are painted from the cache (core/taskAttachmentBodies.js), and
  /// every list on the page is wired — the body's and each comment's — so the
  /// lightbox steps through the one that was pressed.
  const attachmentState = createThreadState({ ownerId: `task:${options.taskId}` });
  const attachmentBodies = createTaskAttachmentBodies({
    deviceId: state.deviceId,
    taskId: state.taskId,
    call: (...args) => state.callRpc(...args),
  });
  const wireAttachments = () =>
    wireThreadAttachments(host.querySelector(".task-page-main"), async (path) => ({
      ...await attachmentBodies.load(path),
      onBlob: () => void attachmentBodies.forget(path),
    }), attachmentState);

  /** Wire what a paint stood up, and nothing it left alone. */
  function wire(painted) {
    if (painted.has("review")) wireReview();
    if (painted.has("timeline")) wireReviewComments();
    if (painted.has("body-preview")) wireChecklist();
    if (["body-preview", "attachments", "timeline"].some((part) => painted.has(part))) wireAttachments();
  }

  function wireChecklist() {
    host.querySelectorAll('.task-page-body input[data-task-index]').forEach((input) => {
      input.onchange = async () => {
        const source = state.task.body;
        const checked = input.checked;
        const saved = await bodyWrites.press(Number(input.dataset.taskIndex), checked, source);
        // A refusal before the optimistic cache write leaves this node in
        // place. Restore its native tick too, without touching a newer body.
        if (!saved && input.isConnected && state.task?.body === source) input.checked = !checked;
      };
    });
    syncChecklist();
  }

  function syncChecklist() {
    host.querySelectorAll('.task-page-body input[data-task-index]').forEach((input) => {
      input.disabled = !state.checklistSupported || bodyWrites.busy() || Boolean(bodySecrets.pending()) || bodySecrets.busy();
    });
  }

  function checklistFieldSnapshot() {
    const active = document.activeElement;
    if (!active?.matches('.task-page-body input[data-task-index]') || !host.contains(active)) return null;
    return { element: active, index: active.dataset.taskIndex };
  }

  function restoreChecklistFocus() {
    const saved = checklistFocus;
    checklistFocus = null;
    if (!saved) return;
    const active = document.activeElement;
    // Keep a reader who moved into the comment box or another control there.
    if (active !== document.body && active !== saved.element) return;
    host.querySelector(`.task-page-body input[data-task-index="${saved.index}"]`)?.focus({ preventScroll: true });
  }

  function wireReview() {
    reviewPage?.dispose();
    reviewPage = mountTaskReviewPage(host.querySelector('[data-task-review]'), {
      ...options, dedicated: reviewTemplate, taskHeaderOutside: reviewTemplate,
      initialView: continuingReviewComments || state.commentId ? "comments" : null,
      feedbackHost: host.querySelector('[data-review-feedback-host]'), task: () => state.task, rows: () => [...state.anchorRows, ...state.rows], workspaces: projectWorkspaces, onTaskChanged: refresh,
      generationOf: () => deviceSession(state.deviceId),
      keepReadingPlace: paintReviewKeepingPlace,
    });
  }

  function syncCommentBar() {
    timelineNavigation.sync();
    commentReviewActions?.sync();
    commentBar?.sync();
  }

  function paintReviewKeepingPlace(repaint) {
    paintTimelineOpening(() => {
      repaint();
      syncCommentBar();
    });
    markRoutedComment();
    syncCommentBar();
    scheduleRead();
  }

  function wireReviewComments() {
    const older = host.querySelector("[data-task-timeline-older]");
    if (older) older.onclick = () => void readOlderHistory();
    replyNavigation.wire();
    host.querySelectorAll("[data-task-ask-dismiss]").forEach((button) => {
      button.onclick = () => void dismissAsk(button.dataset.taskAskDismiss);
    });
    host.querySelectorAll('[data-review-anchor]').forEach((button) => {
      button.onclick = () => void reviewPage?.openAnchor(JSON.parse(button.dataset.reviewAnchor));
    });
    host.querySelectorAll('[data-review-reply]').forEach((button) => {
      button.onclick = () => {
        const row = [...state.anchorRows, ...state.rows].find((item) => item.key === button.dataset.reviewReply);
        if (row) void reviewPage?.reply({ ...row, id: row.key });
      };
    });
  }

  async function dismissAsk(commentId) {
    if (archiveView.readOnly() || isFinished(state.task) || dismissingAsks.has(commentId)) return;
    const authority = captureTaskAction(state);
    dismissingAsks.add(commentId);
    paint();
    try {
      await wrapTaskMutationCall(state.deviceId, DISMISS_TASK_ASK, () => dispatchTaskAction(authority,
        DISMISS_TASK_ASK, { task_id: authority.taskId, comment_id: commentId }));
      if (!state.disposed) void refresh();
    } catch (error) {
      if (!state.disposed) notifyError("Could not dismiss this ask", messageOf(error));
    } finally {
      dismissingAsks.delete(commentId);
      if (!state.disposed) paint();
    }
  }

  // The head keeps the same button while cache publications update it.
  function paintWatch() {
    syncWatchButton(host.querySelector(WATCH_BUTTON_SELECTOR), watchStateOf(state.task));
  }

  function wireWatch() {
    const button = host.querySelector(WATCH_BUTTON_SELECTOR);
    if (!button) return;
    paintWatch();
    button.onclick = () => {
      const authority = captureTaskAction(state);
      // Watch and unwatch share the mutation fence. The committed toggle
      // determines which verb to send.
      void wrapTaskMutationCall(state.deviceId, "tasks.watch", () =>
        dispatchTaskWatchPress(authority).catch((error) => notifyCommandFailure(
          error, "Could not change whether you are watching this task", "This bridge does not support watching tasks.",
        )));
    };
  }

  // ---- lifecycle -----------------------------------------------------------

  const commentSecrets = watchTaskCommentSecretCoverage({
    owner: () => captureTaskAction(state),
    rows: () => [...state.rows, ...state.anchorRows],
    active: () => !state.disposed && taskSecrets.model().supported,
  });
  const taskSecrets = mountTaskSecrets(host, { ...state, onChange: () => { paint(); commentSecrets.refresh(); } });
  const stopGreeting = onBridgeGreeted((deviceId) => {
    if (state.disposed || deviceId !== state.deviceId) return;
    canMarkRead = carriesWatching(state.deviceId);
    commentSecrets.reconnect();
    openingHistoryCursor = null;
    continueOpeningHistory();
    scheduleRead();
  });

  commentRecovery = mountTaskCommentRecovery({
    host, service: state.writeOperations, taskId: state.taskId, projectId: state.projectId,
    restoreDraft: restoreCommentDraft, retry: retryComment, onChange: paint,
    canRetry: () => !isFinished(state.task), onTerminal: () => void refresh(),
  });
  const releaseSyncTask = registerScopedSync({ deviceId: state.deviceId, projectId: state.projectId,
    scope: taskSyncScope(state.taskId) });
  if (options.layoutReady) {
    const show = () => { waitingForLayout = false; paint(); };
    void options.layoutReady.then(show, show);
  }
  paint();
  void paintFromCache().then(async () => { await refreshForMount(); await readRoutedComment(); });
  // The view has no timer. Durable scopes use the engine's 30-second head
  // checks; legacy reads follow pushes. An item that names this task
  // is what re-reads it, and the pass behind that (core/cacheSync.js) is the
  // whole of the safety net.
  const watcher = watchChanges({
    refresh: () => { void refresh(); void referenceLookups.refresh(); reviewPage?.refresh(); },
    entity: state.projectId,
    deviceId: state.deviceId,
  // Named only where the bridge carries them (core/trackerPush.js): every
  // kind in one subscribe shares that call's fate, and a refused one takes
  // this device's other subscriptions with it.
    kinds: tasksPushKinds(state.deviceId),
    mode: "realtime",
    onChanges: (items) => {
      void referenceLookups.refresh();
      if (namesTask(items, state.taskId)) { void refresh(); reviewPage?.refresh(); }
    },
  });

  return {
    /** The feed moved: the workspaces a link points at and the agents an
     *  assignee is named by may have. Nothing is re-read from the bridge. */
    feedMoved() { paint(); reviewPage?.feedMoved(); },
    dispose() {
      archiveView.dispose();
      state.disposed = true;
      taskSecrets.dispose();
      bodySecrets.dispose();
      commentSecretsForm.dispose();
      releaseSyncTask();
      replyNavigation.dispose();
      bodyWrites.dispose();
      bodyEditor.dispose();
      bodyDisclosure.dispose();
      header.dispose();
      headerScroll.dispose();
      subtasks.dispose();
      reviewPage?.dispose();
      commentDraft.dispose();
      commentRecovery.dispose();
      host.removeEventListener("scroll", scheduleRead);
      view.cancelAnimationFrame(readFrame);
      stopWaitingForReader();
      watcher.dispose();
      stopGreeting();
      taskWatcher();
      editsWatcher();
      columnsWatcher();
      listColumnsWatcher();
      contentHeaderWatcher();
      stopWatchControl();
      stopWatchControlLifetime();
      stopOrdinaryMutations();
      deferredTaskRead = null;
      checklistSupportWatcher();
      reviewWatcher();
      referencesWatcher();
      referenceLookups.dispose();
      stopReviewCreationSupport();
      reads.dispose();
      timelineOpening?.dispose();
      host.classList.remove("task-opening-position");
      clearTaskTimelineLanding(host);
      timelineNavigation.dispose();
      commentReviewActions?.dispose();
      commentBar?.dispose();
      attachmentBodies.dispose();
    },
  };
}
