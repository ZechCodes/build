import { folderDraftsHtml } from "./createWorkspaceFolders.js";
import { fieldTraits } from "./fieldTraits.js";
import { createPickerOptions } from "./inboxCreatePicker.js";
import { isolationOptionsHtml } from "./isolation.js";
import { projectNameText } from "./projectDevice.js";
import { esc } from "./text.js";
import "../styles/createProjectForm.css";

function environmentOption(target, devices) {
  const device = devices.find(row => row.id === target.deviceId);
  const label = projectNameText(target.label || target.name, device?.name || target.deviceLabel);
  return { value: target.key, label };
}

function environmentField(state, targets) {
  const [first, ...choices] = targets.map(target => environmentOption(target, state.folderReferences.devices));
  const canCreate = state.newEnvironmentDevices.length > 0;
  const create = { value: "new", label: "New environment…" };
  const entries = canCreate
    ? createPickerOptions({ first: first || { value: "", label: "Choose an environment", disabled: true }, choices, create })
    : targets.map(target => {
        const { value, label } = environmentOption(target, state.folderReferences.devices);
        return `<option value="${esc(value)}">${esc(label)}</option>`;
      }).join("");
  const edit = state.target?.kind === "new-environment"
    ? '<button class="btn" type="button" data-create-edit aria-label="Edit new environment">Edit</button>' : "";
  return `<div class="project-field">
    <label for="create-project-environment">Environment</label>
    <div class="project-environment-menu">
      <select id="create-project-environment"${canCreate ? ' class="inbox-create-picker"' : ""}>${entries}</select>${edit}
    </div>
  </div>`;
}

function projectAgentField(state) {
  if (!state.createProjectAgent) {
    return `<p class="sub">Update the bridge to choose a project agent and create a project without a workspace.</p>
      <label class="project-field">Isolation<select id="create-work-isolation">
        ${isolationOptionsHtml(state.isolation, null, { inheritLabel: "Inherit environment's setting" })}</select></label>`;
  }
  if (state.agentOffline) return '<div class="project-field">Project agent<span class="sub">This device is offline. Reconnect to choose a project agent.</span></div>';
  return `<div data-project-agent-picker></div>${state.agentIssue ? `<p class="warn" role="alert">${esc(state.agentIssue)}</p>` : ""}`;
}

export function createProjectFormHtml(state, targets) {
  const folders = state.showAdvanced ? folderDraftsHtml(state.addedSources, {
    deviceId: state.target.deviceId, snapshot: state.folderReferences, advanced: true, projectOnly: true,
  }) : "";
  return `<fieldset class="create-project-form"${state.busy || state.operationId ? " disabled" : ""}>
    ${environmentField(state, targets)}
    <label class="project-field" for="create-work-input"><span>Project name <span class="sub">(optional)</span></span>
      <input id="create-work-input" type="text" ${fieldTraits("identifier", "go")} value="${esc(state.name || "")}">
    </label>
    ${state.target ? projectAgentField(state) : ""}
    ${folders}
  </fieldset>`;
}
