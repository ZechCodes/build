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
import { agentNameRefusal } from "./agentName.js";
import { agentNameInputAttributes, agentNameNoteHtml, wireAgentNameField } from "./agentNameField.js";
import { createInboxAgent } from "./inboxCreateAgent.js";

const NAME_ID = "inbox-create-agent-name";

const PLACEMENT_LABELS = [
  [AGENT_PLACEMENTS.project, "In the project", "Works beside the project's coordinator."],
  [AGENT_PLACEMENTS.workspace, "In a workspace", "Joins an existing workspace's checkout."],
  [AGENT_PLACEMENTS.newWorkspace, "In a new workspace", "Gets a checkout of its own."],
];

const placementHtml = (draft, hasWorkspaces) => PLACEMENT_LABELS.map(([value, label, hint]) => {
  const disabled = value === AGENT_PLACEMENTS.workspace && !hasWorkspaces;
  return `<label class="inbox-create-placement">
      <input type="radio" name="inbox-create-placement" value="${value}"${draft.placement === value ? " checked" : ""}${disabled ? " disabled" : ""}>
      <span><strong>${esc(label)}</strong><span class="sub">${esc(disabled ? "This project has no workspaces yet." : hint)}</span></span>
    </label>`;
}).join("");

const workspaceOptionsHtml = (choices, chosen) =>
  `<option value="">Choose a workspace</option>${choices.map((choice) =>
    `<option value="${esc(choice.id)}"${choice.id === chosen ? " selected" : ""}>${esc(choice.label)}</option>`).join("")}`;

const formHtml = (draft, choices) => `<form class="inbox-create-agent" novalidate>
    <fieldset class="inbox-create-placements"><legend>Where it works</legend>${placementHtml(draft, choices.length > 0)}</fieldset>
    <label class="inbox-create-field" data-for="${AGENT_PLACEMENTS.workspace}">
      <span>Workspace</span>
      <select name="workspace">${workspaceOptionsHtml(choices, draft.workspaceId)}</select>
    </label>
    <label class="inbox-create-field" data-for="${AGENT_PLACEMENTS.newWorkspace}">
      <span>Workspace name</span>
      <input name="workspace-label" type="text" required ${fieldTraits("line")} placeholder="What the workspace is for" value="${esc(draft.workspaceName)}">
    </label>
    <div class="inbox-create-field">
      <label for="${NAME_ID}">Agent name <span class="sub">(optional)</span></label>
      <input name="agent-label" type="text" ${fieldTraits("line")} placeholder="Named on its first message if left blank" ${agentNameInputAttributes(NAME_ID, draft.name)}>
      ${agentNameNoteHtml(NAME_ID, draft.name)}
    </div>
    <p class="warn inbox-create-error" role="alert" hidden></p>
    <div class="inbox-create-row">
      <button class="btn" type="button" data-create-cancel>Cancel</button>
      <button class="btn primary" type="submit" data-create-agent>Create agent</button>
    </div>
  </form>`;

const fieldValues = (form) => ({
  placement: form.querySelector("[name=inbox-create-placement]:checked")?.value || AGENT_PLACEMENTS.project,
  workspaceId: form.querySelector("[name=workspace]").value,
  workspaceName: form.querySelector("[name=workspace-label]").value,
  name: form.querySelector("[name=agent-label]").value,
});

/**
 * Mount the agent form into `host` for `project`.
 *
 * `onCreated({agent, route, page})` runs once the agent exists, with the page
 * the reader pressed Create on. `onSubmit` hears a create start and
 * `onRefused` hears it fail. A workspace cut on the way becomes the draft's,
 * so a retry after a refused agent does not cut a second one. A refusal that
 * comes back after the form `isDismissed` is a notice.
 */
export function mountAgentForm(host, {
  project, workspaces, draft, call, capabilities, creationId, onChange, onCreated, onCancel, onSubmit, onRefused, isDismissed,
}) {
  const choices = workspaceChoices(workspaces, project?.key || "");
  if (draft.placement === AGENT_PLACEMENTS.workspace && !choices.some(option => option.id === draft.workspaceId)) {
    Object.assign(draft, { placement: AGENT_PLACEMENTS.project, workspaceId: "" });
  }
  host.innerHTML = formHtml(draft, choices);
  const form = host.querySelector("form");
  const errorLine = form.querySelector(".inbox-create-error");
  const press = form.querySelector("[data-create-agent]");
  const nameInput = form.querySelector("[name=agent-label]");
  let busy = false;

  const say = (text) => {
    errorLine.textContent = text;
    errorLine.hidden = !text;
  };
  const paint = () => {
    for (const field of form.querySelectorAll("[data-for]")) field.hidden = field.dataset.for !== draft.placement;
    press.disabled = busy;
    form.setAttribute("aria-busy", String(busy));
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
    const select = form.querySelector("[name=workspace]");
    if (![...select.options].some((option) => option.value === workspace.id)) {
      select.add(new Option(workspace.name || draft.workspaceName.trim() || workspace.id, workspace.id));
    }
    select.value = workspace.id;
    const radio = form.querySelector(`[name=inbox-create-placement][value=${AGENT_PLACEMENTS.workspace}]`);
    radio.disabled = false;
    radio.checked = true;
    form.querySelector("[name=workspace-label]").value = "";
    Object.assign(draft, fieldValues(form));
    paint();
    onChange(draft);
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
    onSubmit();
    try {
      const made = await createInboxAgent({
        call, project, draft: { ...draft }, capabilities: capabilities(), creationId: creationId(),
        onWorkspaceCreated: adoptWorkspace,
      });
      onCreated({ ...made, page });
    } catch (error) {
      setBusy(false);
      onRefused();
      if (isDismissed()) notifyError("Could not create the agent", messageOf(error));
      else say(messageOf(error));
    }
  }

  wireAgentNameField(nameInput);
  form.addEventListener("input", edit);
  form.addEventListener("change", edit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void create();
  });
  form.querySelector("[data-create-cancel]").onclick = () => onCancel();
  paint();

  return {
    focus: () => form.querySelector("[name=inbox-create-placement]:checked")?.focus({ preventScroll: true }),
    dispose: () => { host.innerHTML = ""; },
  };
}
