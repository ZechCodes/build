import { projectKeyVisible, spaceDraftKey, spaceStillCurrent } from "./spaceView.js";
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
// Pressing Create moves the agent draft into core/inboxAgentLedger.js until
// the device has answered. One a reload interrupted comes back the next time
// this modal would open blank.
//
// Making a project hides the modal while the sheet or wizard is open
// (core/inboxCreateProject.js), then shows it again with the new project
// chosen and the draft as it was.

import "../styles/inboxCreate.css";
import { openModal, modalDialogHtml } from "./modal.js";
import { esc, messageOf } from "./text.js";
import { uiAddress } from "./localUiState.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { creationCall } from "./inboxDevices.js";
import { goFromInbox } from "./inboxShell.js";
import { deviceKey } from "./deviceKey.js";
import { projectText } from "./projectDevice.js";
import { AGENT_PLACEMENTS, emptyAgentDraft, initialProjectKey, projectChoices } from "./inboxCreateModel.js";
import { createPickerOptions } from "./createPicker.js";
import { mountAgentForm, workspaceFieldHtml } from "./inboxCreateAgentForm.js";
import { newWorkspaceRequest } from "./inboxCreateWorkspace.js";
import { closeAgentCreate } from "./inboxAgentLedger.js";
import { openDraftSlot } from "./inboxDraftSlot.js";
import { holdsAgentDraft } from "./inboxDraftStore.js";
import { mountOtherDrafts } from "./inboxOtherDrafts.js";
import { continuedDraft, openingAgentRecord, pendingAgentHold } from "./inboxPendingAgents.js";
import { mountTaskPanel } from "./inboxCreateTaskPanel.js";
import { startNewProject } from "./inboxCreateProject.js";

const KINDS = Object.freeze({
  agent: { title: "New agent", mount: mountAgentPanel, opening: openingAgentRecord },
  task: { title: "New task", mount: mountTaskPanel, opening: (saved) => saved },
});

const TITLE_ID = "inbox-create-title";
const NEW_PROJECT = "__new__";
const START_OVER_UNSAVED = "Build couldn’t start over because it couldn’t save the change. Your draft is still here. Try again.";
const OTHER_DRAFT_KEPT = "Started over. This newer draft was saved in another tab.";

const draftAddress = (kind) => uiAddress({ view: "inbox-create", kind: "draft", sub: spaceDraftKey(kind) });

const newCreationId = () => globalThis.crypto.randomUUID();

const dialogHtml = (title) => modalDialogHtml(`
    <h2 id="${TITLE_ID}" class="inbox-create-heading">${esc(title)}</h2>
    <label class="inbox-create-field inbox-create-project">
      <span>Project</span>
      <select class="create-picker" name="project" data-create-project></select>
    </label>
    <div class="error" role="alert" data-project-error hidden></div>
    <p class="sub inbox-create-empty" hidden>No projects yet. Make one to start.</p>
    <div data-other-drafts aria-live="polite" hidden></div>
    <div class="inbox-create-panel" data-create-panel></div>`, { className: "inbox-create", labelledBy: TITLE_ID });

/** What an agent draft from an earlier create says about it. */
function recoveryText({ closed, destination, recovered, workspaceRequest }) {
  if (closed) return "This agent was already created or started over. Start over to make a new one.";
  if (workspaceRequest) return "An earlier create didn’t finish and its workspace may already exist. Create agent checks on it without making another.";
  return recovered || destination ? "An earlier create didn’t finish. Create agent continues it without making a second agent." : "";
}

const inWorkspace = (project, workspaceId) => `${project.key} workspace ${workspaceId}`;

/** Where each placement sends the agent. A new workspace has no answer until
 *  it is confirmed. */
const DESTINATIONS = Object.freeze({
  [AGENT_PLACEMENTS.project]: (project) => `${project.key} project`,
  [AGENT_PLACEMENTS.workspace]: (project, draft) => inWorkspace(project, draft.workspaceId),
  [AGENT_PLACEMENTS.newWorkspace]: () => "",
});

