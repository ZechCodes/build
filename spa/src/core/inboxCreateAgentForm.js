// The agent half of the inbox's create modal: where the agent stands, what it
// is called, and the press that makes it.
//
// The draft lives in the parent's record, so the parent owns persistence.
// This form only reads the draft, edits it and reports each change through
// `onChange`.

import { notifyError } from "./notify.js";
import { esc, messageOf } from "./text.js";
import { fieldTraits } from "./fieldTraits.js";
import { AGENT_PLACEMENTS, agentDraftRefusal, workspaceChoices } from "./inboxCreateModel.js";
import { createPickerOptions } from "./inboxCreatePicker.js";
import { agentNameRefusal } from "./agentName.js";
import { agentNameInputAttributes, agentNameNoteHtml, wireAgentNameField } from "./agentNameField.js";
import { chosenLevel, levelFieldHtml } from "./levelField.js";
import { createInboxAgent } from "./inboxCreateAgent.js";
import { agentChoicePanelHtml, agentChoiceParams, NO_AGENT_CHOICE, readAgentChoice, reconcileAgentChoice } from "./agentChoice.js";
import { deviceCatalog, followDeviceCatalog } from "./inboxDevices.js";
import { replaceModelPickerContents } from "./dynamicModelPicker.js";

const NAME_ID = "inbox-create-agent-name";
const CHOICE_PREFIX = "inbox-agent-choice";

// Only the menu uses a prefix. Drafts and requests retain the original id.
const WORKSPACE_PREFIX = "workspace:";
const workspaceValue = (id) => WORKSPACE_PREFIX + id;
const workspaceOptionsHtml = (choices) => createPickerOptions({
  first: { value: AGENT_PLACEMENTS.project, label: "Project (no workspace)" },
  separateFirst: true,
  choices: choices.map(({ id, label }) => ({ value: workspaceValue(id), label })),
  create: { value: AGENT_PLACEMENTS.newWorkspace, label: "New workspace…" },
});

export const workspaceFieldHtml = (choices) => `<label class="inbox-create-field">
      <span>Workspace</span>
      <select class="inbox-create-picker" name="workspace"${choices ? "" : " disabled"}>${workspaceOptionsHtml(choices || [])}</select>
    </label>`;

const formHtml = (draft, choices, deviceId) => `<form class="inbox-create-agent" novalidate>
    ${workspaceFieldHtml(choices)}
    <label class="inbox-create-field" data-workspace-name>
      <span>Workspace name</span>
      <input name="workspace-label" type="text" required ${fieldTraits("line")} placeholder="What the workspace is for" value="${esc(draft.workspaceName)}">
    </label>
    <div class="inbox-create-field">
      <label for="${NAME_ID}">Agent name <span class="sub">(optional)</span></label>
      <input name="agent-label" type="text" ${fieldTraits("line")} placeholder="Named on its first message if left blank" ${agentNameInputAttributes(NAME_ID, draft.name)}>
      ${agentNameNoteHtml(NAME_ID, draft.name)}
    </div>
    ${levelFieldHtml(deviceId, draft.level)}
    <div data-create-agent-choice hidden></div>
    <div class="inbox-create-recovery" data-create-recovery hidden>
      <p class="sub" role="status"></p>
      <button class="btn" type="button" data-create-start-over>Start over</button>
    </div>
    <p class="warn inbox-create-error" role="alert" hidden></p>
    <div class="inbox-create-row">
      <button class="btn" type="button" data-create-cancel>Cancel</button>
      <button class="btn primary" type="submit" data-create-agent>Create agent</button>
    </div>
  </form>`;

function placementFields(value) {
  if (value.startsWith(WORKSPACE_PREFIX)) {
    return { placement: AGENT_PLACEMENTS.workspace, workspaceId: value.slice(WORKSPACE_PREFIX.length) };
  }
  return { placement: value, workspaceId: "" };
}

const fieldValues = (form) => ({
  ...placementFields(form.querySelector("[name=workspace]").value),
  workspaceName: form.querySelector("[name=workspace-label]").value,
  name: form.querySelector("[name=agent-label]").value,
  level: chosenLevel(form),
});

/**
 * Mount the agent form into `host` for `project`.
 *
 * `onCreated({agent, route, page})` runs once the agent exists, with the page
 * the reader pressed Create on. `onSubmit` saves the create before anything is
 * sent and answers the workspace request to send, if any. `onRefused` hears it
 * fail. A workspace cut on the way becomes the draft's and is handed to
 * `onWorkspaceCreated`, so a retry after a refused agent does not cut a second
 * one. A refusal that comes back after the form `isDismissed` is a notice.
 *
 * `recovery()` answers what to say about an earlier create this draft belongs
 * to, or "". `onStartOver` drops that create and mounts a new form, or throws
 * with this one still in use. `workspaceRequested()` says a
 * new workspace has been asked for, so its name is settled.
 */
