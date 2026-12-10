import { fieldTraits } from "./fieldTraits.js";
import { messageOf } from "./text.js";
import { confirmAction } from "./confirm.js";
import { taskComposerSecretChips, taskSecretFormStatusHtml } from "./taskSecretRender.js";
import { idsOfTaskSecrets, sameTaskSecretIds } from "./taskSecretSubmission.js";

export const taskBodyEditorHtml = `
  <div class="task-body-editor" data-task-body-editor>
    <form data-task-body-form hidden>
      <textarea id="task-body-draft" data-task-body-draft aria-label="Task body" ${fieldTraits("prose")}></textarea>
      <p class="task-body-error" data-task-body-error role="status" hidden></p>
      <div data-task-body-secrets></div>
      ${taskSecretFormStatusHtml}
      <div class="task-body-actions">
        <button class="btn mini" type="button" data-task-body-secret hidden>Attach secret</button>
        <button class="btn mini" type="button" data-task-body-rebase hidden>Use current body as base</button>
        <button class="btn mini" type="button" data-task-body-cancel>Cancel</button>
        <button class="btn mini" type="submit" data-task-body-save>Save</button>
      </div>
    </form>
  </div>`;

const editorText = (source) => source.replace(/\r\n?/g, "\n");
const changedBody = "The task body changed. Review the current body below before saving again.";

export function createTaskBodyEditor(host, { readBody, readRefs = () => null, supported, busy, save, secrets, refresh, onEditing = () => {} }) {
  let controls, source, sourceRefs, draft = null, failure = "", disposed = false, confirming = false;
  let restored = null;
  const removed = new Set();
  const editing = () => draft !== null;
  const staleBase = () => readBody() !== source || !sameTaskSecretIds(idsOfTaskSecrets(readRefs()), idsOfTaskSecrets(sourceRefs));
  const locked = () => Boolean(busy() || secrets?.busy() || secrets?.pending() || confirming);
  const changed = () => Boolean(draftChanged() || removed.size || secrets?.hasContent());
  const mayRemove = () => !locked() && secrets.attachable();
  const canEdit = () => supported() && typeof readBody() === "string";

  const draftChanged = () => draft !== null && draft !== editorText(source);

  function syncError(stale) {
    const { error } = controls;
    const text = stale ? changedBody : failure;
    if (error.textContent !== text) error.textContent = text;
    error.hidden = !text;
  }

  function restoreAttempt() {
    const attempt = secrets?.pending() || secrets?.refused();
    if (!attempt || editing() || attempt.localId === restored) return;
    restored = attempt.localId;
    source = attempt.baseBody;
    sourceRefs = attempt.baseRefs;
    draft = attempt.params.body;
    controls.field.value = draft;
    const retained = new Set(attempt.params.secret_ids);
    sourceRefs?.forEach(ref => { if (!retained.has(ref.secret_id)) removed.add(ref.secret_id); });
    const description = controls.form.closest("details");
    if (description) description.open = true;
  }

  function syncSecrets() {
    if (!secrets) return;
    controls.attach.hidden = !mayRemove() || !Array.isArray(sourceRefs);
    const saved = (sourceRefs || []).filter(ref => !removed.has(ref.secret_id));
    const chips = taskComposerSecretChips(saved, mayRemove()) + secrets.chipsHtml();
    if (controls.chipsHtml !== chips) {
      controls.chips.innerHTML = chips;
      controls.chipsHtml = chips;
    }
    secrets.wireChips(controls.chips, id => { removed.add(id); sync(); });
    secrets.wireStatus(controls.form, { showError: controls.error.hidden });
  }

  function sync() {
    if (!controls || disposed) return;
    const { form, field, rebase, cancel, submit } = controls;
    restoreAttempt();
    const pending = locked(), current = readBody();
    const stale = editing() && !pending && staleBase();
    form.hidden = !editing();
    onEditing(editing());
    field.readOnly = Boolean(pending);
    rebase.hidden = !stale || typeof current !== "string";
    cancel.disabled = pending;
    submit.disabled = pending || stale || !changed();
    syncError(stale);
    syncSecrets();
  }

  function finish() {
    const active = host.ownerDocument.activeElement;
    const restoreFocus = active === host.ownerDocument.body || controls.form.contains(active);
    controls.field.value = "";
    removed.clear();
    draft = null;
    failure = "";
    sync();
    if (restoreFocus) opener?.focus({ preventScroll: true });
  }

  async function confirmRemoval() {
    if (!removed.size) return true;
    confirming = true;
    sync();
    try {
      return await confirmAction({
        title: "Remove project secret access?",
        intro: "Saving this edit revokes access to the removed secrets for the whole project.",
        confirmLabel: "Remove and save", cancelLabel: "Keep editing", danger: true,
      });
    } finally {
      confirming = false;
      sync();
    }
  }

  async function saveDraft() {
    const retained = removed.size ? sourceRefs.filter(ref => !removed.has(ref.secret_id)) : undefined;
    const answer = await secrets?.submit({ body: draft }, { base: { body: source, refs: sourceRefs }, retained });
    if (answer) return true;
    return save(source, draft, reportFailure);
  }

  function reportFailure(error) {
    failure = ["stale_body", "stale_secret_refs"].includes(error?.code) ? changedBody : messageOf(error);
  }

  const confirmedCurrentRemoval = async () => await confirmRemoval() && !disposed && !staleBase();

  async function submitDraft(event) {
    event.preventDefault();
    if (disposed || controls.submit.disabled) return;
    if (removed.size && !await confirmedCurrentRemoval()) return;
    failure = "";
    try {
      if (await saveDraft() && !disposed && editing()) finish();
    } catch (error) {
      reportFailure(error);
      void refresh?.();
    }
    sync();
  }

  async function cancelDraft() {
    if (!secrets?.hasContent() && !secrets?.refused()) { finish(); return; }
    try {
      await secrets.discard();
      if (!disposed) finish();
    } catch (error) {
      reportFailure(error);
      sync();
    }
  }

  let opener = null;
  function open(origin = null) {
    if (!controls || !canEdit() || locked()) return;
    opener = origin;
    const { form, field } = controls;
    if (!editing()) {
      source = readBody();
      sourceRefs = readRefs();
      field.value = draft = editorText(source);
    }
    const description = form.closest("details");
    if (description) description.open = true;
    sync();
    field.focus();
  }

  function wire() {
    const region = host.querySelector("[data-task-body-editor]");
    const find = (name) => region.querySelector(`[data-task-body-${name}]`);
    const form = find("form"), field = find("draft"), error = find("error");
    const rebase = find("rebase"), cancel = find("cancel"), submit = find("save");
    controls = { form, field, error, rebase, cancel, submit, attach: find("secret"), chips: find("secrets") };
    controls.attach.onclick = () => secrets?.open();
    field.value = draft ?? "";
    const description = region.closest("details");
    if (description && draft !== null) description.open = true;
    field.oninput = () => {
      draft = field.value;
      sync();
    };
    rebase.onclick = () => {
      source = readBody();
      sourceRefs = readRefs();
      const currentIds = new Set(idsOfTaskSecrets(sourceRefs));
      for (const id of removed) if (!currentIds.has(id)) removed.delete(id);
      failure = "";
      sync();
      field.focus();
    };
    cancel.onclick = () => void cancelDraft();
    form.onsubmit = submitDraft;
  }

  return { sync, wire, open, canEdit, editing, accepted() { if (controls && editing()) finish(); }, dispose() { disposed = true; } };
}