/** The create a press starts: saved, sent, then finished or given back. */
function agentCreate(context) {
  const { project, record } = context;
  const hold = pendingAgentHold(context);
  let asking = false;
  return {
    isHeld: hold.isHeld,
    /** Answers the request to send for a new workspace. One an earlier press
     *  sent is asked after, never sent again. */
    async start() {
      context.holdPicker(true);
      const resumed = Boolean(record.workspaceRequest);
      const asksWorkspace = record.agent.placement === AGENT_PLACEMENTS.newWorkspace;
      const minted = asksWorkspace && !resumed ? { workspaceRequest: newWorkspaceRequest(project, record.agent) } : {};
      await hold.claim({ ...minted, destination: DESTINATIONS[record.agent.placement](project, record.agent) });
      asking = asksWorkspace;
      return asking ? { request: record.workspaceRequest, resumed } : null;
    },
    keepWorkspace(workspace) {
      asking = false;
      const madeWorkspace = { id: workspace.id, projectKey: project.key, label: workspace.name || "The new workspace" };
      return hold.settle({ workspaceRequest: undefined, madeWorkspace, destination: inWorkspace(project, workspace.id) });
    },
    refuse(error) {
      context.holdPicker(false);
      const certain = !error?.uncertain;
      if (asking && certain) delete record.workspaceRequest;
      asking = false;
      hold.giveBack({ certain });
    },
    finish: hold.finish,
  };
}

function mountAgentPanel(host, context) {
  const { project, record, options, finish } = context;
  const create = agentCreate(context);
  record.agent ||= emptyAgentDraft();
  record.creationId ||= newCreationId();
  return mountAgentForm(host, {
    project,
    workspaces: [...(options.workspaces || []), ...context.madeWorkspaces, ...(record.madeWorkspace ? [record.madeWorkspace] : [])],
    draft: record.agent,
    call: creationCall(project.deviceId),
    capabilities: () => bridgeCapabilities(project.deviceId),
    creationId: () => record.creationId,
    onChange: () => { if (!create.isHeld()) context.slot.save(); },
    onSubmit: create.start,
    onWorkspaceCreated: create.keepWorkspace,
    onRefused: create.refuse,
    isDismissed: context.isDismissed,
    recovery: () => recoveryText(record),
    workspaceRequested: () => Boolean(record.workspaceRequest),
    onStartOver: context.startOver,
    onCreated: ({ route, page }) => {
      void create.finish();
      finish(route, page);
    },
    onCancel: () => finish(null),
  });
}

