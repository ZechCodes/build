import { patchInnerHtml } from "./domPatch.js";
import { patchParts } from "./partPatch.js";
import { patchList } from "./patchList.js";
import { menuButtonMarkup, mountSplitMenu } from "./splitButton.js";
import { patchSplitMenu } from "./splitMenuPatch.js";
import { columnName, isFinished, priorityLabel, taskStatus, taskStatusChoices } from "./trackerModel.js";
import { assigneeHtml } from "./trackerChips.js";
import { openTaskInfo, taskAssigneeName } from "./trackerTaskInfo.js";
import { openAssigneePicker } from "./trackerAssigneePicker.js";
import { assigneeOptions, selectedOptionId } from "./trackerAssignee.js";
import { hashFromRoute } from "./router.js";
import { copyText } from "./clipboard.js";
import { notifyError, notifySuccess } from "./notify.js";
import { taskHeaderLinksHtml } from "./trackerTaskLinks.js";
import { taskReviewSummaryFor } from "./taskReviewSummaryRender.js";
import { taskReviewRequest } from "./taskWorkReview.js";
import { LEVEL_COPY, LEVEL_ICONS, levelMenuGroup } from "./attentionLevel.js";
import { ICON_ELLIPSIS, ICON_USER } from "./icons.js";
import { esc } from "./text.js";
import { WATCH_BUTTON_SELECTOR, watchButtonHtml } from "./watchToggle.js";

function assigneeChipContents(task, context) {
  const html = assigneeHtml(task.assignee, context);
  if (task.assignee?.kind !== "user") return html;
  return `<span class="task-meta-user" aria-hidden="true">${ICON_USER}</span>${html}`;
}

const labelChip = (label) =>
  `<button type="button" class="task-meta-chip task-meta-label" aria-label="Label: ${esc(label)}" aria-haspopup="dialog">${esc(label)}</button>`;

function statusMenu(task, context) {
  const status = taskStatus(task);
  const columns = taskStatusChoices(task, context.columns, Boolean(context.review?.pull_request) || undefined)
    .map(({ id, name }) => ({ id, label: name, selected: id === status }));
  const label = columnName(context.columns, status);
  return menuButtonMarkup(label, columns, { title: `Status: ${label}`, arrow: false });
}

function moreMenu(task, { canEditBody, review, subtaskSupport }, request) {
  const canOpenSubtasks = subtaskSupport?.subtasks === true && !taskReviewSummaryFor(task, review);
  const options = [
    request && { id: "request-review", label: "Request review", description: `From @${request.label}` },
    canEditBody && { id: "edit-body", label: "Edit body" },
    { id: "info", label: "Task info" },
    canOpenSubtasks && { id: "subtasks", label: "Sub-tasks" },
    { id: "copy-link", label: "Copy link" },
  ].filter(Boolean);
  return menuButtonMarkup("⋯", options, { title: "More task actions", iconHtml: ICON_ELLIPSIS });
}

/** What the task brings to the reader. `level` is null on a device that keeps
 *  no levels, which shows the Watch button instead, and undefined until the
 *  cache has said which kind the device is, when neither shows. */
function levelMenu(level) {
  if (!level) return "";
  const label = `Notify me about: ${LEVEL_COPY[level].label}`;
  return menuButtonMarkup(label, [levelMenuGroup(level)], { title: label, iconHtml: LEVEL_ICONS[level] });
}

const hasPriority = (task) => Boolean(task.priority && task.priority !== "none");
const priorityWords = (task) => (hasPriority(task) ? priorityLabel(task.priority) : "No priority");
const priorityChip = (task) =>
  `<button type="button" class="task-meta-chip task-meta-priority" data-task-priority-chip aria-label="Priority: ${esc(priorityWords(task))}" aria-haspopup="dialog">${esc(priorityWords(task))}</button>`;

export function taskMetaHtml(task, context, live) {
  return `<div class="task-meta" role="group" aria-label="Task metadata">
    <div data-task-status-menu>${statusMenu(task, context)}</div>
    ${live || hasPriority(task) ? priorityChip(task) : ""}
    <div class="task-meta-labels" data-task-label-chips>${(task.labels || []).map(labelChip).join("")}</div>
    <button type="button" class="task-meta-chip task-assign-open" data-task-assign="${esc(task.id)}" aria-label="Assignee: ${esc(taskAssigneeName(task, context))}" aria-haspopup="dialog">${assigneeChipContents(task, context)}</button>
  </div>`;
}

