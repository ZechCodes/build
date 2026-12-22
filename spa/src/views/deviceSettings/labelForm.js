// What the account calls a machine. The account holds the name, so it can be
// changed while the machine is away.
import { renameDevice } from "../../api.js";
import { cacheRenamedDevice } from "../../devices.js";
import { fieldTraits } from "../../core/fieldTraits.js";
import { esc } from "../../core/text.js";

export const deviceLabelHtml = (name) => `<div class="panel">
      <h3>Device label</h3>
      <form id="device-label-form">
        <div class="field"><label for="device-label">Label</label>
        <div class="projfolder"><input id="device-label" ${fieldTraits("line")} value="${esc(name)}" maxlength="255" required>
          <button class="btn" type="submit">Save</button></div>
        </div>
        <p id="device-label-status" role="status" aria-live="polite"></p>
      </form>
    </div>`;

/** Answers with `show(name)`, for a name that changed elsewhere. Text the reader
 *  has typed and not saved stays. */
export function mountDeviceLabel(root, { id, name, isActive }) {
  const form = root.querySelector("#device-label-form");
  const input = root.querySelector("#device-label");
  const status = root.querySelector("#device-label-status");
  const button = form.querySelector("button");
  let shown = name;
  let saving = false;
  const show = (next) => {
    if (input.value === shown) input.value = next;
    shown = next;
  };
  const save = async (asked) => {
    const typed = input.value;
    const renamed = await renameDevice(id, asked);
    await cacheRenamedDevice(id, renamed.name);
    if (!isActive()) return;
    if (input.value === typed) input.value = renamed.name;
    status.textContent = "Saved.";
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const asked = input.value.trim();
    if (!isActive() || saving || !asked) return;
    saving = true;
    button.disabled = true;
    status.textContent = "Saving…";
    try {
      await save(asked);
    } catch (error) {
      if (isActive()) status.textContent = `Not saved. ${error.message}`;
    } finally {
      button.disabled = false;
      saving = false;
    }
  };
  return { show };
}