/** A project the modal has just heard was made, in the picker's shape. */
function madeChoice(made, getProjects, devices) {
  const key = deviceKey(made.deviceId, made.projectId);
  const listed = projectChoices(getProjects?.() || [], devices).find((choice) => choice.key === key);
  return listed || { key, deviceId: made.deviceId, projectId: made.projectId, label: projectText({ ...made, name: made.name || made.projectId }, devices) };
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
  const current = spaceStillCurrent();
  const opener = options.anchor || document.activeElement;
  const state = { choices: projectChoices(options.projects, options.devices), projectKey: "", panel: null, away: null, done: false,
    madeWorkspaces: [] };
  const record = {};

  const modal = openModal({
    dialogHtml: dialogHtml(spec.title),
    scrimId: "inbox-create-scrim",
    fitKeyboard: true,
    initialFocus: "[data-create-project]",
    trap: true,
    onClosing: teardown,
    restoreFocus: () => opener,
  });
  const dialog = modal.body;
  dialog.dataset.createKind = kind;
  const picker = dialog.querySelector("[data-create-project]");
  const panelHost = dialog.querySelector("[data-create-panel]");

  const slot = openDraftSlot(draftAddress(kind), record);
  const otherDrafts = kind === "agent" ? mountOtherDrafts(dialog.querySelector("[data-other-drafts]"), {
    slot, address: draftAddress(kind), onShow: showOther, focusHome: () => picker,
  }) : null;
  const holdPicker = (held) => {
    picker.disabled = held;
    otherDrafts?.hold(held);
  };

  /** Close, then go to `route`. A reader who already dismissed the modal, or
   *  who left `page` since, stays where they are. */
  function finish(route, page = location.hash) {
    if (modal.isClosing()) return;
    state.done = true;
    void modal.close().then(() => {
      if (route && current() && location.hash === page) navigate(route);
    });
  }

  const panelContext = (project) => ({ project, record, slot, options, finish, madeWorkspaces: state.madeWorkspaces,
    startOver, isDismissed: modal.isClosing, holdPicker });

  function mountPanel() {
    state.panel?.dispose();
    state.panel = null;
    const project = state.choices.find((choice) => choice.key === state.projectKey);
    panelHost.hidden = !project && kind !== "agent";
    if (project) state.panel = spec.mount(panelHost, panelContext(project));
    else if (kind === "agent") panelHost.innerHTML = workspaceFieldHtml();
  }

  function paintPicker() {
    picker.innerHTML = createPickerOptions({
      first: { value: "", label: "Choose a project", disabled: true },
      choices: state.choices.map(({ key, label }) => ({ value: key, label })),
      create: { value: NEW_PROJECT, label: "New project…" },
    });
    picker.value = state.projectKey;
    dialog.querySelector(".inbox-create-empty").hidden = state.choices.length > 0;
  }

  function choose(projectKey) {
    if (projectKey === state.projectKey && state.panel) return;
    dialog.querySelector("[data-project-error]").hidden = true;
    state.projectKey = projectKey;
    record.projectKey = projectKey;
    slot.save();
    paintPicker();
    mountPanel();
  }

  /** Drop the agent draft and the earlier create it belongs to. Throws with
   *  both kept when the create could not be closed. A draft another tab has
   *  saved since is not this one's to drop, so the form goes on with it. */
  async function startOver() {
    holdPicker(true);
    await slot.pause();
    if (!await closeAgentCreate(record.creationId)) {
      await slot.resume({ restore: true });
      holdPicker(false);
      throw new Error(START_OVER_UNSAVED);
    }
    const clearing = slot.clear();
    emptyRecord();
    const other = await clearing;
    take(other && await openingAgentRecord(other, lists));
    if (!state.done) showFresh(holdsAgentDraft(record) ? OTHER_DRAFT_KEPT : "");
  }

  function emptyRecord() {
    for (const field of Object.keys(record)) if (field !== "projectKey") delete record[field];
  }

  /** Make `draft` the one the form edits. `shelved` names its shelf entry. */
  function take(draft, shelved) {
    Object.assign(record, draft || {});
    slot.adopt(shelved);
    void otherDrafts?.refresh();
  }

  /** Put another saved draft in the form. The one it held is saved first, and
   *  stays listed. */
  async function showOther({ draft, shelved }) {
    const next = await continuedDraft(draft);
    if (state.done || picker.disabled) return;
    void slot.flush().catch(() => {});
    emptyRecord();
    take(next, shelved);
    showFresh();
  }

  /** Mount the panel again on the record as it now is. */
  function showFresh(note = "") {
    state.projectKey = initialProjectKey(state.choices, record.projectKey);
    paintPicker();
    mountPanel();
    void slot.resume();
    holdPicker(false);
    if (note) state.panel?.say(note);
    picker.focus({ preventScroll: true });
  }

  function adoptMade(made) {
    const choice = madeChoice(made, options.getProjects, options.devices);
    if (!state.choices.some((listed) => listed.key === choice.key)) state.choices = [...state.choices, choice];
    if (made.workspaceId) adoptMadeWorkspace(choice.key, made.workspaceId);
    state.projectKey = "";
    choose(choice.key);
  }

  /** Older bridges create a workspace with the project. Offer it here while
   *  the feed catches up, and keep the agent draft's established placement. */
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
    otherDrafts?.dispose();
    slot.dispose();
  }

  picker.addEventListener("change", () => {
    if (picker.value === NEW_PROJECT) newProject();
    else choose(picker.value);
  });

  const lists = (projectKey) => state.choices.some((choice) => choice.key === projectKey);

  /** An earlier create belongs to its own project, whatever the filter says. */
  const preferredProject = () => (record.recovered || record.workspaceRequest
    ? record.projectKey : options.projectKey || record.projectKey) || "";

  const ready = slot.ready.then((value) => spec.opening(projectKeyVisible(value?.projectKey) ? value : null, lists)).then((value) => {
    if (state.done) return;
    take(value);
    const preferred = preferredProject();
    state.projectKey = "";
    choose(initialProjectKey(state.choices, preferred));
  });

  return {
    ready,
    close: () => modal.close(),
    newProject,
  };
}