const requestLabel = (request) => `Request review from @${request.label}`;

export function taskReviewRequestHtml(task, context) {
  const request = isFinished(task) ? null : taskReviewRequest(task, context);
  const requestAttrs = request ? ` aria-label="${esc(requestLabel(request))}" title="${esc(requestLabel(request))}"` : " hidden";
  return `<button type="button" class="btn mini task-review-request" data-task-request-review${requestAttrs}>Request review</button>`;
}

const taskMenuButtonsHtml = (task, context) =>
  `${context.watch ? watchButtonHtml(context.watch) : ""}<div data-task-level-menu></div><div data-task-more-menu>${moreMenu(task, context)}</div>`;

/** The bell and the More menu alone, as the chat's bar holds them. */
export const taskMenusHtml = (task, context) =>
  `<div class="task-meta-actions">${taskMenuButtonsHtml(task, context)}</div>`;

/** The full page's controls, in one row. */
export const taskHeaderActionsHtml = (task, context) =>
  `<div class="task-meta-actions">${taskReviewRequestHtml(task, context)}${taskMenuButtonsHtml(task, context)}</div>`;

/** The page leaves out a priority nobody set; the chat keeps the chip as the
 *  way to set one. */
function syncPriority(button, before, task, { keepPriority }) {
  if (!keepPriority && !hasPriority(task)) { button.remove(); return; }
  if (!button.parentElement) before.before(button);
  const label = priorityWords(task);
  if (button.textContent !== label) button.textContent = label;
  button.setAttribute("aria-label", `Priority: ${label}`);
}

function keepTaskMenu(slot, buttonMarker, onChoose, { liftFromScroller = true } = {}) {
  let markup = slot.innerHTML;
  const button = slot.querySelector(".caret");
  button.setAttribute(buttonMarker, "");
  const menu = mountSplitMenu(slot, { followAnchor: true, liftFromScroller, onChoose: (action) => onChoose(action, button) });
  return {
    button,
    update(next) {
      if (next === markup) return;
      patchSplitMenu(slot, markup, next);
      markup = next;
      menu.refreshMenu();
    },
    close: menu.closeMenu,
    reposition() {
      if (menu.isOpen()) menu.refreshMenu();
    },
  };
}

/** The level menu, mounted the first time the task has a level to show. */
function keepLevelMenu(host, chooseLevel) {
  const slot = host.querySelector("[data-task-level-menu]");
  const watchButton = host.querySelector(WATCH_BUTTON_SELECTOR);
  let menu = null;
  return {
    update(level) {
      if (watchButton) watchButton.hidden = level !== null;
      slot.hidden = !level;
      // Until the cache answers, a bar can keep the bell's place (styles/chatHead.css).
      slot.toggleAttribute("data-level-unread", level === undefined);
      if (!level) return;
      if (menu) { menu.update(levelMenu(level)); return; }
      slot.innerHTML = levelMenu(level);
      menu = keepTaskMenu(slot, "data-task-level", chooseLevel, { liftFromScroller: false });
    },
    reposition: () => menu?.reposition(),
    close: () => menu?.close(),
  };
}