export function mountAgentForm(host, {
  project, workspaces, draft, call, capabilities, creationId, onChange, onCreated, onCancel, onSubmit, onRefused, isDismissed,
  onWorkspaceCreated, recovery, onStartOver, workspaceRequested,
}) {
  const choices = workspaceChoices(workspaces, project?.key || "");
  if (draft.placement === AGENT_PLACEMENTS.workspace && !choices.some(option => option.id === draft.workspaceId)) {
    Object.assign(draft, { placement: AGENT_PLACEMENTS.project, workspaceId: "" });
  }
  host.innerHTML = formHtml(draft, choices, project?.deviceId);
  const form = host.querySelector("form");
  const picker = form.querySelector("[name=workspace]");
  picker.value = draft.placement === AGENT_PLACEMENTS.workspace ? workspaceValue(draft.workspaceId) : draft.placement;
  const workspaceName = form.querySelector("[name=workspace-label]");
  const errorLine = form.querySelector(".inbox-create-error");
  const press = form.querySelector("[data-create-agent]");
  const nameInput = form.querySelector("[name=agent-label]");
  const recoveryNote = form.querySelector("[data-create-recovery]");
  const startOverButton = form.querySelector("[data-create-start-over]");
  const models = mountAgentModelChoice(form, project?.deviceId, draft, onChange);
  let busy = false;

  const say = (text) => {
    errorLine.textContent = text;
    errorLine.hidden = !text;
  };
  const report = (title, error) => {
    if (isDismissed()) notifyError(title, messageOf(error));
    else say(messageOf(error));
  };
  const paintRecovery = () => {
    const text = busy ? "" : recovery();
    recoveryNote.querySelector("p").textContent = text;
    recoveryNote.hidden = !text;
    workspaceName.readOnly = workspaceRequested();
  };
  const paint = () => {
    form.querySelector("[data-workspace-name]").hidden = draft.placement !== AGENT_PLACEMENTS.newWorkspace;
    press.disabled = busy;
    form.setAttribute("aria-busy", String(busy));
    paintRecovery();
  };
  const setBusy = (next) => {
    busy = next;
    paint();
  };
  const edit = () => {
    Object.assign(draft, fieldValues(form));
    say("");
    paint();
    onChange(draft);
  };

  /** Stand the form on a workspace this form just cut, as if it had been
   *  chosen: the feed lists it only later. */
  const adoptWorkspace = (workspace) => {
    if (!choices.some(choice => choice.id === workspace.id)) {
      choices.push({ id: workspace.id, label: workspace.name || draft.workspaceName.trim() || workspace.id });
      picker.innerHTML = workspaceOptionsHtml(choices);
    }
    picker.value = workspaceValue(workspace.id);
    workspaceName.value = "";
    edit();
  };

  async function create() {
    if (busy) return;
    const refusal = agentDraftRefusal(draft, project?.key || "");
    if (refusal) {
      say(refusal);
      return;
    }
    // The note under the field already says why.
    if (agentNameRefusal(draft.name)) {
      nameInput.focus();
      return;
    }
    const page = location.hash;
    say("");
    setBusy(true);
    const submitted = { ...draft, agentParams: models.params() };
    try {
      const workspaceRequest = await onSubmit();
      const made = await createInboxAgent({
        call, project, draft: submitted, capabilities: capabilities(), creationId: creationId(), workspaceRequest,
        onWorkspaceCreated: (workspace) => {
          adoptWorkspace(workspace);
          return onWorkspaceCreated(workspace);
        },
      });
      onCreated({ ...made, page });
    } catch (error) {
      onRefused(error);
      setBusy(false);
      report("Could not create the agent", error);
    }
  }

  async function startOver() {
    if (busy) return;
    say("");
    setBusy(true);
    try {
      await onStartOver();
    } catch (error) {
      setBusy(false);
      startOverButton.focus({ preventScroll: true });
      report("Could not start over", error);
    }
  }

  wireAgentNameField(nameInput);
  form.addEventListener("input", edit);
  form.addEventListener("change", ({ target }) => {
    edit();
    if (target !== picker || draft.placement !== AGENT_PLACEMENTS.newWorkspace) return;
    // Chromium restores focus to the select after dispatching change.
    requestAnimationFrame(() => {
      if (document.activeElement === picker) workspaceName.focus();
    });
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void create();
  });
  startOverButton.onclick = () => { void startOver(); };
  form.querySelector("[data-create-cancel]").onclick = () => onCancel();
  paint();

  return {
    say,
    focus: () => picker.focus({ preventScroll: true }),
    dispose: () => { models.dispose(); host.innerHTML = ""; },
  };
}

function mountAgentModelChoice(form, deviceId, draft, onChange) {
  const slot = form.querySelector("[data-create-agent-choice]");
  let catalog;
  let open = false;
  let disposed = false;
  const paint = () => {
    const visible = draft.agentChoice || catalog?.providers.some(({ dynamic }) => dynamic);
    slot.hidden = !visible;
    if (visible) replaceModelPickerContents(slot, agentChoicePanelHtml(catalog, draft.agentChoice || NO_AGENT_CHOICE, { prefix: CHOICE_PREFIX, open }));
  };
  const follow = (offered) => {
    if (disposed) return;
    catalog = offered;
    paint();
  };
  const stop = followDeviceCatalog(deviceId, follow);
  void deviceCatalog(deviceId).then(follow).catch(() => {});
  paint();
  slot.onclick = (event) => {
    if (!event.target.closest("[data-agent-choice-toggle]")) return;
    open = !open;
    paint();
  };
  slot.onchange = ({ target }) => {
    if (!target.matches("select")) return;
    const choice = readAgentChoice(slot, CHOICE_PREFIX);
    draft.agentChoice = reconcileAgentChoice(choice, {
      providerChanged: target.id === `${CHOICE_PREFIX}-provider`,
      modelChanged: target.id === `${CHOICE_PREFIX}-model`,
    });
    onChange(draft);
    paint();
  };
  return {
    params: () => draft.agentChoice ? agentChoiceParams(catalog, draft.agentChoice) : {},
    dispose() { disposed = true; stop(); },
  };
}
