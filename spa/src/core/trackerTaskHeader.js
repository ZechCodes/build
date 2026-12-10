import { patchInnerHtml } from "./domPatch.js";
import { patchParts } from "./partPatch.js";
import { patchList } from "./patchList.js";
import { menuButtonMarkup, mountSplitMenu } from "./splitButton.js";
import { patchSplitMenu } from "./splitMenuPatch.js";
import { columnsOf, columnName, priorityLabel } from "./trackerModel.js";
import { assigneeHtml } from "./trackerChips.js";
import { openTaskInfo, taskAssigneeName, taskStateActionLabel } from "./trackerTaskInfo.js";
import { openAssigneePicker } from "./trackerAssigneePicker.js";
import { assigneeOptions, selectedOptionId } from "./trackerAssignee.js";
import { hashFromRoute } from "./router.js";
import { copyText } from "./clipboard.js";
import { notifyError, notifySuccess } from "./notify.js";
import { taskHeaderLinksHtml } from "./trackerTaskLinks.js";
import { taskReviewSummaryFor } from "./taskReviewSummaryRender.js";
import { ICON_ELLIPSIS, ICON_USER } from "./icons.js";
import { esc } from "./text.js";
import { watchButtonHtml } from "./watchToggle.js";

function assigneeChipContents(task, context) {
  const html = assigneeHtml(task.assignee, context);
  if (task.assignee?.kind !== "user") return html;
  return `<span class="task-meta-user" aria-hidden="true">${ICON_USER}</span>${html}`;
}

const labelChip = (label) =>
  `<button type="button" class="task-meta-chip task-meta-label" aria-label="Label: ${esc(label)}" aria-haspopup="dialog">${esc(label)}</button>`;

function statusMenu(task, context) {
  const columns = columnsOf(context.columns).map(({ id, name }) => ({ id, label: name, selected: id === task.status }));
  const label = columnName(context.columns, task.status);
  return menuButtonMarkup(label, columns, { title: `Status: ${label}`, arrow: false });
}

function moreMenu(task, { canEditBody, readOnly, review, subtaskSupport }) {
  const canOpenSubtasks = subtaskSupport?.subtasks === true && !taskReviewSummaryFor(task, review);
  const options = [
    canEditBody && { id: "edit-body", label: "Edit body" },
    { id: "info", label: "Task info" },
    canOpenSubtasks && { id: "subtasks", label: "Sub-tasks" },
    { id: "copy-link", label: "Copy link" },
    !readOnly && { id: "state", label: taskStateActionLabel(task) },
  ].filter(Boolean);
  return menuButtonMarkup("⋯", options, { title: "More task actions", iconHtml: ICON_ELLIPSIS });
}

const hasPriority = (task) => Boolean(task.priority && task.priority !== "none");
const priorityChip = (task) =>
  `<button type="button" class="task-meta-chip task-meta-priority" data-task-priority-chip aria-label="Priority: ${esc(priorityLabel(task.priority))}" aria-haspopup="dialog">${esc(priorityLabel(task.priority))}</button>`;

export function taskMetaHtml(task, context, live) {
  const watch = context.watch ? watchButtonHtml(context.watch) : "";
  return `<div class="task-meta" role="group" aria-label="Task metadata">
    <div data-task-status-menu>${statusMenu(task, context)}</div>
    ${live || hasPriority(task) ? priorityChip(task) : ""}
    <div class="task-meta-labels" data-task-label-chips>${(task.labels || []).map(labelChip).join("")}</div>
    <button type="button" class="task-meta-chip task-assign-open" data-task-assign="${esc(task.id)}" aria-label="Assignee: ${esc(taskAssigneeName(task, context))}" aria-haspopup="dialog">${assigneeChipContents(task, context)}</button>
    <div class="task-meta-actions">${watch}<div data-task-more-menu>${moreMenu(task, context)}</div></div>
  </div>`;
}

