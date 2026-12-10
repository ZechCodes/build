import { patchInnerHtml } from "./domPatch.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { mountTaskWaitingOn } from "./taskWaitingOnPage.js";
import { taskInfoLinksHtml } from "./trackerTaskLinks.js";
import { actorName } from "./trackerLineWords.js";
import { actorHref, actorIdentityHtml } from "./trackerIdentity.js";
import { readTasksRecord, tasksAddress } from "./trackerCache.js";
import { subscribeCache } from "./localCache.js";
import { columnsOf, PRIORITIES } from "./trackerModel.js";
import { patchList } from "./patchList.js";
import { fieldTraits } from "./fieldTraits.js";
import { esc } from "./text.js";

export const taskStateActionLabel = (task) => task.state === "closed" ? "Reopen task" : "Close task";
export const taskAssigneeName = (task, context) => task.assignee ? actorName(task.assignee, context) : "Unassigned";

const optionsHtml = (options, selected) => options.map(({ id, name, label }) =>
  `<option value="${esc(id)}"${id === selected ? " selected" : ""}>${esc(name || label)}</option>`).join("");

const taskInfoSelect = (id, label, choices, value) => `<section class="task-info-section">
  <label for="${id}">${label}</label>
  <select id="${id}">${optionsHtml(choices, value)}</select>
</section>`;

export function taskInfoHtml(task = {}, context = {}) {
  const linked = Boolean(actorHref(task.assignee, context));
  return modalDialogHtml(`<header class="task-info-heading">
    <h2 id="task-info-title">Task info</h2>
    <button class="btn mini" type="button" data-task-info-dismiss aria-label="Close Task info">Close</button>
  </header>
  <div class="task-info-fields">
    ${taskInfoSelect("task-status", "Status", columnsOf(context.columns), task.status)}
    ${taskInfoSelect("task-priority", "Priority", PRIORITIES, task.priority || "none")}
    <section class="task-info-section">
      <h3>Assignee</h3>
      <div class="task-assignee-current"${linked ? "" : " hidden"}>${linked ? actorIdentityHtml(task.assignee, context, { icon: true }) : ""}</div>
      <button class="btn task-assign-open" type="button" data-task-info-assign>${linked ? "Change assignee" : esc(taskAssigneeName(task, context))}</button>
    </section>
    <section class="task-info-section">
      <h3>Labels</h3>
      <div class="task-info-labels" data-task-info-labels></div>
      <form class="task-info-label-form">
        <label class="sr-only" for="task-labels">Add label</label>
        <input id="task-labels" type="text" ${fieldTraits("identifier")} list="task-label-suggestions" placeholder="Add label">
        <datalist id="task-label-suggestions"></datalist>
        <button class="btn" type="submit">Add</button>
      </form>
    </section>
    <div class="task-waiting-on" data-task-waiting-on hidden></div>
    <section class="task-info-section">
      <h3>Links</h3>
      <div data-task-info-links>${taskInfoLinksHtml(context.links)}</div>
    </section>
    <button class="btn" type="button" data-task-state>${taskStateActionLabel(task)}</button>
  </div>`, { className: "task-info-modal", labelledBy: "task-info-title" });
}

const removableLabel = (label) => `<span class="task-meta-chip task-meta-label">
  <span>${esc(label)}</span>
  <button type="button" aria-label="Remove label: ${esc(label)}">×</button>
</span>`;

