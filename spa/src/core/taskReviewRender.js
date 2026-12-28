import { commitCopyButtonHtml } from "./copyButton.js";
import { ICON_GIT_COMMIT, ICON_USER } from "./icons.js";
import { esc } from "./text.js";
import { directoryTabsHtml } from "./workspaceDirectoryTabs.js";
import { hashFromRoute } from "./router.js";
import { ageText } from "./trackerChips.js";
import { taskReviewStatusLabel } from "./taskReviewSummaryRender.js";

export const reviewSnapshot = (review, id) => review?.snapshots.find((snapshot) => snapshot.id === id) || review?.snapshots.at(-1) || null;
export const reviewDirectory = (snapshot, id) => snapshot?.directories.find((directory) => directory.id === id) || snapshot?.directories[0] || null;
export const defaultReviewView = (directory) => directory?.status === "not_git" ? "files" : "changes";

const legacyStatusHtml = (review, support) => (support.snapshotRetired || support.reject) ? '<span class="task-review-summary" data-review-mode="snapshot">Legacy review</span>' : `<span class="task-review-summary">${review?.state === "completed" ? "Completed" : "Open"}</span>`;
const reviewTitleHtml = (task) => `<div class="task-review-title"><span>Review${task.number ? ` #${Number(task.number)}` : ""}</span><h1>${esc(task.title || "Review")}</h1></div>`;
const titleFor = (task, showTitle) => showTitle ? reviewTitleHtml(task) : "";
const sinceCountHtml = (count) => Number.isSafeInteger(count) ? `<span>${count} commits since your review</span>` : "";
function workTaskHtml(task, scope) {
  const id = task.links?.parent_task_id;
  return id ? `<a href="${esc(hashFromRoute({ name: "trackerTask", ...scope, taskId: id }))}">Work task</a>` : "";
}
function headerActionsHtml(snapshot, support, isPr) {
  const reviewer = snapshot && isPr ? `<button class="btn" type="button" data-review-reviewer title="Choose reviewer" aria-label="Choose reviewer">${ICON_USER}<span>Choose reviewer</span></button>` : "";
  const refresh = support.get && !isPr ? '<button class="btn" data-review-refresh>Refresh</button>' : "";
  return reviewer + refresh;
}
export function reviewHeadHtml(review, snapshot, support, { task = {}, scope = {}, sinceCount = null, showTitle = true } = {}) {
  const picker = snapshot ? snapshotPickerHtml(review, snapshot) : "";
  const isPr = review?.mode === "pull_request";
  const status = isPr ? reviewStatusHtml(review, support) : fallbackStatus();
  function fallbackStatus() {
    return review || showTitle ? legacyStatusHtml(review, support) : "";
  }
  const facts = isPr ? reviewBranchesHtml(review, snapshot) + reviewPeopleHtml(review, task, support) + reviewDeliveryHtml(review, support) : completionHtml(review);
  return `${titleFor(task, showTitle)}
    <div class="task-review-head">
      ${status}${picker}${headerActionsHtml(snapshot, support, isPr)}
      <button class="btn task-review-phone-commits" data-review-commits-open type="button" aria-label="Commits" title="Commits" aria-expanded="false">${ICON_GIT_COMMIT}<span>Commits</span></button>
    </div><div class="task-review-header-facts">${sinceCountHtml(sinceCount)}${workTaskHtml(task, scope)}${facts}</div>`;
}

export const completionHtml = (review) => review?.completion ? `<p class="task-review-completion">Completed: ${esc(review.completion.description)}</p>` : "";
const reviewStatusHtml = (review, support) => review.pull_request?.status === "rejected" && !support.reject ? "" : `<span class="task-review-summary" data-review-pr-status="${esc(review.pull_request?.status)}">${esc(taskReviewStatusLabel(review.pull_request?.status))}</span>`;
const revisionTime = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};
export const snapshotPickerHtml = (review, snapshot, compact = false) => `<label><span class="sr-only">Revision</span><select class="snug" data-review-snapshot aria-label="Revision"><button type="button"><selectedcontent></selectedcontent></button>${review.snapshots.map((row) =>
  `<option value="${esc(row.id)}"${row.id === snapshot.id ? " selected" : ""}>Revision ${row.number}${compact ? "" : " of " + review.snapshots.at(-1).number}<span> · ${esc(revisionTime(row.created_at))}</span></option>`).join("")}</select></label>`;
