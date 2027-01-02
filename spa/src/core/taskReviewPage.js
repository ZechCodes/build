import { isFinished } from "./trackerModel.js";
import { agentModelsFromFeed } from "./agentModelBadge.js";
import { agentDisplayName, projectAgentName } from "./agentName.js";
import { projectName } from "./trackerAssignee.js";
import "../styles/taskReview.css";
import { mountReviewDecision } from "./taskReviewDecision.js";
import { REVIEW_TASK_FRAME, mountReviewLayout } from "./taskReviewLayout.js";
import { readCached, subscribeCache } from "./localCache.js";
import { reviewSupportAddress, readReviewSupport, reviewSupportFor, NO_REVIEW_SUPPORT } from "./taskReviewSupport.js";
import { createTaskReviewRepository, reviewAddress } from "./taskReviewCache.js";
import { readReviewUntilHeld } from "./coldReviewRead.js";
import { createReviewCommitsReader, reviewCommitsAddress } from "./taskReviewReads.js";
import { reviewSnapshot, reviewDirectory, reviewHeadHtml, reviewDirectoryHtml, reviewRailHtml, reviewBaseline, reviewComparisonBaseline, reviewSinceCount, reviewAuthorLabel } from "./taskReviewRender.js";
import { selectionForReview, routeReviewSelection, reviewAnchorSelection, switchReviewSelection } from "./taskReviewSelection.js";
import { mountTaskReviewControls } from "./taskReviewControls.js";
import { mountTaskReviewActions } from "./taskReviewActions.js";
import { mountTaskReviewChanges } from "./taskReviewChanges.js";
import { mountTaskReviewFiles } from "./taskReviewFiles.js";
import { mountTaskReviewCreate } from "./taskReviewCreate.js";
import { mountTaskReviewFeedback, openTaskReviewer } from "./taskReviewFeedback.js";
import { wireDirectoryTabs } from "./workspaceDirectoryTabs.js";
import { readTaskRecord, taskAddress } from "./trackerCache.js";
import { timelineRows } from "./trackerTimeline.js";
import { resolveReviewFileReference } from "./reviewFileReference.js";
import { hasReviewCommitPrefix, resolveReviewCommitReference } from "./reviewCommitReference.js";
import { installReviewLinkNavigation } from "./reviewLinkNavigation.js";
import { openWorkspaceReview } from "./workspaceReviewEntry.js";
import { esc } from "./text.js";
import { refreshFeed } from "./taskFeed.js";

const FRAME = `<header class="task-review-header"><div data-review-head></div><div data-review-legacy-notice></div><div data-review-verdict-host></div><details class="task-review-more" data-review-more><summary>More</summary><div class="task-review-more-body"><div data-review-controls></div><div data-review-git-actions></div></div></details></header><aside class="task-review-navigation" aria-label="Review commits"><button type="button" class="task-review-sheet-close btn" data-review-commits-close>Close commits</button><div data-review-directories></div><nav data-review-rail></nav></aside><section class="task-review-centre"><div class="task-review-views" role="group" aria-label="Directory view"><button class="btn" type="button" data-review-view="changes">Changes</button><button class="btn" type="button" data-review-view="files">Files</button><button class="btn task-review-comments-tab" type="button" data-review-view="comments">Comments <span data-review-pending-badge hidden></span></button></div><p data-review-newer-snapshot class="warn" role="status" hidden></p><p data-review-notice class="sub" role="status" hidden></p><p data-review-error class="warn" role="status" hidden></p><p data-review-comment-unavailable class="sub" hidden></p><div data-review-content></div></section><div data-review-feedback-host class="task-review-standalone-feedback"></div>`;
const setHtml = (node, html) => { if (node.__reviewHtml !== html) { node.innerHTML = html; node.__reviewHtml = html; } };

