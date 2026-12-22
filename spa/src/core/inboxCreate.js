// The inbox's create modal: a new agent or a new task, in a project chosen
// here, or a project made here on the way.
//
// The modal opens on the inbox's project filter when it has one. The agent
// form and the full task composer (core/taskComposer.js) mount under the
// picker, and both keep their drafts in the local UI store. Closing the modal
// with Escape or by clicking outside it does not lose them. The agent draft is
// the modal's own record. The task draft is the composer's record, so the
// tracker's New task and this modal resume the same draft for the same
// project.
//
// Making a project hides the modal while the sheet or wizard is open
// (core/inboxCreateProject.js), then shows it again with the new project
// chosen and the draft as it was.

import "../styles/inboxCreate.css";
import { openModal, modalDialogHtml } from "./modal.js";
import { esc, messageOf } from "./text.js";
import { uiAddress, updateUiState, watchUiState } from "./localUiState.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { creationCall } from "./inboxDevices.js";
import { goFromInbox } from "./inboxShell.js";
import { deviceKey } from "./deviceKey.js";
import { AGENT_PLACEMENTS, emptyAgentDraft, initialProjectKey, isBlankAgentDraft, projectChoices } from "./inboxCreateModel.js";
import { mountAgentForm } from "./inboxCreateAgentForm.js";
import { mountTaskPanel } from "./inboxCreateTaskPanel.js";
import { startNewProject } from "./inboxCreateProject.js";

const KINDS = Object.freeze({
  agent: { title: "New agent", mount: mountAgentPanel },
  task: { title: "New task", mount: mountTaskPanel },
});

const TITLE_ID = "inbox-create-title";
const NEW_PROJECT = "__new__";

const draftAddress = (kind) => uiAddress({ view: "inbox-create", kind: "draft", sub: kind });

const newCreationId = () => globalThis.crypto.randomUUID();

const pickerOptionsHtml = (choices, chosen) =>
  `<option value=""${chosen ? "" : " selected"} disabled>Choose a project</option>${choices.map((choice) =>
    `<option value="${esc(choice.key)}"${choice.key === chosen ? " selected" : ""}>${esc(choice.label)}</option>`).join("")}
    <option value="${NEW_PROJECT}">New project…</option>`;

const dialogHtml = (title) => modalDialogHtml(`
    <h2 id="${TITLE_ID}" class="inbox-create-heading">${esc(title)}</h2>
    <label class="inbox-create-field inbox-create-project">
      <span>Project</span>
      <select name="project" data-create-project></select>
    </label>
    <div class="error" role="alert" data-project-error hidden></div>
    <p class="sub inbox-create-empty" hidden>No projects yet. Make one to start.</p>
    <div class="inbox-create-panel" data-create-panel></div>`, { className: "inbox-create", labelledBy: TITLE_ID });

/** Holds the agent draft out of the store while its create runs. A modal
 *  opened meanwhile starts blank, under its own creation id, so a late answer
 *  has nothing of the newer draft's to clear. A refusal puts the draft back,
 *  unless something newer was typed or an account reset emptied the store. */
function agentDraftHold({ record, address, save }) {
  let taken = null;
  const restored = (held) => (held && isBlankAgentDraft(held.agent) ? { ...record } : held);
  return {
    isHeld: () => taken !== null,
    take() {
      taken = save({ now: true, value: { projectKey: record.projectKey } }).catch(() => {});
    },
    giveBack() {
      const takeSettled = taken;
      taken = null;
      void takeSettled.then(() => updateUiState(address, restored)).catch(() => {});
    },
  };
}

function mountAgentPanel(host, context) {
  const { project, record, options, finish } = context;
  const hold = agentDraftHold(context);
  record.agent ||= emptyAgentDraft();
  record.creationId ||= newCreationId();
  return mountAgentForm(host, {
    project,
    workspaces: [...(options.workspaces || []), ...context.madeWorkspaces],
    draft: record.agent,
    call: creationCall(project.deviceId),
    capabilities: () => bridgeCapabilities(project.deviceId),
    creationId: () => record.creationId,
    onChange: () => { if (!hold.isHeld()) context.save(); },
    onSubmit: () => {
      context.holdPicker(true);
      hold.take();
    },
    onRefused: () => {
      context.holdPicker(false);
      hold.giveBack();
    },
    isDismissed: context.isDismissed,
    onCreated: ({ route, page }) => finish(route, page),
    onCancel: () => finish(null),
  });
}

/** A project the modal has just heard was made, in the picker's shape. */
function madeChoice(made, getProjects) {
  const key = deviceKey(made.deviceId, made.projectId);
  const listed = projectChoices(getProjects?.() || []).find((choice) => choice.key === key);
  return listed || { key, deviceId: made.deviceId, projectId: made.projectId, label: made.name || made.projectId };
}

/**
 * Open the create modal for `kind` ("agent" or "task").
 *
 * `projects` and `workspaces` are the inbox feed's stamped rows; `items`
 * supplies the agents a task can be assigned to. `getProjects` returns a fresh
 * list after a project is made. `projectKey` is the inbox's filter. `anchor`
 * receives focus again when the modal closes.
 */