const shortBranch = (ref = "") => ref.replace(/^refs\/heads\//, "");

export function reviewAuthorLabel(review, task = {}, support = {}) {
  const id = support.author && review?.pull_request?.author;
  return id ? `@${task.identities?.[id]?.name || id}` : "The author";
}

function reviewerLabel(task) {
  const id = task.assignee?.agent_id;
  return id ? `@${task.identities?.[id]?.name || id}` : "You";
}

function reviewPeopleHtml(review, task, support) {
  if (!support.author) return "";
  const author = review.pull_request?.author ? `by ${esc(reviewAuthorLabel(review, task, support))}` : "Author not recorded";
  const assignee = task.assignee;
  const reviewer = reviewerLabel(task);
  return `<p data-review-people>${author} · Deciding reviewer: ${esc(reviewer)}${assignee?.agent_id ? " and you" : ""}</p>`;
}

export function reviewDeliveryHtml(review, support) {
  const delivery = support.verdictDelivery && review?.verdict_deliveries?.at(-1);
  if (!delivery) return "";
  const labels = { delivered: "Delivered", pending: "Pending (agent unavailable)", failed: "Failed" };
  const label = labels[delivery.state];
  if (!label) return "";
  const retry = delivery.state === "failed" && support.retryDelivery
    ? `<button type="button" class="btn" data-review-retry-delivery="${esc(delivery.comment_id)}">Retry delivery</button>` : "";
  return `<p data-review-delivery role="status">Verdict delivery: <span>${label}</span> ${retry}</p>`;
}

function reviewBranchesHtml(review, snapshot) {
  return `<div class="task-review-branches">${(review.bindings || []).map((binding) => bindingFactsHtml(binding, snapshot)).join("")}</div>`;
}

function bindingFactsHtml(binding, snapshot) {
  const directory = snapshot?.directories.find((row) => row.id === binding.directory_id);
  const base = directory?.base?.name || shortBranch(binding.base_branch_ref);
  const branch = directory?.branch || shortBranch(binding.dedicated_branch_ref);
  return `<p>${esc(directory?.name || binding.directory_id)} · <code>${esc(base)} ← ${esc(branch)}</code></p>`;
}

export function reviewDirectoryHtml(snapshot, directory) {
  if (!directory) return '<p class="sub">No directories in this revision.</p>';
  const tabs = directoryTabsHtml(snapshot.directories.map((row) => ({ sourceId: row.id, label: row.name, current: row.id === directory.id })));
  return `${tabs}<div class="task-review-facts">${directoryFacts(directory)}</div>`;
}

function directoryFacts(directory) {
  const dirty = directory.uncommitted_files ? `<p>${Number(directory.uncommitted_files)} uncommitted files not in this review</p>` : "";
  if (directory.status === "not_git") return '<p>Not a Git repository</p><p>Live files — not saved with this review</p>';
  if (directory.status === "unavailable") return `<p>Source unavailable</p><p>${esc(directory.reason || "")}</p>`;
  if (directory.status === "no_commits") return `<p>No commits yet</p>${dirty}`;
  return `${gitFacts(directory)}${dirty}`;
}

function commitFact(label, name, oid) {
  const commit = oid ? `<code title="${esc(oid)}">${esc(oid.slice(0, 7))}</code>${commitCopyButtonHtml(label.toLowerCase(), oid)}` : "";
  return `<div class="task-review-ref"><span>${label}</span>${commit}<code>${esc(name)}</code></div>`;
}

function gitFacts(directory) {
  const base = directory.base;
  const baseName = base?.name || (base?.kind === "empty_tree" ? "Empty tree" : "");
  return commitFact("Base", baseName, base?.oid) + commitFact("Head", directory.branch || "Detached HEAD", directory.head);
}

/** Only the user's opinion establishes their comparison baseline. */
export function reviewBaseline(review, rows = []) {
  const last = rows.filter((row) => (row.actor || row.author)?.kind === "user" && row.opinion?.snapshot_id).at(-1);
  return review?.snapshots.find((row) => row.id === last?.opinion.snapshot_id) || null;
}

const railButton = (mode, label, selection) => `<button class="task-review-range" type="button" data-review-range="${mode}" aria-pressed="${selection.mode === mode}">${label}</button>`;
function commitWhen(commit) {
  const stamp = commit.time || commit.authored_at || commit.author_time || commit.timestamp;
  const date = new Date(typeof stamp === "number" ? stamp * 1000 : stamp);
  return Number.isNaN(date.getTime()) ? "" : `· ${esc(ageText(date.toISOString()))}`;
}
const commitAuthor = (commit) => (typeof commit.author === "string" ? commit.author : commit.author?.name) || commit.author_name || "";
const commitAdditions = (commit) => Number(commit.additions ?? commit.insertions ?? 0);
function commitRailHtml(commit, selection) {
  const oid = commit.oid || commit.sha;
  return `<button type="button" class="task-review-commit" data-review-commit="${esc(oid)}" aria-pressed="${selection.commit === oid}"><strong>${esc(commit.subject)}</strong><span>${esc(commitAuthor(commit))} ${commitWhen(commit)}</span><span><code>${esc(oid.slice(0, 7))}</code><span class="task-review-count">+${commitAdditions(commit)} −${Number(commit.deletions ?? 0)}</span></span></button>`;
}
function railCommitsHtml(support, commits, selection) {
  if (!support.commits || !support.commit) return "";
  const entries = (commits?.commits || []).map((row) => commitRailHtml(row, selection)).join("");
  const more = commits?.next_cursor ? '<button class="btn" type="button" data-review-more-commits>Load more commits</button>' : "";
  return entries + more;
}
export function reviewRailHtml({ support = {}, selection = {}, commits = null, baseline = null }) {
  const since = support.since && baseline ? railButton("since", "Since my review", selection) : "";
  const error = commits?.read_error ? `<p class="sub">${esc(commits.read_error)}</p>` : "";
  return `<h2>Commits</h2>${railButton("all", "All changes", selection)}${since}${railCommitsHtml(support, commits, selection)}${error}`;
}

export function reviewComparisonBaseline(review, rows, selected) {
  const baseline = reviewBaseline(review, rows);
  return baseline && selected && baseline.number < selected.number ? baseline : null;
}

export function reviewSinceCount(record, baseline, directory) {
  if (!baseline || !directory) return null;
  const observation = record?.sync?.find((row) => row.directory_id === directory.id
    && row.snapshot_head === directory.head && row.reviewed_snapshot_id === baseline.id);
  return Number.isSafeInteger(observation?.commits_since_review) ? observation.commits_since_review : null;
}
