// The task owns the title, first post and timeline. The saved review supplies
// the byline, comparison tools, and a single sidebar (folded into Details).
import "../styles/taskReviewLayout.css";
import { esc } from "./text.js";
import { hashFromRoute } from "./router.js";
import { branchCopyButtonHtml } from "./copyButton.js";
import { ICON_COMMENT, ICON_GIT_COMMIT, ICON_FILE_CODE, ICON_CHEVRON_DOWN, ICON_HISTORY,
  ICON_WORKSPACE, ICON_SQUARE_CHECK, ICON_USER } from "./icons.js";
import { taskReviewSummaryHtml, taskReviewStatusLabel } from "./taskReviewSummaryRender.js";
import { completionHtml, reviewAuthorLabel, reviewDeliveryHtml, snapshotPickerHtml } from "./taskReviewRender.js";

const tab = (view, icon, name) => `<button type="button" data-review-view="${view}">${icon}${name}<span data-tab-count hidden></span></button>`;

export const REVIEW_TASK_FRAME = `
  <header class="task-review-header">
    <div data-review-head></div>
    <details class="task-review-more" data-review-more hidden>
      <summary class="btn"><span data-review-menu-label>Review actions</span> ${ICON_CHEVRON_DOWN}</summary>
      <div class="task-review-more-body"><div data-review-fold></div><div data-review-controls></div></div>
    </details>
    <div data-review-legacy-notice></div><div data-review-delivery-host></div>
  </header>
  <nav class="task-review-views" aria-label="Review">
    ${tab("comments", ICON_COMMENT, "Conversation")}
    ${tab("commits", ICON_GIT_COMMIT, "Commits")}
    ${tab("changes", ICON_FILE_CODE, "Files changed")}
  </nav>
  <aside data-review-sidebar aria-label="Review details"></aside>
  <div class="review-notices">
    <p data-review-newer-snapshot class="warn" role="status" hidden></p>
    <p data-review-notice class="sub" role="status" hidden></p>
    <p data-review-error class="warn" role="status" hidden></p>
    <p data-review-comment-unavailable class="sub" hidden></p>
  </div>
  <div class="review-tools">
    <div data-review-directories></div>
    <div data-review-picker></div>
    <div data-review-comparison></div>
    <div data-review-stat></div>
    <button type="button" class="btn primary" data-review-open-feedback hidden>Review changes <span data-review-pending-badge hidden></span>${ICON_CHEVRON_DOWN}</button>
  </div>
  <nav class="task-review-navigation" aria-label="Review commits" data-review-rail></nav>
  <section class="task-review-centre"><div data-review-content></div></section>
  <div data-review-feedback-host hidden></div>`;