function wireLabels(dialog, { task, readOnly, write, scope }) {
  const input = dialog.querySelector("#task-labels");
  const suggestions = dialog.querySelector("datalist");
  const chips = dialog.querySelector("[data-task-info-labels]");
  const submit = input.form.querySelector("button");
  let available = [], active = true;

  const paintSuggestions = () => {
    const used = new Set((task().labels || []).map((label) => label.toLowerCase()));
    const options = available.filter((label) => !used.has(label.toLowerCase()));
    patchList(suggestions, options, { keyOf: (label) => label, render: (label) => `<option value="${esc(label)}"></option>` });
  };
  async function readSuggestions() {
    const record = await readTasksRecord(scope.deviceId, scope.projectId);
    if (!active) return;
    available = [...new Set((record?.tasks || []).flatMap((task) => task.labels || []))].sort((a, b) => a.localeCompare(b));
    paintSuggestions();
  }
  const stop = subscribeCache(tasksAddress(scope.deviceId, scope.projectId), readSuggestions);
  void readSuggestions();

  input.form.onsubmit = async (event) => {
    event.preventDefault();
    const value = input.value;
    const label = value.trim();
    const labels = task().labels || [];
    if (readOnly() || !label || labels.some((current) => current.toLowerCase() === label.toLowerCase())) return;
    if (await write([...labels, label]) && input.value === value) input.value = "";
  };

  return {
    paint(labels) {
      patchList(chips, labels, {
        keyOf: (label) => label,
        render: removableLabel,
        wire: (element, label) => {
          element.querySelector("button").onclick = () => {
            if (readOnly()) return;
            input.focus({ preventScroll: true });
            void write((task().labels || []).filter((current) => current !== label));
          };
        },
      });
      input.disabled = submit.disabled = readOnly();
      chips.querySelectorAll("button").forEach((button) => { button.disabled = input.disabled; });
      paintSuggestions();
    },
    dispose() { active = false; stop(); },
  };
}

function paintAssignee(dialog, task, context) {
  const assign = dialog.querySelector("[data-task-info-assign]");
  const identity = dialog.querySelector(".task-assignee-current");
  const link = actorHref(task.assignee, context);
  identity.hidden = !link;
  patchInnerHtml(identity, link ? actorIdentityHtml(task.assignee, context, { icon: true }) : "");
  assign.textContent = link ? "Change assignee" : taskAssigneeName(task, context);
}

export function openTaskInfo({ origin, initialFocus, onClose, read, actions, scope }) {
  const modal = openModal({
    dialogHtml: taskInfoHtml(read().task, read().context),
    scrimId: "task-info-scrim",
    initialFocus,
    trap: true,
    restoreFocus: origin,
    onClose: () => { waiting.dispose(); labels.dispose(); onClose(); },
  });
  const dialog = modal.body;
  const elements = Object.fromEntries(["#task-status", "#task-priority", "[data-task-info-dismiss]", "[data-task-info-assign]", "[data-task-info-links]", "[data-task-state]", "[data-task-waiting-on]"]
    .map((selector) => [selector, dialog.querySelector(selector)]));
  const status = elements["#task-status"];
  const priority = elements["#task-priority"];
  const assign = elements["[data-task-info-assign]"];
  const state = elements["[data-task-state]"];
  const waiting = mountTaskWaitingOn(elements["[data-task-waiting-on]"], scope);
  const labels = wireLabels(dialog, { task: () => read().task, readOnly: () => read().context.readOnly, write: actions.labels, scope });

  elements["[data-task-info-dismiss]"].onclick = () => void modal.close();
  status.onchange = () => actions.status(status.value);
  priority.onchange = () => actions.priority(priority.value);
  assign.onclick = () => actions.assign(assign);
  state.onclick = actions.toggleState;
  dialog.onclick = (event) => {
    if (event.target.closest("a[href]")) void modal.close();
  };

  return {
    sync(task, context) {
      patchInnerHtml(status, optionsHtml(columnsOf(context.columns), task.status));
      if (status.value !== task.status) status.value = task.status;
      const current = task.priority || "none";
      if (priority.value !== current) priority.value = current;
      status.disabled = priority.disabled = assign.disabled = state.disabled = Boolean(context.readOnly);
      labels.paint(task.labels || []);
      paintAssignee(dialog, task, context);
      waiting.update(task, context.readOnly);
      patchInnerHtml(elements["[data-task-info-links]"], taskInfoLinksHtml(context.links));
      state.textContent = taskStateActionLabel(task);
    },
    close: modal.close,
  };
}