export function openInboxCreate(kind, options = {}) {
  const spec = KINDS[kind];
  if (!spec) throw new Error(`Unknown create kind: ${kind}`);
  const navigate = options.navigate || goFromInbox;
  const opener = options.anchor || document.activeElement;
  const state = { choices: projectChoices(options.projects, options.devices), projectKey: "", panel: null, away: null, done: false,
    madeWorkspaces: [] };
  const record = {};

  const modal = openModal({
    dialogHtml: dialogHtml(spec.title),
    scrimId: "inbox-create-scrim",
    initialFocus: "[data-create-project]",
    trap: true,
    onClose: teardown,
    restoreFocus: () => opener,
  });
  const dialog = modal.body;
  dialog.dataset.createKind = kind;
  const picker = dialog.querySelector("[data-create-project]");
  const panelHost = dialog.querySelector("[data-create-panel]");

  // The record is read once, at mount. Later readbacks are this modal's own
  // writes, and adopting them would swap out the draft the form is editing.
  const address = draftAddress(kind);
  const saved = watchUiState(address, () => {}, { debounceMs: 180 });
  const save = ({ now = false, value = record } = {}) => (now ? saved.write({ ...value }) : saved.schedule({ ...value }));

  /** Close, then go to `route`. A reader who already dismissed the modal, or
   *  who left `page` since, stays where they are. */
  function finish(route, page = location.hash) {
    if (modal.isClosing()) return;
    state.done = true;
    void modal.close().then(() => {
      if (route && location.hash === page) navigate(route);
    });
  }

  const panelContext = (project) => ({ project, record, address, options, finish, save, madeWorkspaces: state.madeWorkspaces,
    isDismissed: modal.isClosing, holdPicker: (held) => { picker.disabled = held; } });

  function mountPanel() {
    state.panel?.dispose();
    state.panel = null;
    const project = state.choices.find((choice) => choice.key === state.projectKey);
    panelHost.hidden = !project;
    if (project) state.panel = spec.mount(panelHost, panelContext(project));
  }

  function paintPicker() {
    picker.innerHTML = pickerOptionsHtml(state.choices, state.projectKey);
    picker.value = state.projectKey;
    dialog.querySelector(".inbox-create-empty").hidden = state.choices.length > 0;
  }

  function choose(projectKey) {
    if (projectKey === state.projectKey && state.panel) return;
    dialog.querySelector("[data-project-error]").hidden = true;
    state.projectKey = projectKey;
    record.projectKey = projectKey;
    void save();
    paintPicker();
    mountPanel();
  }

  function adoptMade(made) {
    const choice = madeChoice(made, options.getProjects);
    if (!state.choices.some((listed) => listed.key === choice.key)) state.choices = [...state.choices, choice];
    if (made.workspaceId) adoptMadeWorkspace(choice.key, made.workspaceId);
    state.projectKey = "";
    choose(choice.key);
  }

  /** The wizard made a workspace too. The feed lists it later, so it is
   *  offered from here until then, and an agent draft stands in it. */
  function adoptMadeWorkspace(projectKey, workspaceId) {
    state.madeWorkspaces.push({ id: workspaceId, projectKey, label: "The new workspace" });
    if (kind !== "agent") return;
    record.agent = { ...(record.agent || emptyAgentDraft()), placement: AGENT_PLACEMENTS.workspace, workspaceId };
  }

  function comeBack(error) {
    state.away = null;
    if (state.done) return;
    const alert = dialog.querySelector("[data-project-error]");
    alert.hidden = !error;
    alert.textContent = error ? messageOf(error) : "";
    modal.setVisible(true);
    picker.value = state.projectKey;
    (state.projectKey ? panelHost.querySelector("input, textarea, select") : null)?.focus({ preventScroll: true });
    if (!panelHost.contains(document.activeElement)) picker.focus({ preventScroll: true });
  }

  function newProject() {
    picker.value = state.projectKey;
    const chosen = state.choices.find((choice) => choice.key === state.projectKey);
    modal.setVisible(false);
    state.away = startNewProject({
      deviceId: chosen?.deviceId || options.deviceId || "",
      devices: options.devices,
      environmentNavigation: options.environmentNavigation,
      onMade: adoptMade,
      onDone: comeBack,
    });
  }

  function teardown() {
    state.done = true;
    state.away?.();
    state.panel?.dispose();
    saved.dispose();
  }

  picker.addEventListener("change", () => {
    if (picker.value === NEW_PROJECT) newProject();
    else choose(picker.value);
  });

  const ready = saved.ready.then((value) => {
    if (state.done) return;
    Object.assign(record, value || {});
    const preferred = options.projectKey || record.projectKey || "";
    state.projectKey = "";
    choose(initialProjectKey(state.choices, preferred));
  });

  return {
    ready,
    close: () => modal.close(),
    newProject,
  };
}