const branch = (label, ref) => ref ? `<span class="review-branch"><code title="${esc(ref)}">${esc(ref)}</code>${branchCopyButtonHtml(label, ref)}</span>` : "";
const short = (ref) => ref?.replace(/^refs\/heads\//, "");
const countOf = (items, more) => items ? items.length + (more ? "+" : "") : "";
const numberLabel = (count, noun) => `${count} ${noun}${String(count) === "1" ? "" : "s"}`;

function branchPair(review, dir) {
  if (!dir) return "";
  const binding = review.bindings?.find(row => row.directory_id === dir.id);
  const base = dir.base?.name || short(binding?.base_branch_ref);
  const head = dir.branch || short(binding?.dedicated_branch_ref);
  return base && head ? `<span class="review-refs">into ${branch("base", base)} from ${branch("head", head)}</span>` : "";
}

const actionLabel = status => status === "merged" ? "merged" : ["closed", "rejected"].includes(status) ? "proposed merging" : "wants to merge";

function legacyHeader(review, support) {
  const refresh = support.get ? '<button class="btn" type="button" data-review-refresh>Refresh</button>' : "";
  return refresh + completionHtml(review);
}

function byline(review, task, support, dir, count) {
  if (!review) return `${taskReviewSummaryHtml(task.review_summary, support)}<span role="status">Loading review…</span>`;
  if (review.mode !== "pull_request") return legacyHeader(review, support);
  const status = review.pull_request?.status;
  const state = taskReviewSummaryHtml({ status }, support);
  const names = branchPair(review, dir);
  if (!names && !dir?.is_git) return state;
  const who = reviewAuthorLabel(review, task, support);
  const what = count ? numberLabel(count, "commit") : "changes";
  return `${state}<span data-review-people><b>${esc(who)}</b> ${actionLabel(status)} <b>${what}</b></span>${names}`;
}

function reviewerHtml(task, status) {
  const reviewer = task.assignee;
  const name = reviewer?.agent_id ? task.identities?.[reviewer.agent_id]?.name || reviewer.agent_id : reviewer ? "You" : "Choose reviewer";
  return `<section><button type="button" class="review-assign" data-review-reviewer aria-label="Choose reviewer">
    <strong>Reviewer ${ICON_CHEVRON_DOWN}</strong><span>${ICON_USER} ${esc(name)}</span></button>
    <div class="review-outcome">${status === "open" ? "Pending" : esc(taskReviewStatusLabel(status))}</div></section>`;
}

function parentHtml(task, scope) {
  const parent = task.parent;
  const taskId = task.links?.parent_task_id || parent?.id;
  if (!taskId) return "";
  const link = hashFromRoute({ name: "trackerTask", ...scope, taskId });
  return `<section><strong>Work task</strong><a href="${esc(link)}">${ICON_SQUARE_CHECK}${esc(parent?.title || "Open task")}${parent?.number ? " #" + Number(parent.number) : ""}</a></section>`;
}

function workspaceHtml({review, saved, task, scope, workspaces}) {
  const workspaceId = review.workspace_id || saved.workspace_id || task.links?.workspace_ids?.[0];
  if (!workspaceId) return "";
  const workspace = workspaces.find(row => (row.workspace_id || row.id) === workspaceId);
  const link = hashFromRoute({ name: "workspace", deviceId: scope.deviceId, projectId: scope.projectId, workspaceId, tab: "changes" });
  return `<section><strong>Workspace</strong><a href="${esc(link)}">${ICON_WORKSPACE}${esc(workspace?.name || "Open workspace")}</a></section>`;
}

function sidebarHtml(model) {
  const { review, task, saved, scope } = model;
  if (!saved) return "";
  const person = review.mode === "pull_request" ? reviewerHtml(task, review.pull_request?.status) : "";
  return `${person}${parentHtml(task, scope)}<section><strong>Revision</strong><div>${ICON_HISTORY} Revision ${saved.number} of ${review.snapshots.at(-1).number}</div></section>${workspaceHtml(model)}`;
}

function comparisonHtml({ selection, baseline, support }) {
  const commit = selection.mode === "commit" ? `<option value="commit" selected>Commit ${esc(selection.commit.slice(0, 7))}</option>` : "";
  const since = support.since && baseline ? `<option value="since"${selection.mode === "since" ? " selected" : ""}>Since my last review</option>` : "";
  const file = selection.view === "files";
  return `<select aria-label="Compare changes">
    <option value="all">All changes</option>${since}${commit}
    <option value="files"${file ? " selected" : ""}>Browse files</option>
  </select>`;
}

export function mountReviewLayout(host, { choose, setHtml }) {
  const page = host.closest(".review-task-template");
  const pane = page.parentElement;
  const get = attr => host.querySelector(`[data-review-${attr}]`);
  const tabs = host.querySelector(".task-review-views");
  const more = get("more");
  const sidebar = get("sidebar");
  const fold = get("fold");
  const count = (view, value) => {
    const badge = tabs.querySelector(`[data-review-view="${view}"] [data-tab-count]`);
    badge.hidden = value === "";
    badge.textContent = value;
  };
  const measure = () => {
    pane.style.setProperty("--task-page-head-height", `${tabs.offsetHeight}px`);
    const parent = page.clientWidth < 800 ? fold : host;
    if (sidebar.parentElement !== parent) {
      parent.append(sidebar);
      get("menu-label").textContent = parent === fold ? "Details" : "Review actions";
    }
  };
  const observer = window.ResizeObserver && new ResizeObserver(measure);
  observer?.observe(page);
  observer?.observe(tabs);
  measure();
  const close = event => {
    if (!more.open) return;
    if (event.key === "Escape") {
      more.open = false;
      more.querySelector("summary").focus();
    } else if (event.type === "pointerdown" && !more.contains(event.target)) more.open = false;
  };
  host.ownerDocument.addEventListener("pointerdown", close);
  more.addEventListener("keydown", close);
  function listing(value) {
    const stat = value?.stat;
    const files = stat?.files_changed ?? countOf(value?.files, value?.files_truncated);
    count("changes", files);
    setHtml(get("stat"), stat ? `<span>${numberLabel(Number(files), "file")} changed</span><b>+${Number(stat.insertions)}</b><strong>−${Number(stat.deletions)}</strong>` : "");
  }
  function updateChoices(model) {
    const { saved, dir, support } = model;
    setHtml(get("picker"), saved ? snapshotPickerHtml(model.review, saved, true) : "");
    setHtml(get("comparison"), saved && dir?.is_git ? comparisonHtml(model) : "");
    const select = get("comparison").querySelector("select");
    if (select) select.onchange = () => choose(select.value === "files"
      ? { view: "files" } : { mode: select.value, view: "changes" });
    tabs.querySelector('[data-review-view="commits"]').disabled = !support.commits || !dir?.is_git;
    tabs.querySelector('[data-review-view="changes"]').disabled = !saved || !support.diff;
  }
  function update(model) {
    const { review, task, support, dir, commits, rows } = model;
    const total = countOf(commits?.commits, commits?.next_cursor || commits?.commits_truncated);
    count("comments", rows.filter(row => row.type === "comment").length);
    count("commits", total);
    setHtml(get("head"), byline(review, task, support, dir, total));
    setHtml(get("delivery-host"), reviewDeliveryHtml(review, support));
    setHtml(sidebar, sidebarHtml(model));
    updateChoices(model);
  }
  // Tab switches keep each reader’s own position.
  const places = new Map();
  const rememberScroll = () => places.set(page.dataset.reviewView, pane.scrollTop);
  function restoreScroll() {
    pane.scrollTop = places.get(page.dataset.reviewView) || 0;
  }
  return { update, listing, rememberScroll, restoreScroll, dispose() {
    observer?.disconnect();
    pane.style.removeProperty("--task-page-head-height");
    host.ownerDocument.removeEventListener("pointerdown", close);
    more.removeEventListener("keydown", close);
  } };
}
