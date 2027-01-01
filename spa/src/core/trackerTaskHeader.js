import { patchInnerHtml } from "./domPatch.js";
import { patchParts } from "./partPatch.js";
import { patchList } from "./patchList.js";
import { menuButtonMarkup } from "./splitButton.js";
import { keepSplitMenu } from "./keptSplitMenu.js";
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
import { createTaskInboxPin } from "./inboxPinControl.js";
import { levelBellHtml, mountLevelBell } from "./levelBell.js";
import { ICON_ELLIPSIS, ICON_USER } from "./icons.js";
import { esc } from "./text.js";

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

function moreMenu(task, { canEditBody, review, subtaskSupport }, request, pin) {
  const canOpenSubtasks = subtaskSupport?.subtasks === true && !taskReviewSummaryFor(task, review);
  const options = [
    request && { id: "request-review", label: "Request review", description: `From @${request.label}` },
    pin,
    canEditBody && { id: "edit-body", label: "Edit body" },
    { id: "info", label: "Task info" },
    canOpenSubtasks && { id: "subtasks", label: "Sub-tasks" },
    { id: "copy-link", label: "Copy link" },
  ].filter(Boolean);
  return menuButtonMarkup("⋯", options, { title: "More task actions", iconHtml: ICON_ELLIPSIS });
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
  `${levelBellHtml(context.watch)}<div data-task-more-menu>${moreMenu(task, context)}</div>`;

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

export function mountTaskHeader(host, { deviceId, openInfo, openPicker, changeStatus, chooseAction, chooseLevel }) {
  const status = keepSplitMenu(host.querySelector("[data-task-status-menu]"), "data-task-status-chip", changeStatus);
  const pickMore = (id, button) => id === "inbox-pin" ? pin.toggle(menuTask) : chooseAction(id, button);
  const more = keepSplitMenu(host.querySelector("[data-task-more-menu]"), "data-task-more", pickMore, { liftFromScroller: false });
  const levels = mountLevelBell(host, { onPick: chooseLevel, placement: { liftFromScroller: false } });
  const priority = host.querySelector("[data-task-priority-chip]");
  const labels = host.querySelector("[data-task-label-chips]");
  const assignee = host.querySelector("[data-task-assign]");
  const linksHost = host.querySelector("[data-task-header-links]");
  const requestButton = host.querySelector("[data-task-request-review]");
  const phone = host.ownerDocument.defaultView.matchMedia?.("(max-width: 640px)");
  let request;
  let menuTask, menuContext;
  const pin = createTaskInboxPin(host, deviceId, () => updateMore());
  const updateMore = () => {
    if (menuTask) more.update(moreMenu(menuTask, menuContext, phone?.matches && request, pin.update(menuTask)));
  };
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
      pin.dispose();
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
      mount = mountTaskHeader(head, { deviceId: scope.deviceId, openInfo, openPicker, chooseAction, changeStatus: actions.status, chooseLevel: actions.level });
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
