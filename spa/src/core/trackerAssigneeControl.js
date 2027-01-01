// Shared by the task composer, assignment picker and reviewer field.
// The host owns the repaint when a selection changes the fields in view.

import { createPickerOptions, workspacePickerOptions } from "./createPicker.js";
import { esc } from "./text.js";
import { NO_AGENT_CHOICE, agentChoicePanelHtml, agentChoiceParams, readAgentChoice, reconcileAgentChoice } from "./agentChoice.js";
import { isolationOptionsHtml } from "./isolation.js";
import { WORKSPACE_FORM, assignParams, optionWaitsOnAWorkspace } from "./trackerAssignee.js";
import { agentNameRefusal } from "./agentName.js";
import { agentNameInputAttributes, agentNameNoteHtml, wireAgentNameField } from "./agentNameField.js";
import { fieldTraits } from "./fieldTraits.js";

/** Nothing chosen: the control opens on whatever the caller says is current. */
export const emptyAssigneeDraft = (optionId = "none") => ({
  optionId,
  name: "",
  isolation: "",
  choice: { ...NO_AGENT_CHOICE },
  choiceOpen: false,
});

const optionOf = (options, optionId) => options.find((option) => option.id === optionId) || null;

const pickerChoice = ({ id, label, group }) => ({ value: id, label, group });

/** Keep the same concrete option id in the draft and both selects. Before
 *  creation is selected, the action points to the first allowed placement. */
function assigneeSelect(options, current, chosen, prefix) {
  const creation = current?.form ? current : options.find(option => option.form);
  const choices = options.filter(option => !option.form).map(pickerChoice);
  if (!current) choices.unshift({ value: chosen, label: "Selected assignee is unavailable", disabled: true });
  const html = createPickerOptions({
    first: choices.shift(), choices, selected: chosen,
    create: creation && { value: creation.id, label: "New agent…" },
  });
  return `<select id="${esc(prefix)}-assignee" data-assignee-select${creation ? ' class="create-picker"' : ""}>${html}</select>`;
}

function workspaceSelect(options, selected, prefix) {
  const html = workspacePickerOptions({
    project: options.find(namesAWorker)?.id,
    choices: options.filter(option => option.kind === "new_agent").map(pickerChoice),
    newWorkspace: "new_workspace",
    selected,
  });
  return `<label class="create-label" for="${esc(prefix)}-placement">Workspace</label>
    <select id="${esc(prefix)}-placement" data-assignee-workspace class="create-picker">${html}</select>`;
}

/** The new-workspace form's own two fields. A blank name means the task's
 *  title and "Inherit project setting" means no isolation is sent at all, so
 *  neither is a required field and neither is prefilled with a guess. */
const workspaceFieldsHtml = (draft, prefix) => `<label class="create-label" for="${esc(prefix)}-workspace">Workspace label</label>
  <input id="${esc(prefix)}-workspace" type="text" ${fieldTraits("identifier")} placeholder="The task's title" value="${esc(draft.name)}" />
  <label class="create-label" for="${esc(prefix)}-isolation">Isolation</label>
  <select id="${esc(prefix)}-isolation">${isolationOptionsHtml(draft.isolation, null, { inheritLabel: "Inherit project setting" })}</select>`;

const namesAWorker = (option) => option?.kind === "new_project_agent";

const workerFieldsHtml = (draft, prefix) => `<label class="create-label" for="${esc(prefix)}-worker">Worker name</label>
  <input type="text" ${fieldTraits("identifier")} placeholder="Name this worker" ${agentNameInputAttributes(`${prefix}-worker`, draft.name)} />
  ${agentNameNoteHtml(`${prefix}-worker`, draft.name)}
  <p class="sub">Project workers share source files and checked-out branches.</p>`;

const assigneeHint = (hint, option) => hint ?? option?.hint ?? "";

/**
 * The control.
 *
 * `options` is what core/trackerAssignee.js offered; `draft` is what has been
 * chosen so far; `catalog` is the creation device's `models.list`. An option
 * that starts nothing shows no extra fields — there is no agent to configure.
 */
export function assigneeControlHtml(options, draft, { prefix, catalog, label = "Assignee", hint }) {
  const option = optionOf(options, draft.optionId);
  return `<div class="task-assignee-control" data-assignee-control="${esc(prefix)}">
    <label class="create-label" for="${esc(prefix)}-assignee">${esc(label)}</label>
    ${assigneeSelect(options, option, draft.optionId, prefix)}
    ${option?.form ? workspaceSelect(options, draft.optionId, prefix) : ""}
    <p class="sub task-assignee-hint">${esc(assigneeHint(hint, option))}</p>
    ${option?.form === WORKSPACE_FORM ? workspaceFieldsHtml(draft, prefix) : ""}
    ${namesAWorker(option) ? workerFieldsHtml(draft, prefix) : ""}
    ${option?.form ? agentChoicePanelHtml(catalog, draft.choice, { prefix: `${prefix}-choice`, open: draft.choiceOpen }) : ""}
  </div>`;
}

const valueOf = (root, id) => root.querySelector(`#${id}`)?.value || "";

/** What the control currently says, as the next draft. Read whole on every
 *  change, so a field that was hidden and shown again is read from the DOM that
 *  exists rather than from a memory of one that did. */
