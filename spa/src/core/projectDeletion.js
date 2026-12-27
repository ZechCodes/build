// Both entry points share one confirmation. Only the device may issue a
// confirmation, and only a fresh inventory can replace a refused one.
import { confirmAction } from "./confirm.js";
import { environmentAction } from "./environmentWrites.js";
import { deleteCached, readCached, writeCached } from "./localCache.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { deletionProgress, legacyWarning, projectDeleteConfirmation, projectDeletionDetails } from "./projectDeletionPresentation.js";
import { deleteFromSettings, settingsDeleteParams } from "./settingsDeletion.js";
import { esc } from "./text.js";
import "../styles/projectDeletion.css";

const method = "project.delete";

export async function confirmProjectDeletion(project, options) {
  const { deviceId, callRpc, support, current } = options;
  const params = await settingsDeleteParams(deviceId, method, { project_id: project.project_id, confirm: true, tasks: "delete" });
  if (!current()) return false;
  callRpc.preflight?.(method, params);
  if (support.deletePreview && params.tasks === "delete") return previewDialog(project, params, options);
  if (params.confirmation) throw new Error("Update Build on this device to resume project deletion.");
  return legacyDeletion(project, params, options);
}

async function legacyDeletion(project, params, { deviceId, callRpc, support, current, host, signal, onSubmit }) {
  if (params.tasks === "delete") {
    const { workspaces } = await environmentAction(deviceId, "deleteProject", () =>
      callRpc("workspace.list", { project_id: project.project_id }));
    if (!Array.isArray(workspaces)) throw new Error("Couldn’t check workspaces. Try again.");
    const warning = legacyWarning(workspaces);
    if (warning) throw new Error(warning);
  }
  if (!current()) return false;
  const copy = projectDeleteConfirmation(project, params, support.archive);
  const accepted = await (host ? confirmAction(copy, { host, signal }) : confirmAction(copy));
  if (!accepted || !current()) return false;
  onSubmit?.();
  await deleteFromSettings({ deviceId, callRpc, method, params });
  return true;
}

// One cache record per dialog. Only a write from this check may supply
// a confirmation, even when two tabs inspect the same project.
function previewRecord(deviceId, callRpc, project_id) {
  const address = { deviceId, entityId: project_id, kind: "project-delete-preview", sub: crypto.randomUUID() };
  let revision = 0;
  async function read() {
    const ticket = ++revision;
    const snapshot = await environmentAction(deviceId, "deletePreview", () => callRpc("project.delete_preview", { project_id }));
    if (ticket !== revision) return null;
    if (snapshot?.project_id !== project_id) throw new Error("Couldn’t check this project. Try again.");
    await writeCached(address, snapshot, { source: address.sub, sequence: ticket });
    const cached = await readCached(address);
    if (cached?.sequence !== ticket) throw new Error("Couldn’t save the deletion preview. Try again.");
    return cached.value;
  }
  return { read, dispose: () => { ++revision; void deleteCached([address]); } };
}