export function mountTaskHeader(host, { openInfo, openPicker, changeStatus, chooseAction, chooseLevel }) {
  const status = keepTaskMenu(host.querySelector("[data-task-status-menu]"), "data-task-status-chip", changeStatus);
  const more = keepTaskMenu(host.querySelector("[data-task-more-menu]"), "data-task-more", chooseAction, { liftFromScroller: false });
  const levels = keepLevelMenu(host, chooseLevel);
  const priority = host.querySelector("[data-task-priority-chip]");
  const labels = host.querySelector("[data-task-label-chips]");
  const assignee = host.querySelector("[data-task-assign]");
  const linksHost = host.querySelector("[data-task-header-links]");
  const requestButton = host.querySelector("[data-task-request-review]");
  const phone = host.ownerDocument.defaultView.matchMedia?.("(max-width: 640px)");
  let request;
  let menuTask, menuContext;
  const updateMore = () => more.update(moreMenu(menuTask, menuContext, phone?.matches && request));
  const links = new Map();
  // The pure renderer also supplies the initial label chips for HTML consumers.
  labels.replaceChildren();

  priority.onclick = () => openInfo(priority, "#task-priority");
  assignee.onclick = () => openPicker(assignee);
  requestButton.onclick = () => chooseAction("request-review", requestButton);
  phone?.addEventListener("change", updateMore);

  function syncActions(task, context) {
    menuTask = task;
    menuContext = context;
    request = isFinished(task) ? null : taskReviewRequest(task, context);
    requestButton.hidden = !request;
    if (request) {
      const label = requestLabel(request);
      requestButton.title = label;
      requestButton.setAttribute("aria-label", label);
    }
    updateMore();
    levels.update(context.level);
  }
  return {
    more: more.button,
    update(task, context) {
      status.update(statusMenu(task, context));
      status.button.disabled = Boolean(context.readOnly);
      syncActions(task, context);
      syncPriority(priority, labels, task, context);
      patchList(labels, task.labels || [], {
        keyOf: (label) => label,
        render: labelChip,
        wire: (button) => { button.onclick = () => openInfo(button, "#task-labels"); },
      });
      assignee.setAttribute("aria-label", `Assignee: ${taskAssigneeName(task, context)}`);
      assignee.disabled = Boolean(context.readOnly);
      patchInnerHtml(assignee, assigneeChipContents(task, context));
      if (linksHost) patchParts(linksHost, links, [{ name: "links", html: taskHeaderLinksHtml(task, context) }]);
    },
    prepareScrollLayout(collapsed) {
      const active = host.ownerDocument.activeElement;
      const hiding = collapsed ? "[data-task-head-detail]" : ".task-head-compact";
      if (host.contains(active) && active.closest(hiding)) more.button.focus({ preventScroll: true });
      if (collapsed) void status.close();
    },
    reposition() {
      more.reposition();
      levels.reposition();
    },
    dispose() {
      phone?.removeEventListener("change", updateMore);
      void status.close();
      void more.close();
      void levels.close();
    },
  };
}

async function copyTaskLink({ deviceId, projectId, taskId }) {
  const hash = hashFromRoute({ name: "trackerTask", deviceId, projectId, taskId });
  const url = new URL(hash, window.location.href);
  if (await copyText(url.href, { clipboard: navigator.clipboard })) notifySuccess("Task link copied");
  else notifyError("Could not copy this task link");
}

export function createTaskHeader({ scope, actions, catalog, refreshCatalog, navigate }) {
  let current, mount, info, picker;
  const read = () => current;

  function openPicker(opener) {
    if (picker || current.context.readOnly) return;
    const { task, context } = current;
    const opened = openAssigneePicker({
      task, opener, deviceId: scope.deviceId, projectId: scope.projectId,
      options: assigneeOptions(context.agentGroups), current: selectedOptionId(task.assignee),
      catalog: catalog(), callRpc: scope.call, onAssigned: scope.onEdgesChanged,
      onDismissed: () => { picker = null; },
    });
    picker = opened;
    void refreshCatalog?.().then((value) => { if (picker === opened) opened.setCatalog(value); });
  }

  function openInfo(opener, initialFocus = "[data-task-info-dismiss]") {
    if (info) return;
    const origin = () => opener.isConnected && !opener.hidden && !opener.closest("[inert]") ? opener : mount?.more;
    info = openTaskInfo({ origin, initialFocus, read, onClose: () => { info = null; }, actions: { ...actions, assign: openPicker }, scope });
    info.sync(current.task, current.context);
  }

  const chooseAction = (id, opener) => {
    const handlers = {
      "request-review": () => {
        const request = taskReviewRequest(current.task, current.context);
        if (request) navigate(request.route);
      },
      "edit-body": () => actions.editBody(opener),
      info: () => openInfo(opener),
      subtasks: () => actions.subtasks?.(opener),
      "copy-link": () => void copyTaskLink(scope),
    };
    handlers[id]();
  };

  return {
    mount(head) {
      mount = mountTaskHeader(head, { openInfo, openPicker, chooseAction, changeStatus: actions.status, chooseLevel: actions.level });
    },
    sync(task, context) {
      current = { task, context };
      mount.update(task, context);
      info?.sync(task, context);
      picker?.setTask?.(task);
      picker?.setOptions?.(assigneeOptions(context.agentGroups));
    },
    openStatus(opener) { openInfo(opener, "#task-status"); },
    prepareScrollLayout(collapsed) { mount?.prepareScrollLayout(collapsed); },
    reposition() { mount?.reposition(); },
    dispose() {
      mount?.dispose();
      void picker?.close();
      void info?.close();
      mount = null;
    },
  };
}
