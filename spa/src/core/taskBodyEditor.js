import { fieldTraits } from "./fieldTraits.js";
import { messageOf } from "./text.js";

export const taskBodyEditorHtml = `
  <div class="task-body-editor" data-task-body-editor>
    <button class="btn mini" type="button" data-task-body-edit hidden>Edit body</button>
    <form data-task-body-form hidden>
      <textarea id="task-body-draft" data-task-body-draft aria-label="Task body" ${fieldTraits("prose")}></textarea>
      <p class="task-body-error" data-task-body-error role="status" hidden></p>
      <div class="task-body-actions">
        <button class="btn mini" type="button" data-task-body-rebase hidden>Use current body as base</button>
        <button class="btn mini" type="button" data-task-body-cancel>Cancel</button>
        <button class="btn mini" type="submit" data-task-body-save>Save</button>
      </div>
    </form>
  </div>`;

const editorText = (source) => source.replace(/\r\n?/g, "\n");
const changedBody = "The task body changed. Review the current body below before saving again.";

export function createTaskBodyEditor(host, { readBody, supported, busy, save }) {
  let controls, source, draft = null, failure = "", disposed = false;

  const draftChanged = () => draft !== null && draft !== editorText(source);

  function syncError(stale) {
    const { error } = controls;
    const text = stale ? changedBody : failure;
    if (error.textContent !== text) error.textContent = text;
    error.hidden = !text;
  }

  function sync() {
    if (!controls || disposed) return;
    const { edit, form, field, rebase, cancel, submit } = controls;
    const editing = draft !== null, pending = busy(), current = readBody();
    const stale = editing && !pending && current !== source;
    edit.hidden = editing || !supported() || typeof current !== "string";
    edit.disabled = pending;
    form.hidden = !editing;
    field.readOnly = pending;
    rebase.hidden = !stale || typeof current !== "string";
    cancel.disabled = pending;
    submit.disabled = pending || stale || !draftChanged();
    syncError(stale);
  }

  function finish() {
    const active = host.ownerDocument.activeElement;
    const restoreFocus = active === host.ownerDocument.body || controls.form.contains(active);
    controls.field.value = "";
    draft = null;
    failure = "";
    sync();
    if (restoreFocus) controls.edit.focus();
  }

  async function submitDraft(event) {
    event.preventDefault();
    if (disposed || controls.submit.disabled) return;
    failure = "";
    const saved = await save(source, draft, (error) => {
      failure = error?.code === "stale_body" ? changedBody : messageOf(error);
    });
    if (disposed) return;
    if (saved) finish();
    else sync();
  }

  function wire() {
    const region = host.querySelector("[data-task-body-editor]");
    const find = (name) => region.querySelector(`[data-task-body-${name}]`);
    const edit = find("edit"), form = find("form"), field = find("draft"), error = find("error");
    const rebase = find("rebase"), cancel = find("cancel"), submit = find("save");
    controls = { edit, form, field, error, rebase, cancel, submit };
    field.value = draft ?? "";
    const description = region.closest("details");
    if (description && draft !== null) description.open = true;
    edit.onclick = () => {
      source = readBody();
      field.value = draft = editorText(source);
      sync();
      field.focus();
    };
    field.oninput = () => {
      draft = field.value;
      sync();
    };
    rebase.onclick = () => {
      source = readBody();
      failure = "";
      sync();
      field.focus();
    };
    cancel.onclick = finish;
    form.onsubmit = submitDraft;
  }

  return { sync, wire, dispose() { disposed = true; } };
}