function previewDialog(project, saved, options) {
  const { host, signal, deviceId, callRpc, support, onSubmit, current } = options;
  return new Promise(resolve => {
    let submitted = false, deleted = false, timer, generation = 0;
    let attempt = saved, retries = 0, waitingDetails;
    const record = previewRecord(deviceId, callRpc, project.project_id);
    const modal = openModal({
      host, scrimId: "confirm-scrim", trap: true,
      dialogHtml: modalDialogHtml('<h3 id="delete-title"></h3><div class="deletion-body"></div><div class="deletion-actions"></div>',
        { className: "project-deletion", labelledBy: "delete-title" }),
      canDismiss: () => !submitted,
      onClose: () => {
        clearTimeout(timer);
        record.dispose();
        signal?.removeEventListener("abort", abort);
        resolve(deleted);
      },
    });
    const abort = () => { modal.setVisible(false); void modal.close(); };
    signal?.addEventListener("abort", abort, { once: true });
    const visible = () => current() && !modal.isClosing();
    const title = modal.body.querySelector("h3");
    let name = project.name || "project";
    title.textContent = `Delete ${name}?`;
    const render = view => paint(modal.body, { ...view, close: modal.close, submitted });

    function showPhase(snapshot, error) {
      title.textContent = snapshot.active ? `Deleting ${name}…` : `Finish deleting ${name}`;
      const details = deletionProgress(snapshot.phase, snapshot.active);
      if (snapshot.active) {
        render({ details, started: true });
        timer = setTimeout(() => refresh(error), 1000);
      } else {
        render({ details, error, started: true, label: "Retry deletion", action: () => submit(attempt) });
      }
    }

    function show(snapshot, error) {
      if (snapshot.project_name) name = snapshot.project_name;
      if (snapshot.phase) return showPhase(snapshot, error);
      title.textContent = `Delete ${name}?`;
      const { details, label, provisioning } = projectDeletionDetails(project, support.archive, snapshot);
      if (provisioning) {
        if (waitingDetails !== details) render({ details, label });
        waitingDetails = details;
        timer = setTimeout(() => refresh(), 1000);
        return;
      }
      waitingDetails = undefined;
      const params = { ...saved, confirmation: snapshot.confirmation };
      const recheck = !label && snapshot.retryable && retries++ < 3;
      if (recheck) timer = setTimeout(() => refresh(error), 1000);
      render({ details, error, label, recheck, action: label ? () => submit(params) : () => refresh() });
    }

    async function refresh(error = "") {
      if (!visible()) return;
      clearTimeout(timer);
      const check = modal.body.querySelector("[data-recheck]");
      if (check) check.disabled = true;
      const ticket = ++generation;
      try {
        const snapshot = await record.read();
        if (visible() && generation === ticket) show(snapshot, error);
      } catch (failure) {
        waitingDetails = undefined;
        const message = [...new Set([error, failure.message].filter(Boolean))].join(" ");
        if (visible() && generation === ticket) render({ error: message, action: () => refresh() });
      }
    }

    async function poll(ticket) {
      if (!visible() || ticket !== generation) return;
      const snapshot = await record.read().catch(() => null);
      if (!visible() || ticket !== generation) return;
      if (snapshot?.phase) render({ details: deletionProgress(snapshot.phase, true) });
      timer = setTimeout(() => poll(ticket), 1000);
    }

    async function submit(params) {
      if (submitted || !visible()) return;
      submitted = true;
      attempt = params;
      onSubmit?.();
      title.textContent = `Deleting ${name}…`;
      render({ details: deletionProgress("checking", true) });
      const ticket = ++generation;
      timer = setTimeout(() => poll(ticket), 750);
      try {
        await deleteFromSettings({ deviceId, callRpc, method, params });
        deleted = true;
        void modal.close();
      } catch (error) {
        submitted = false;
        clearTimeout(timer);
        void refresh(error.message);
      }
    }

    render({ details: '<p role="status">Checking workspaces and agents on the device…</p>' });
    void refresh();
  });
}

function paint(body, { details = "", error, action, label, close, submitted, recheck, started }) {
  const content = body.querySelector(".deletion-body");
  const actions = body.querySelector(".deletion-actions");
  const offset = content.querySelector(".deletion-wait") ? content.scrollTop : 0;
  content.innerHTML = (error ? `<p class="deletion-blocked" role="alert">${esc(error)}</p>` : "") + details;
  if (recheck) content.insertAdjacentHTML("beforeend", '<p role="status" class="deletion-note">Checking again automatically…</p>');
  content.scrollTop = content.querySelector(".deletion-wait") ? offset : 0;
  if (submitted) {
    actions.hidden = true;
    actions.replaceChildren();
    body.focus();
    return;
  }
  paintActions(actions, { action, label, close, started });
}

function paintActions(actions, { action, label, close, started }) {
  actions.hidden = false;
  actions.innerHTML = '<button class="btn" data-confirm-cancel>Cancel</button>';
  const cancel = actions.firstElementChild;
  if (started) cancel.textContent = "Close";
  cancel.onclick = close;
  if (action || label) {
    actions.insertAdjacentHTML("beforeend", label
      ? `<button class="btn primary danger" data-confirm-ok>${esc(label)}</button>`
      : '<button class="btn" data-recheck>Check again</button>');
    actions.lastElementChild.disabled = !action;
    actions.lastElementChild.onclick = action || null;
  }
  cancel.focus({ preventScroll: true });
}