function postedBatchAnchors(rows, snapshotId) {
  const own = rows.filter((row) => (row.actor || row.author)?.kind === "user");
  const lastVerdict = own.findLastIndex((row) => row.opinion?.snapshot_id === snapshotId);
  return own.slice(lastVerdict + 1).filter((row) => row.anchor?.snapshot_id === snapshotId).map((row) => row.anchor);
}

function initialSelection(options, dedicated) {
  const selection = options.reviewRoute || (dedicated ? { view: "comments" } : {});
  return options.initialView ? { ...selection, view: options.initialView } : selection;
}

function standaloneHosts(options, node) {
  return {
    gitHost: node("git-actions"), verdictHost: node("verdict-host"),
    feedbackHost: options.feedbackHost || node("feedback-host"),
  };
}

// Review controls use short names and inline comments use full identities.
// Project both from one roster per paint, leaving the saved task intact.
function reviewTask(task, { feed, projectKey }) {
  if (!feed || !projectKey) return task;
  const view = typeof feed === "function" ? feed() : feed;
  const agents = agentModelsFromFeed(view, projectKey);
  const project = projectName(view, projectKey);
  const identities = { ...task.identities };
  for (const [id, identity] of Object.entries(identities)) {
    const agent = agents[id];
    if (!agent || identity.available === false) continue;
    const name = agent.project_role === "coordinator" ? projectAgentName(project, agent) : agentDisplayName(agent);
    identities[id] = { ...identity, name };
  }
  return { ...task, identities };
}