function syncPriority(button, before, task) {
  if (!hasPriority(task)) { button.remove(); return; }
  if (!button.parentElement) before.before(button);
  const label = priorityLabel(task.priority);
  if (button.textContent !== label) button.textContent = label;
  button.setAttribute("aria-label", `Priority: ${label}`);
}

function keepTaskMenu(slot, buttonMarker, onChoose) {
  const button = slot.querySelector(".caret");
  button.setAttribute(buttonMarker, "");
  const menu = mountSplitMenu(slot, { followAnchor: true, onChoose: (action) => onChoose(action, button) });
  let markup = null;
  return {
    button,
    update(next) {
      if (next === markup) return;
      if (markup) patchSplitMenu(slot, markup, next);
      markup = next;
      menu.refreshMenu();
    },
    close: menu.closeMenu,
  };
}

export function mountTaskHeader(host, { openInfo, openPicker, changeStatus, chooseAction }) {
  const status = keepTaskMenu(host.querySelector("[data-task-status-menu]"), "data-task-status-chip", changeStatus);
  const more = keepTaskMenu(host.querySelector("[data-task-more-menu]"), "data-task-more", chooseAction);
  const priority = host.querySelector("[data-task-priority-chip]");
  const labels = host.querySelector("[data-task-label-chips]");
  const assignee = host.querySelector("[data-task-assign]");
  const linksHost = host.querySelector("[data-task-header-links]");
  const links = new Map();
  // The pure renderer also supplies the initial label chips for HTML consumers.
  labels.replaceChildren();

  priority.onclick = () => openInfo(priority, "#task-priority");
  assignee.onclick = () => openPicker(assignee);
  return {
    more: more.button,
    update(task, context) {
      status.update(statusMenu(task, context));
      status.button.disabled = Boolean(context.readOnly);
      more.update(moreMenu(task, context));
      syncPriority(priority, labels, task);
      patchList(labels, task.labels || [], {
        keyOf: (label) => label,
        render: labelChip,
        wire: (button) => { button.onclick = () => openInfo(button, "#task-labels"); },
      });
      assignee.setAttribute("aria-label", `Assignee: ${taskAssigneeName(task, context)}`);
      assignee.disabled = Boolean(context.readOnly);
      patchInnerHtml(assignee, assigneeChipContents(task, context));
      patchParts(linksHost, links, [{ name: "links", html: taskHeaderLinksHtml(task, context) }]);
    },
    dispose() { void status.close(); void more.close(); },
  };
}

async function copyTaskLink({ deviceId, projectId, taskId }) {
  const hash = hashFromRoute({ name: "trackerTask", deviceId, projectId, taskId });
  const url = new URL(hash, window.location.href);
  if (await copyText(url.href, { clipboard: navigator.clipboard })) notifySuccess("Task link copied");
  else notifyError("Could not copy this task link");
}

export function createTaskHeader({ scope, actions, catalog, refreshCatalog }) {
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
    const origin = () => opener.isConnected && !opener.hidden ? opener : mount?.more;
    info = openTaskInfo({ origin, initialFocus, read, onClose: () => { info = null; }, actions: { ...actions, assign: openPicker }, scope });
    info.sync(current.task, current.context);
  }

  const chooseAction = (id, opener) => {
    const handlers = {
      "edit-body": () => actions.editBody(opener),
      info: () => openInfo(opener),
      subtasks: () => actions.subtasks?.(opener),
      "copy-link": () => void copyTaskLink(scope),
      state: actions.toggleState,
    };
    handlers[id]();
  };

  return {
    mount(head) {
      mount = mountTaskHeader(head, { openInfo, openPicker, chooseAction, changeStatus: actions.status });
    },
    sync(task, context) {
      current = { task, context };
      mount.update(task, context);
      info?.sync(task, context);
      picker?.setTask?.(task);
      picker?.setOptions?.(assigneeOptions(context.agentGroups));
    },
    dispose() {
      mount?.dispose();
      void picker?.close();
      void info?.close();
      mount = null;
    },
  };
}
