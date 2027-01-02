import { loadDeviceContexts, loadTaskFeed } from "./appChunks.js";
import "../styles/taskReview.css";
import "../styles/workspaceReview.css";
import { esc } from "./text.js";
import { readCached, subscribeCache, deleteCached } from "./localCache.js";
import { hashFromRoute } from "./router.js";
import { subscribeUiRecords } from "./localUiStore.js";
import { reviewCreateDraftAddress } from "./taskReviewDrafts.js";
import { reviewFailure } from "./taskReviewCache.js";
import { openReviewCreateForm, openReviewPushForm } from "./workspaceReviewForm.js";
import { readWorkspaceReviewContext, boundSourceFacts, pendingReviewText, canPushSource, shortReviewRef, sourcePushDestination } from "./workspaceReviewState.js";
import { workspaceRecoveryBlocked } from "./workspaceModel.js";
import { createWorkspaceReviewReads } from "./workspaceReviewReads.js";

async function reviewOptions(options) {
  if (options.callRpc) return options;
  const { contextFor } = await loadDeviceContexts();
  return { ...options, callRpc: (...asked) => {
    const context = contextFor(options.deviceId);
    if (!context) throw new Error("This machine is unavailable.");
    return context.rpc(...asked);
  } };
}

const activeForms = new Map();
function sharedWorkspaceForm(options, open) {
  const key = JSON.stringify([options.deviceId, options.projectId, options.workspaceId]);
  if (activeForms.has(key)) return activeForms.get(key);
  const promise = open({ ...options, onClosed: () => activeForms.delete(key) }).then((modal) => {
    if (!modal) activeForms.delete(key);
    return modal;
  }).catch((error) => { activeForms.delete(key); throw error; });
  activeForms.set(key, promise);
  return promise;
}

async function openConfiguredReview(options) {
  const configured = await reviewOptions(options);
  const context = await readWorkspaceReviewContext(options);
  if (canOpenPullRequest(context)) return openReviewCreateForm(configured);
  return null;
}

export const openWorkspaceReview = (options) => sharedWorkspaceForm(options, openConfiguredReview);
const canOpenPullRequest = (context) => context.support.open;

const statusLabels = { open: "Open", approved: "Approved", changes_requested: "Changes requested", merged: "Merged", closed: "Closed" };
const reviewRoute = (options, taskId) => ({ name: "trackerTask", deviceId: options.deviceId, projectId: options.projectId, taskId });
const reviewHref = (options, taskId) => hashFromRoute(reviewRoute(options, taskId));

function sourceActionHtml(fact, support, terminal) {
  const { binding, differentBranch } = fact;
  const pending = pendingReviewText(fact);
  const destination = sourcePushDestination(fact);
  if (differentBranch) return switchBranchHtml(fact);
  if (support.push && !terminal && canPushSource(fact)) return `<button class="btn" type="button" data-review-push="${esc(binding.directory_id)}">Push · ${esc(pending)}<span class="workspace-review-destination">${esc(destination)}</span></button>`;
  return `<span>${esc(pending)}</span>`;
}

function switchBranchHtml({ binding, source }) {
  const current = source?.refs?.current;
  const branch = current?.name || current?.kind || source?.directory.branch;
  return `<p>Checked out on ${esc(branch)}. Review branch: <code>${esc(shortReviewRef(binding.dedicated_branch_ref))}</code></p><button class="btn" type="button" data-review-switch="${esc(binding.directory_id)}">Switch back to review branch</button>`;
}

function sourceHtml(fact, support, terminal) {
  const { binding, source } = fact;
  const label = source?.directory.name || binding.directory_id;
  const dirty = source?.status?.files?.length;
  return `<div class="workspace-review-publication"><strong>${esc(label)}</strong><span>${esc(shortReviewRef(binding.base_branch_ref))} ← ${esc(shortReviewRef(binding.dedicated_branch_ref))}</span>
    ${sourceActionHtml(fact, support, terminal)}${fact.sinceReview ? `<span>${esc(fact.sinceReview)}</span>` : ""}
    ${dirty > 0 ? `<span>${dirty} uncommitted file${dirty === 1 ? "" : "s"} excluded</span>` : ""}</div>`;
}

function entryIdentity(context) {
  const review = context.held?.review;
  const candidate = context.workspace?.active_review;
  const summary = candidate && candidate.workspace_id === (context.workspace?.workspace_id || context.workspace?.id) ? candidate : {};
  return { review, summary, task: context.held?.task || {} };
}

function snapshotHtml(review, summary) {
  const snapshot = review?.snapshots?.at(-1);
  const count = review?.snapshots?.length ?? summary.snapshot_count;
  return `${snapshot ? `<span>Snapshot ${snapshot.number}</span>` : ""}${count !== undefined ? `<span>${count} snapshot${count === 1 ? "" : "s"}</span>` : ""}`;
}

