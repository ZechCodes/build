import { confirmModalHtml } from "./confirm.js";
import { fieldTraits } from "./fieldTraits.js";
import { mountSpaceIconPicker } from "./iconPicker.js";
import { ICON_DEFAULT_SPACE, ICON_SPACE } from "./icons.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { spaceStillCurrent } from "./spaceView.js";
import { deleteSpace, readSpaces, saveSpace, subscribeSpaces } from "./spaces.js";
import { esc, messageOf } from "./text.js";

export const spaceMark = id => id === "default" ? ICON_DEFAULT_SPACE : ICON_SPACE;
export const spaceImage = icon => icon?.kind === "image" && icon.png_base64
  ? `data:image/png;base64,${icon.png_base64}` : "";

function dialogHtml(space) {
  return modalDialogHtml(`<form>
    <h3 id="space-heading">${space ? "Edit space" : "New space"}</h3>
    <label for="space-label">Space name</label>
    <input id="space-label" type="text" ${fieldTraits("line")} required maxlength="100" value="${esc(space?.name)}">
    <div data-space-icon></div>
    <div class="adderr" role="alert" data-space-error></div>
    <div class="row">
      <button class="btn" type="button" data-space-cancel>Cancel</button>
      <button class="btn primary" type="submit">${space ? "Save" : "Create"}</button>
    </div>
  </form>`, { className: "space-dialog", labelledBy: "space-heading" });
}

export function editSpace(origin, space) {
  const { revision, locked } = readSpaces();
  if (locked || space?.locked) return;
  let picker;
  let saving = false;
  const modal = openModal({
    dialogHtml: dialogHtml(space), initialFocus: "#space-label", trap: true, fitKeyboard: true,
    canDismiss: () => !saving, restoreFocus: () => origin,
    onClosing() { unwatch(); picker.dispose(); }, isCovered: () => picker.isOpen(),
  });
  const form = modal.body.querySelector("form");
  const input = form.querySelector("#space-label");
  const icon = form.querySelector("[data-space-icon]");
  const cancel = form.querySelector("[data-space-cancel]");
  const submit = form.querySelector("[type=submit]");
  const error = form.querySelector("[data-space-error]");
  const update = () => {
    const blocked = saving || readSpaces().locked;
    input.readOnly = blocked;
    icon.inert = blocked;
    cancel.disabled = saving;
    submit.disabled = blocked || !input.value.trim() || !picker.valid();
  };
  picker = mountSpaceIconPicker(icon, {
    icon: space?.icon || { kind: "default" }, defaultMark: spaceMark(space?.id),
    imageUrl: spaceImage(space?.icon), onChange: update,
  });
  const unwatch = subscribeSpaces(update);
  input.oninput = update;
  cancel.onclick = modal.close;
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || modal.isClosing()) return;
    saving = true;
    update();
    error.textContent = "";
    try {
      const draft = { name: input.value.trim(), icon: picker.value() };
      if (space) draft.id = space.id;
      await saveSpace(draft, revision);
      void modal.close();
    } catch (reason) {
      error.textContent = messageOf(reason);
      saving = false;
      update();
    }
  };
  update();
  modal.admitFocus();
  input.select();
}

export function confirmSpaceDeletion(origin, space) {
  const { revision, locked, spaces } = readSpaces();
  if (locked || space.locked || space.id === "default") return;
  const home = spaces.find(row => row.id === "default")?.name;
  const destination = home && home !== "Default" ? `Default (${home})` : "Default";
  const current = spaceStillCurrent();
  const title = `Delete ${space.name}?`;
  const dialogHtml = confirmModalHtml({
    title, intro: `Its projects will move to ${destination} and become visible there.`,
    confirmLabel: "Delete", danger: true, scrollable: true,
  });
  let deleting = false;
  const modal = openModal({
    dialogHtml, scrimId: "confirm-scrim", trap: true, initialFocus: "[data-confirm-cancel]",
    restoreFocus: () => origin, canDismiss: () => !deleting, onClosing: () => unwatch(),
  });
  modal.body.setAttribute("aria-label", title);
  const cancel = modal.body.querySelector("[data-confirm-cancel]");
  const submit = modal.body.querySelector("[data-confirm-ok]");
  const error = document.createElement("div");
  error.className = "adderr";
  error.setAttribute("role", "alert");
  error.hidden = true;
  modal.body.querySelector(".confirm-preview-body").append(error);
  const update = () => {
    cancel.disabled = deleting;
    submit.disabled = deleting || readSpaces().locked;
  };
  const unwatch = subscribeSpaces(update);
  cancel.onclick = modal.close;
  submit.onclick = async () => {
    if (submit.disabled || modal.isClosing()) return;
    deleting = true;
    update();
    error.hidden = true;
    try {
      await deleteSpace(space.id, revision);
      void modal.close();
    } catch (reason) {
      if (!current() || modal.isClosing()) return void modal.close();
      deleting = false;
      update();
      error.textContent = messageOf(reason);
      error.hidden = false;
      error.scrollIntoView({ block: "nearest" });
      cancel.focus();
    }
  };
}