/** Saved review content is drawn from cache; the URL owns the reading place. */
export function mountTaskReviewPage(host, options) {
  if (options.dedicated === false) return mountTaskReviewCreate(host, options);
  const { deviceId, projectId, taskId, callRpc } = options;
  const scope = { deviceId, projectId, taskId };
  const repository = createTaskReviewRepository({ ...scope, callRpc, generationOf: options.generationOf });
  let record = null;
  let support = NO_REVIEW_SUPPORT;
  const dedicated = Boolean(options.taskHeaderOutside);
  let selection = initialSelection(options, dedicated);
  // Conversation and Commits hide the centre pane without losing its reader.
  let contentView = selection.view === "files" ? "files" : "changes";
  let rows = [];
  let commits = null;
  let commitsReader = null;
  let commitsKey = "";
  let commitPageCursor = null;
  let commitPending = false;
  let disposed = false;
  let selectionGeneration = 0;
  let feedback = null;
  let feedbackKey = "";
  let canonicalized = Boolean(options.commentId);
  let readSerial = 0;
  let cachePaint = Promise.resolve();
  let notice = "";
  let pane = null;
  let paneKey = "";
  let panePlace = "";
  let controls = null;
  let controlsKey = "";
  let gitActions = null;
  let gitActionsKey = "";
  let picker = null;
  let confirmations = new AbortController();
  let retryPending = false;
  let reviewRead = null;
  host.classList.add("task-review");
  host.innerHTML = dedicated ? REVIEW_TASK_FRAME : FRAME;
  const node = (part) => host.querySelector(`[data-review-${part}]`);
  const review = () => record?.review || null;
  const isPr = () => review()?.mode === "pull_request";
  const controlState = () => isPr() ? "" : review()?.state;
  const snapshot = () => selection.fileRef || hasReviewCommitPrefix(selection)
    ? review()?.snapshots?.find((row) => row.number === selection.revision) : reviewSnapshot(review(), selection.snapshotId);
  const directory = () => reviewDirectory(snapshot(), selection.directoryId);
  const workspaces = () => options.workspaces?.() || [];
  const currentTask = () => options.task?.() || {};
  let namedTask = {};
  const taskNumber = () => currentTask().number;
  const baseline = () => reviewComparisonBaseline(review(), rows, snapshot());
  const identity = () => ({ ...scope, snapshot: snapshot(), directory: directory() });
  const layout = () => host.closest(".review-task-template") || host;

  const tabs = dedicated && mountReviewLayout(host, { choose: selectReview, setHtml });
  const decision = dedicated ? mountReviewDecision({
    decisionHost: layout().querySelector("[data-review-decision]"),
    feedbackHost: node("feedback-host"), trigger: node("open-feedback"),
  }) : null;
  const { gitHost, verdictHost, feedbackHost, feedbackOptions } = decision || standaloneHosts(options, node);
  const onListing = tabs ? tabs.listing : undefined;

  function choose(changes, transition = {}) {
    if (disposed) return;
    selectionGeneration++;
    if (tabs) tabs.rememberScroll();
    const next = switchReviewSelection(selection, changes, transition);
    const resolved = resolveFileReference(next);
    selection = normalizeSelection(resolved);
    if (!selection) return;
    paint();
    options.markReviewRoute?.({ name: "trackerTask", ...scope, review: routeReviewSelection(selection) });
  }

  function leaveReadingLayout() {
    layout().classList.remove("task-review-reading");
    layout().style.removeProperty("--task-review-reading-width");
  }

  function selectReview(changes) {
    leaveReadingLayout();
    choose(changes);
    if (tabs && !changes.line) tabs.restoreScroll();
  }

  function selectComparison(changes) {
    selectReview(tabs ? { ...changes, view: "changes" } : changes);
    if (!tabs) setSheet(false);
  }

  function legacyWorkspaceId() {
    const value = review();
    return value?.workspace_id || snapshot()?.workspace_id || currentTask().links?.workspace_ids?.[0];
  }
  function paintLegacyNotice() {
    const workspaceId = legacyWorkspaceId();
    const workspace = workspaces().find((item) => (item.workspace_id || item.id) === workspaceId);
    const request = workspaceId && support.open && support.forTask;
    const action = request ? `<button class="btn" type="button" data-review-request-legacy>Request a review from @${esc(workspace?.name || "workspace")}</button>` : "";
    const html = review() && !isPr() ? `<p data-review-legacy-read-only>Legacy review (read-only)</p>${action}` : "";
    setHtml(node("legacy-notice"), html);
    const button = node("legacy-notice").querySelector('[data-review-request-legacy]');
    if (button) button.onclick = () => void requestLegacyReplacement(workspaceId);
  }
  async function requestLegacyReplacement(workspaceId) {
    picker = await openWorkspaceReview({ deviceId, projectId, workspaceId, forTaskId: taskId, callRpc, navigate: options.navigate });
    if (disposed || options.readOnly?.()) picker?.close();
  }

  function paintHead(saved) {
    paintLegacyNotice();
    if (tabs) tabs.update({ review: review(), task: namedTask, support, dir: directory(), saved, scope,
      workspaces: workspaces(), selection, commits, rows, baseline: baseline() });
    else setHtml(node("head"), reviewHeadHtml(review(), saved, support, { task: namedTask, scope, showTitle: !options.taskHeaderOutside, sinceCount: reviewSinceCount(record, reviewBaseline(review(), rows), directory()) }));
    const select = host.querySelector('[data-review-snapshot]');
    if (select) select.onchange = () => {
      const target = review().snapshots.find((row) => row.id === select.value);
      selectReview({ snapshotId: target.id, revision: target.number });
    };
    const refresh = host.querySelector('[data-review-refresh]');
    if (refresh) refresh.onclick = () => { void repository.refresh(); void pane?.refresh(); void commitsReader?.refresh(); };
    const assign = host.querySelector('[data-review-reviewer]');
    if (assign) assign.onclick = () => {
      picker = openTaskReviewer({ ...options, task: namedTask, snapshot: saved, onAssigned: options.onTaskChanged });
      void options.refreshCatalog?.().then((catalog) => picker?.setCatalog(catalog));
    };
    const retry = host.querySelector('[data-review-retry-delivery]');
    if (retry) {
      retry.disabled = retryPending;
      retry.onclick = () => void retryDelivery(retry.dataset.reviewRetryDelivery);
    }
    const open = host.querySelector('[data-review-commits-open]');
    if (open) open.onclick = () => setSheet(true);
  }

  async function retryDelivery(commentId) {
    if (retryPending) return;
    retryPending = true;
    notice = "";
    paint();
    try { await repository.mutate("retryDelivery", { comment_id: commentId }); }
    catch (error) { notice = error.message || "Couldn’t retry delivery."; }
    finally { retryPending = false; if (!disposed) paint(); }
  }

  function setSheet(open) {
    if (open) leaveReadingLayout();
    host.classList.toggle("task-review-sheet-open", open);
    host.querySelector('[data-review-commits-open]')?.setAttribute("aria-expanded", String(open));
    if (open) host.querySelector('[data-review-range]')?.focus();
    else host.querySelector('[data-review-commits-open]')?.focus();
  }
  function paintControls(saved) {
    const key = JSON.stringify([saved?.id, support, controlState(), review()?.mode]);
    if (controlsKey === key) return controls?.update(review(), isPr() ? record : workspaces());
    controlsKey = key;
    controls?.dispose();
    controls = mountTaskReviewControls(node("controls"), {
      get confirmationSignal() { return confirmations.signal; },
      ...scope, snapshot: saved, review: review(), record, repository, support, callRpc, workspaces: workspaces(), keepReadingPlace: options.keepReadingPlace,
      onReclaimed: () => refreshFeed(deviceId),
      onTaskChanged: options.onTaskChanged,
      onSaved: async (verb) => {
        if (verb !== "snapshot") return;
        await repository.refresh();
        await hydrate();
        selectReview({ snapshotId: review()?.snapshots.at(-1)?.id, revision: review()?.snapshots.at(-1)?.number });
      },
    });
  }

  function paintGitActions(saved) {
    const key = saved ? JSON.stringify([saved.id, support, controlState(), review()?.mode]) : "";
    if (gitActionsKey === key) return gitActions?.update(review(), record);
    gitActionsKey = key;
    gitActions?.dispose();
    gitActions = null;
    gitHost.innerHTML = "";
    if (saved) gitActions = mountTaskReviewActions(gitHost, {
      ...scope, snapshot: saved, review: review(), record, repository, support, onTaskChanged: options.onTaskChanged, keepReadingPlace: options.keepReadingPlace,
    });
  }


  const isTerminal = () => isFinished(currentTask()) || ["merged", "closed", "rejected"].includes(review()?.pull_request?.status);
  const feedbackAvailable = (saved) => isPr() && support.comments && saved;
  function paintFeedback(saved) {
    const allowOpinion = support.pullRequests;
    const key = feedbackAvailable(saved) ? JSON.stringify([saved.id, allowOpinion, isPr(), support, currentTask().assignee, reviewAuthorLabel(review(), namedTask, support)]) : "";
    if (key === feedbackKey) return feedback?.update();
    feedbackKey = key;
    feedback?.dispose();
    feedback = null;
    const target = feedbackHost;
    target.innerHTML = "";
    if (key) feedback = mountTaskReviewFeedback(target, {
      get confirmationSignal() { return confirmations.signal; },
      ...scope, ...feedbackOptions, snapshot: saved, callRpc, allowOpinion, reviewMode: review()?.mode, support, task: namedTask, authorLabel: reviewAuthorLabel(review(), namedTask, support), writeOperations: options.writeOperations, taskNumber: taskNumber(), verdictHost, feed: options.feed, projectKey: options.projectKey,
      keepReadingPlace: options.keepReadingPlace, allowComments: () => !isTerminal() && !options.readOnly?.(), onTerminal: options.onTaskChanged,
      onSent: async () => { await repository.refresh(); await options.onTaskChanged?.(); },
      latestSnapshotId: () => review()?.snapshots.at(-1)?.id,
      priorAnchors: () => postedBatchAnchors(rows, saved.id),
      onJump: (anchor, view) => openDraftAnchor(anchor, view),
      onCount: (count) => {
        const badge = host.querySelector('[data-review-pending-badge]');
        badge.textContent = String(count); badge.hidden = !count;
      },
      placeComposer: (row, anchor) => pane?.placeComposer?.(row, anchor),
    });
  }

  async function openDraftAnchor(anchor, view = "changes") {
    if (!anchor) return;
    selectReview({ mode: anchor.commit ? "commit" : "all", commit: anchor.commit || null, view, directoryId: anchor.directory_id, path: anchor.path, side: anchor.side, line: anchor.line });
    await pane?.reveal?.(anchor);
  }

  function openFiles(path = "") { selectReview({ view: "files", path, side: null, line: null }); }


  function paintDirectories(saved, dir) {
    // Directory facts and source switching sit above the commit list.
    const html = saved ? reviewDirectoryHtml(saved, dir) : "";
    const template = document.createElement("template");
    template.innerHTML = html;
    if (saved?.directories.length < 2) template.content.querySelector(".workspace-dirtabs")?.remove();
    setHtml(node("directories"), template.innerHTML);
    const row = node("directories").querySelector('[role="tablist"]');
    if (row) wireDirectoryTabs(row, (id) => selectReview({ directoryId: id, view: selection.view === "commits" ? "commits" : null, path: "", side: null, line: null }));
  }

  function paintRail() {
    if (disposed) return;
    setHtml(node("rail"), reviewRailHtml({ support, selection, commits, baseline: baseline() }));
    node("rail").querySelectorAll('[data-review-range]').forEach((button) => {
      button.onclick = () => selectComparison({ mode: button.dataset.reviewRange });
    });
    node("rail").querySelectorAll('[data-review-commit]').forEach((button) => {
      button.onclick = () => selectComparison({ mode: "commit", commit: button.dataset.reviewCommit });
    });
    const more = node("rail").querySelector('[data-review-more-commits]');
    if (more) more.onclick = () => void commitsReader?.more();
  }

  function paintCommits(saved, dir) {
    const key = saved && dir?.is_git && support.commits ? JSON.stringify([saved.id, dir.id]) : "";
    if (key === commitsKey) return;
    commitsReader?.dispose();
    commitsReader = null;
    commits = null;
    commitPageCursor = null;
    commitsKey = key;
    if (key) commitsReader = createReviewCommitsReader({ ...identity(), callRpc, generationOf: options.generationOf,
      active: () => !disposed && commitsKey === key,
      onChange: (value) => {
        if (disposed || commitsKey !== key) return;
        commits = value;
        paint();
        canonicalizeRoute();
      } });
  }

  function comparison() {
    if (selection.mode === "commit" && support.commit) return { mode: "commit", commit: selection.commit };
    if (selection.mode === "since" && support.since && baseline()) return { mode: "since", from_snapshot_id: baseline().id };
    return { mode: "changes" };
  }

  const canCompose = () => !isTerminal() && isPr() && support.comments && (selection.view === "files" || selection.mode !== "commit" || support.anchorCommit);
  function commentCallbacks() {
    if (!canCompose()) return {};
    return {
      onComment: (anchor) => { void feedback?.comment(anchor, null, selection.view); },
      onReply: (comment, anchor) => { void feedback?.comment(anchor, comment.id || comment.key, selection.view); },
    };
  }

  function mountPane(saved, dir, view) {
    if (!dir || !support.diff) return;
    const content = node("content");
    if (dir.status === "unavailable" && view === "changes") { content.textContent = "Source unavailable"; return; }
    if (view === "changes" && dir.status === "not_git") {
      content.innerHTML = '<p>Not a Git repository</p><button class="btn" data-review-open-files>Open Files</button>';
      content.querySelector('button').onclick = () => openFiles();
      return;
    }
    const params = { ...identity(), workspaceId: review().workspace_id, keepReadingPlace: options.keepReadingPlace, callRpc,
      path: selection.path || "", anchor: selection.anchor, comparison: comparison(), comments: rows, identities: namedTask.identities, onListing, reviewSupport: support, reviewAssignee: currentTask().assignee,
      onOpenFile: openFiles,
      ...commentCallbacks(), priorRevision: baseline()?.number,
      onBeforePaint: () => feedback?.captureComposerFocus(),
      onPaint: placeInlineComposer,
      onSelectPath: (path) => {
        if (path !== selection.path) {
          panePlace = JSON.stringify([path, null]);
          choose({ path, side: null, line: null });
        }
      },
      onUnreadableCommit: () => { notice = "This commit is unavailable. Showing all changes for this revision."; choose({ mode: "all" }); },
    };
    pane = view === "files" ? mountTaskReviewFiles(content, params) : mountTaskReviewChanges(content, params);
  }

  function placeInlineComposer() {
    if (pane) feedback?.placeComposer();
    else queueMicrotask(() => feedback?.placeComposer());
  }

  const canMountPane = () => !commitPending && !selection.fileRef;
  function paintPane(saved, dir, view) {
    const key = JSON.stringify([saved?.id, dir?.id, view, support.diff, canCompose(), commitPending, comparison(), support.reject, currentTask().assignee]);
    if (key !== paneKey) {
      if (view === "changes") onListing?.(null);
      paneKey = key;
      panePlace = "";
      pane?.dispose();
      pane = null;
      node("content").innerHTML = "";
      if (canMountPane()) mountPane(saved, dir, view);
      // Each pane restores the supplied path/anchor during its own cache read.
      // Starting a second open here can outlive a subsequent tree selection.
      panePlace = JSON.stringify([selection.path, selection.anchor]);
      return;
    }
    pane?.updateComments?.(rows, namedTask.identities);
    paintPanePlace(view);
  }

  function paintPanePlace(view) {
    const place = JSON.stringify([selection.path, selection.anchor]);
    if (place === panePlace) return;
    panePlace = place;
    if (selection.anchor) void pane?.reveal?.(selection.anchor);
    else if (selection.path) void openSelectedPath(view);
  }

  function openSelectedPath(view) {
    if (view === "files") return pane?.open?.(selection.path);
    return pane?.selectPath?.(selection.path);
  }

  function paint() {
    if (disposed) return;
    if (options.keepReadingPlace) options.keepReadingPlace(paintContent);
    else paintContent();
  }

  function resolveFileReference(target) {
    const result = resolveReviewFileReference(review(), target);
    if (result.missing) notice = "File not found in this revision. Showing all changes.";
    return result.selection;
  }

  function normalizeSelection(target) {
    if (target.fileRef || (hasReviewCommitPrefix(target) && !review()?.snapshots?.some((row) => row.number === Number(target.revision)))) return target;
    return selectionForReview(review(), target) || target;
  }

  function resolveCommitReference() {
    const result = resolveReviewCommitReference(selection, commits);
    commitPending = Boolean(result.pending);
    if (commitPending && commits?.next_cursor && commitPageCursor !== commits.next_cursor) {
      commitPageCursor = commits.next_cursor;
      void commitsReader?.more();
    }
    if (result.selection === selection) return;
    selection = normalizeSelection(result.selection);
    if (result.missing) notice = result.missing === "ambiguous"
      ? "This commit prefix is ambiguous. Showing all changes for this revision."
      : "This commit was not found. Showing all changes for this revision.";
    options.markReviewRoute?.({ name: "trackerTask", ...scope, review: routeReviewSelection(selection) });
    canonicalized = true;
  }

  function paintContent() {
    namedTask = reviewTask(currentTask(), options);
    host.hidden = !support.get && !review();
    selection = resolveFileReference(selection);
    selection = normalizeSelection(selection);
    normalizeComparison();
    const saved = snapshot();
    const dir = directory();
    const view = selection.view || "changes";
    if (view === "files" || view === "changes") contentView = view;
    layout().dataset.reviewView = view;
    paintCommits(saved, dir);
    paintHead(saved);
    paintControls(saved);
    paintGitActions(saved);
    node("more").hidden = !review();
    paintFeedback(saved);
    decision?.update({ review: review(), record, snapshot: saved, task: namedTask, support, terminal: isTerminal() });
    paintDirectories(saved, dir);
    resolveCommitReference();
    paintRail();
    host.querySelectorAll('button[data-review-view]').forEach((button) => {
      const target = button.dataset.reviewView;
      if (button.closest(".task-review-views")) {
        const active = dedicated && view === "files" ? "changes" : view;
        button.setAttribute("aria-pressed", String(active === target));
      }
      button.onclick = () => {
        const next = dedicated && target === "changes" && dir?.status === "not_git" ? "files" : target;
        if (next === view && dedicated && !layout().classList.contains("task-review-reading")) return;
        selectReview({ view: next });
      };
    });
    paintPane(saved, dir, contentView);
    paintNotices(saved);
  }

  function normalizeComparison() {
    if (!selection.revision || selection.mode === "all" || selection.fileRef) return;
    const allowed = selection.mode === "commit" ? support.commit : support.since && baseline();
    if (allowed) return;
    notice = "This comparison is unavailable for this revision. Showing all changes.";
    selection = switchReviewSelection(selection, { mode: "all" });
  }

  function paintCommitNotice() {
    const pending = node("notice");
    pending.textContent = commitPending ? (commits?.read_error
      ? "Couldn’t load this revision’s commits. Waiting for a successful refresh."
      : "Waiting for this revision’s commits…") : "";
    pending.hidden = !pending.textContent;
  }

  function paintNotices(saved) {
    paintCommitNotice();
    paintNewRevision(saved);
    const commentNotice = node("comment-unavailable");
    commentNotice.hidden = isTerminal() || !isPr() || canCompose() || !support.comments;
    commentNotice.textContent = "Update this device’s bridge to comment on individual commits. You can still comment on All changes.";
    const error = node("error");
    error.textContent = notice || record?.error || "";
    error.hidden = !error.textContent;
  }

  function paintNewRevision(saved) {
    const newer = node("newer-snapshot");
    const latest = review()?.snapshots.at(-1);
    newer.hidden = !saved || saved.id === latest?.id;
    const canOpen = support.author && latest;
    const count = newRevisionCount(latest);
    const countText = Number.isSafeInteger(count) ? ` · ${count} commits` : "";
    setHtml(newer, latest ? `Revision ${latest.number} is ready${countText}${canOpen ? ' · <button type="button" class="btn" data-review-new-revision>View what changed</button>' : ""}` : "");
    const jump = newer.querySelector('[data-review-new-revision]');
    if (jump) jump.onclick = () => selectReview({ snapshotId: latest.id, revision: latest.number,
      view: "changes", mode: support.since && reviewComparisonBaseline(review(), rows, latest) ? "since" : "all", commit: null });
  }

  function newRevisionCount(latest) {
    if (!latest) return null;
    const dir = reviewDirectory(latest, selection.directoryId);
    return reviewSinceCount(record, reviewBaseline(review(), rows), dir);
  }

  async function hydrate() {
    const serial = ++readSerial;
    const [cached, capabilities, taskRecord] = await Promise.all([readCached(reviewAddress(scope)), readReviewSupport(deviceId), readTaskRecord(deviceId, projectId, taskId)]);
    if (disposed || serial !== readSerial) return;
    record = cached?.value || null;
    support = reviewSupportFor(record?.review, capabilities);
    rows = options.rows?.() || timelineRows(taskRecord?.timeline);
    paint();
    canonicalizeRoute();
  }

  function canonicalizeRoute() {
    if (canonicalized || !selection.revision || !review() || selection.fileRef || commitPending) return;
    canonicalized = true;
    const target = routeReviewSelection(selection);
    if (JSON.stringify(target) === JSON.stringify(routeReviewSelection(options.reviewRoute))) return;
    const route = { name: "trackerTask", ...scope, review: target };
    const automaticReviewOpening = options.automaticReviewOpening || !options.reviewRoute;
    options.markReviewRoute?.(route, { automaticReviewOpening });
  }
  async function anchorSelection(anchor) {
    const saved = review()?.snapshots.find((row) => row.id === anchor.snapshot_id);
    const dir = saved?.directories.find((row) => row.id === anchor.directory_id);
    if (!dir) return null;
    const held = await readCached(reviewCommitsAddress({ ...scope, snapshot: saved, directory: dir }));
    return reviewAnchorSelection(review(), anchor, { support, commits: held?.value });
  }
  const readForPaint = () => { cachePaint = hydrate(); return cachePaint; };
  const unwatchRecord = subscribeCache(reviewAddress(scope), () => void readForPaint());
  const unwatchTask = subscribeCache(taskAddress(deviceId, projectId, taskId), () => void readForPaint());
  const unwatchSupport = subscribeCache(reviewSupportAddress(deviceId), () => void readForPaint().then(restartReviewRead));
  const sheetClose = node("commits-close");
  if (sheetClose) sheetClose.onclick = () => setSheet(false);
  const onKey = (event) => { if (event.key === "Escape" && sheetClose) setSheet(false); };
  host.addEventListener("keydown", onKey);
  const stopReviewLinks = installReviewLinkNavigation(scope, (target) => {
    notice = "";
    choose({ snapshotId: null, path: "", side: null, line: null, commit: null, view: "changes", ...target });
  });
  async function needsReview() {
    const held = (await readCached(reviewAddress(scope)))?.value;
    return Boolean(held?.error && !held.review);
  }
  // A first visit can open before the device's support is cached. The read that
  // support allows replaces the one before it, so only one is ever retrying.
  function restartReviewRead() {
    if (disposed) return;
    reviewRead?.dispose();
    reviewRead = readReviewUntilHeld({ refresh: repository.refresh, needsReview });
  }
  const ready = readForPaint().then(async () => {
    await Promise.all([controls?.ready, gitActions?.ready, commitsReader?.ready, feedback?.ready]);
    restartReviewRead();
  });
  return {
    ready,
    whenPainted: () => cachePaint,
    feedMoved: paint,
    archiveChanged() {
      // The dialog moves the actual verdict buttons outside the locked page.
      if (options.readOnly?.()) {
        confirmations.abort();
        decision?.closeDialog();
        picker?.close();
      } else if (confirmations.signal.aborted) confirmations = new AbortController();
      // Reapply current submission rules after the page restores disabled states.
      queueMicrotask(() => feedback?.update());
    },
    showConversation() {
      if (dedicated && selection.view !== "comments") selectReview({ view: "comments" });
    },
    // Reconnect refreshes comparison failures/latest rails through the shared
    // cache service. A task invalidation only needs fresh review metadata.
    refresh() { void repository.refresh(); },
    async openAnchor(anchor) {
      if (disposed) return false;
      const generation = ++selectionGeneration;
      const target = await anchorSelection(anchor);
      if (disposed || generation !== selectionGeneration) return false;
      if (!target) {
        notice = "Original review context unavailable. The comment remains in the task timeline.";
        paint();
        return false;
      }
      notice = `Original context: Revision ${target.revision} · ${anchor.path} · ${anchor.side} line ${anchor.line}`;
      selectReview(target);
      await pane?.reveal?.(anchor);
      return true;
    },
    async reply(comment) {
      if (isTerminal()) return;
      const available = comment.anchor && await this.openAnchor(comment.anchor);
      if (disposed) return;
      choose({ view: available ? "changes" : "comments" });
      await feedback?.comment(available ? comment.anchor : null, comment.id);
    },
    dispose() {
      disposed = true;
      confirmations.abort();
      selectionGeneration++;
      reviewRead?.dispose();
      feedback?.dispose();
      decision?.dispose();
      if (tabs) tabs.dispose();
      unwatchRecord(); unwatchSupport(); unwatchTask();
      host.removeEventListener("keydown", onKey);
      stopReviewLinks();
      pane?.dispose(); controls?.dispose(); gitActions?.dispose(); commitsReader?.dispose(); picker?.close();
    },
  };
}