function linkedReviewHtml(context, options, taskId) {
  const { review, summary, task } = entryIdentity(context);
  const status = cachedReviewStatus(review, summary);
  const number = task.number || summary.task_number;
  const title = task.title || summary.title || "Review";
  const terminal = ["closed", "merged"].includes(status);
  return `<div class="workspace-review-heading"><h2>Changes</h2><a data-review-link href="${esc(reviewHref(options, taskId))}">${number ? `#${Number(number)} ` : ""}${esc(title)}</a>
      <span class="workspace-review-badge">${esc(statusLabels[status] || status)}</span>${snapshotHtml(review, summary)}<a class="btn" data-review-view href="${esc(reviewHref(options, taskId))}">View review</a>${context.support.open ? resumeOpeningHtml(context.createDraft) : ""}</div>
      ${boundSourceFacts(context).map((fact) => sourceHtml(fact, context.support, terminal)).join("")}
      ${dispatchFailureHtml(context.held)}`;
}
const cachedReviewStatus = (review, summary) => summary.version > review?.version
  ? summary.status : review?.pull_request?.status || summary.status || "open";
const resumeOpeningHtml = (draft) => draft?.submitted
  ? `<button type="button" class="btn" data-workspace-review>${draft.dispatchFailed ? "Retry reviewer dispatch" : "Resume opening"}</button>` : "";
const dispatchFailureHtml = (held) => held?.reviewer_dispatch?.state === "failed"
  ? `<p class="warn">${esc(held.reviewer_dispatch.error)}</p>` : "";

function openReviewHtml(context) {
  if (canOpenPullRequest(context)) return `<button type="button" class="btn" data-workspace-review>Request review</button>`;
  return workspaceRecoveryBlocked(context.workspace) ? "" : `<span>Update the bridge to request reviews</span>`;
}

function entryHtml(context, options) {
  const { review, summary } = entryIdentity(context);
  const taskId = review?.task_id || summary?.task_id;
  if (taskId && review?.mode === "pull_request") return linkedReviewHtml(context, options, taskId);
  if (summary.task_id) return linkedReviewHtml(context, options, taskId);
  return `<div class="workspace-review-heading"><h2>Changes</h2>${openReviewHtml(context)}</div>`;
}

async function switchReviewBranch(options, fact) {
  await options.callRpc("git.checkout_ref", { workspace_id: options.workspaceId, source_id: fact.binding.source_id, full_ref: fact.binding.dedicated_branch_ref });
  const { refreshFeed } = await loadTaskFeed();
  const { contextFor } = await loadDeviceContexts();
  const entityId = fact.source.entityId;
  await deleteCached(["refs", "status", "log", "unpushed", "diff"].map((kind) => ({ deviceId: options.deviceId, entityId, kind })));
  if (contextFor(options.deviceId)) void refreshFeed(options.deviceId);
}

export function mountWorkspaceReviewEntry(host, options) {
  let disposed = false;
  let visible = true;
  let modal = null;
  let revision = 0;
  let html = null;
  const reads = createWorkspaceReviewReads({ ...options, active: () => !disposed && visible });
  async function paint() {
    const read = ++revision;
    const context = await readWorkspaceReviewContext(options);
    if (disposed || read !== revision) return;
    reads.select(context);
    const next = entryHtml(context, options);
    if (html === next) { wirePublication(context); return; }
    html = next;
    replaceEntryHtml(host, next);
    const open = host.querySelector("[data-workspace-review]");
    if (open) open.onclick = async () => {
      modal = await openWorkspaceReview(options);
      if (disposed) modal?.close();
    };
    if (options.navigate) host.querySelectorAll("[data-review-link], [data-review-view]").forEach((link) => {
      link.onclick = (event) => { event.preventDefault(); options.navigate(reviewRoute(options, context.held?.review?.task_id || context.workspace.active_review.task_id)); };
    });
    wirePublication(context);
  }
  function wirePublication(context) {
    const facts = boundSourceFacts(context);
    host.querySelectorAll("[data-review-push]").forEach((button) => { button.onclick = async () => {
      const fact = facts.find((entry) => entry.binding.directory_id === button.dataset.reviewPush);
      modal = await sharedWorkspaceForm(await reviewOptions(options), (configured) => openReviewPushForm(configured, context.held.review, fact));
      if (disposed) modal?.close();
    }; });
    host.querySelectorAll("[data-review-switch]").forEach((button) => { button.onclick = async () => {
      button.disabled = true;
      try { await switchReviewBranch(await reviewOptions(options), facts.find((fact) => fact.binding.directory_id === button.dataset.reviewSwitch)); }
      catch (failure) { const error = document.createElement("p"); error.setAttribute("role", "alert"); error.textContent = reviewFailure(failure); host.appendChild(error); }
      finally { button.disabled = false; }
    }; });
  }
  const unwatch = subscribeCache({ deviceId: options.deviceId }, () => void paint());
  const unwatchDraft = subscribeUiRecords(reviewCreateDraftAddress(options), () => void paint());
  void paint();
  return {
    setVisible(shown) {
      if (visible === shown || disposed) return;
      visible = shown;
      if (!shown) reads.suspend();
      else void paint();
    },
    dispose() { disposed = true; reads.dispose(); unwatch(); unwatchDraft(); return modal?.close(); },
  };
}

function replaceEntryHtml(host, next) {
  const focused = host.contains(document.activeElement) ? document.activeElement : null;
  const selector = focused?.getAttributeNames().find((name) => name.startsWith("data-"));
  const focusValue = selector && focused.getAttribute(selector);
  host.classList.add("workspace-review-entry");
  host.innerHTML = next;
  if (selector) Array.from(host.querySelectorAll(`[${selector}]`)).find((field) => field.getAttribute(selector) === focusValue)?.focus();
}