export function readAssigneeDraft(root, draft, prefix) {
  return {
    ...draft,
    optionId: valueOf(root, `${prefix}-assignee`) || draft.optionId,
    name: valueOf(root, `${prefix}-workspace`) || valueOf(root, `${prefix}-worker`),
    isolation: valueOf(root, `${prefix}-isolation`),
  };
}

/** Whether the next draft shows different fields, so the control has to be
 *  drawn again. Anything else is already on screen, and drawing over it would
 *  take the caret out of the name being typed. */
export const assigneeDraftReshapes = (previous, next) =>
  next.optionId !== previous.optionId || next.choiceOpen !== previous.choiceOpen
  || next.choice.provider !== previous.choice.provider || next.choice.model !== previous.choice.model;

/** Whether the draft's worker name cannot be sent. The field's own note says
 *  why, so a refused press only has to put the reader back in it. */
export function refusesWorkerName(root, options, draft, prefix) {
  if (!namesAWorker(optionOf(options, draft.optionId)) || !agentNameRefusal(draft.name)) return false;
  root.querySelector(`#${prefix}-worker`)?.focus();
  return true;
}

/**
 * Wire the control into a host that knows how to repaint itself.
 *
 * Every change hands the host a new draft. One that changes what the control IS
 * — a different option shows different fields, a different provider offers
 * different models — needs a repaint (`assigneeDraftReshapes`). Either way the
 * host calls this again, so the handlers read the new draft.
 */
export function wireAssigneeControl(root, draft, { prefix, onDraft }) {
  const control = root.querySelector(`[data-assignee-control="${prefix}"]`);
  if (!control) return;
  // A worker name must never become a workspace label (or vice versa).
  const choose = (event) => onDraft({ ...draft, optionId: event.target.value, name: "", isolation: "" });
  control.querySelector("[data-assignee-select]").onchange = choose;
  const placement = control.querySelector("[data-assignee-workspace]");
  if (placement) placement.onchange = choose;
  const worker = root.querySelector(`#${prefix}-worker`);
  if (worker) wireAgentNameField(worker);
  const name = root.querySelector(`#${prefix}-workspace`) || worker;
  if (name) name.oninput = () => onDraft(readAssigneeDraft(root, draft, prefix));
  const isolation = root.querySelector(`#${prefix}-isolation`);
  if (isolation) isolation.onchange = () => onDraft(readAssigneeDraft(root, draft, prefix));
  wireChoice(root, draft, { prefix, onDraft });
}

/** The three harness selects. A model belongs to its provider and an effort to
 *  its model, so changing one drops what hung off it — the same reconciliation
 *  the compose box makes, through the same pure function. */
function wireChoice(root, draft, { prefix, onDraft }) {
  const choicePrefix = `${prefix}-choice`;
  const holder = root.querySelector(`[data-assignee-control="${prefix}"] .agent-choice`);
  if (!holder) return;
  holder.querySelector("[data-agent-choice-toggle]").onclick = () =>
    onDraft({ ...draft, choiceOpen: !draft.choiceOpen });
  const onChange = (changed) => () =>
    onDraft({ ...draft, choice: reconcileAgentChoice(readAgentChoice(root, choicePrefix), changed) });
  const bind = (field, changed) => {
    const control = holder.querySelector(`#${choicePrefix}-${field}`);
    if (control) control.onchange = onChange(changed);
  };
  bind("provider", { providerChanged: true });
  bind("model", { modelChanged: true });
  bind("effort", {});
}

/**
 * What the draft is, as `tasks.assign` params.
 *
 * The harness/model/effort go through `agentChoiceParams`, which clamps a stale
 * provider to what the select actually painted and omits everything nobody
 * chose — absent is absent, and `agent.add` reads a key's presence to tell "run
 * it on this" from "run it on whatever the workspace runs on". An option that
 * starts nothing is asked for no choice at all.
 */
export function draftAssignParams(options, draft, catalog, { taskId, note = "", operationId = "" } = {}) {
  const option = optionOf(options, draft.optionId);
  return assignParams(taskId, option, {
    name: draft.name,
    isolation: draft.isolation,
    choice: option?.form ? agentChoiceParams(catalog, draft.choice) : null,
    note,
    operationId,
  });
}

/** The same choice, as the `assignee` alone — what `tasks.create` carries it
 *  as, since a create names its own task and has no id to assign to yet. */
export const draftAssignee = (options, draft, catalog) =>
  draftAssignParams(options, draft, catalog, { taskId: "" }).assignee;

/** Whether the chosen option starts an agent, which is what a confirm button
 *  says out loud: "Assign" for the three that start nothing, and the option's
 *  own consequence for the two that do. */
export const draftStartsWork = (options, draft) => {
  const option = optionOf(options, draft.optionId);
  return Boolean(option) && option.kind !== "unassign" && option.kind !== "user";
};

/** Whether this draft is the one that makes the caller wait on a checkout
 *  being cut. What tells a dialog doing minutes of real work from a hung one. */
export const draftWaitsOnAWorkspace = (options, draft) =>
  optionWaitsOnAWorkspace(optionOf(options, draft.optionId));
