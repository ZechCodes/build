import { projectIsArchived } from "./archivedProjectModel.js";
import { identityBadgeHtml, projectBadgeIdentity } from "./environmentIdentity.js";
import { harnessIconHtml } from "./harnessIcon.js";
import { mountSplitMenu } from "./splitButton.js";
import { ICON_CHECK, ICON_IMAGE, ICON_SMILE } from "./icons.js";
import { iconChoice, iconImageUrl, iconsSupported, saveIcon, watchIcons } from "./identityIcons.js";
import { mountIconEmoji } from "./iconEmoji.js";
import { encodeIconImage } from "./iconImage.js";
import { mountIconUpload } from "./iconUpload.js";
import { messageOf } from "./text.js";
import "../styles/iconPicker.css";

const LABELS = { default: "Default", harness: "Harness icon", project: "Project icon", image: "Upload", emoji: "Emoji" };
const kinds = agent => agent ? ["harness", "project", "image", "emoji"] : ["default", "image", "emoji"];
const choiceRow = kind => `<div class="mi" role="menuitemradio" tabindex="-1" data-action="${kind}" aria-checked="false"><span
  aria-hidden="true"></span>${LABELS[kind]}<span class="icon-checked" aria-hidden="true">${ICON_CHECK}</span></div>`;

function pickerHtml(label, agent, withActions) {
  const actions = `<div class="icon-picker-actions">
    <button type="button" class="btn" data-icon-cancel>Cancel</button>
    <button type="button" class="btn primary" data-icon-save>Save icon</button>
  </div>`;
  return `<fieldset class="icon-picker" aria-label="${label}">
    <div class="icon-picker-heading">${label}</div>
    <div data-icon-menu>
      <div class="splitbtn">
        <button class="select-face caret" type="button" aria-haspopup="menu" aria-expanded="false">
          <span data-icon-preview aria-hidden="true"></span><span data-icon-label></span>
        </button>
        <div class="splitmenu" role="menu" aria-label="${label}" hidden>${kinds(agent).map(choiceRow).join("")}</div>
      </div>
    </div>
    <div data-icon-editor></div>
    <div role="alert" class="adderr"></div>
    ${withActions ? actions : ""}
  </fieldset>`;
}

function marks({ deviceId, project, agent }) {
  const badge = projectBadgeIdentity({ ...project, deviceId, name: project.name || "?" });
  return {
    default: identityBadgeHtml({ key: badge.key, name: badge.name }),
    project: identityBadgeHtml(badge),
    harness: harnessIconHtml(agent?.provider),
    image: ICON_IMAGE,
    emoji: ICON_SMILE,
  };
}

function updateThumbnail(slot, source) {
  const thumbnail = slot.querySelector("canvas") || document.createElement("canvas");
  thumbnail.width = thumbnail.height = 48;
  thumbnail.getContext("2d").drawImage(source, 0, 0, 48, 48);
  if (!thumbnail.parentElement) slot.replaceChildren(thumbnail);
}

function showPreview(host, choice, icons, fallback, imageUrl) {
  const slot = host.querySelector("[data-icon-preview]");
  if (choice.canvas) {
    updateThumbnail(slot, choice.canvas);
  } else if (choice.kind === "emoji") {
    slot.textContent = choice.emoji;
  } else if (choice.kind === "image" && imageUrl) {
    const image = new Image();
    image.alt = "";
    image.onerror = () => { if (slot.contains(image)) slot.innerHTML = icons[fallback]; };
    image.src = imageUrl;
    slot.replaceChildren(image);
  } else {
    slot.innerHTML = icons[choice.kind === "image" ? fallback : choice.kind];
  }
}

function paintChoices(host, icons, selected) {
  const menu = host.querySelector("[data-icon-menu]");
  const label = menu.querySelector('[role="menu"]').getAttribute("aria-label");
  menu.querySelector("[data-icon-label]").textContent = LABELS[selected];
  menu.querySelector(".caret").setAttribute("aria-label", `${label}, ${LABELS[selected]}`);
  for (const row of menu.querySelectorAll("[data-action]")) {
    const kind = row.dataset.action;
    row.setAttribute("aria-checked", kind === selected);
    row.firstElementChild.innerHTML = icons[kind];
  }
}

function projectActions(host, { save, reset }) {
  host.querySelector("[data-icon-cancel]").onclick = reset;
  host.querySelector("[data-icon-save]").onclick = () => void save().catch(error => {
    const alert = host.querySelector("[role=alert]");
    if (alert) alert.textContent = messageOf(error);
  });
}

const sameChoice = (first, second) => first.kind === second.kind && first.emoji === second.emoji && !first.canvas;
const agentDefault = isProjectAgent => isProjectAgent ? "project" : "harness";

/** The project picker saves itself. In Edit agent the form asks dirty/valid
 * and calls save alongside its name change. No draft crosses the wire early. */
export function mountIconPicker(host, { deviceId, project, agent, isProjectAgent, onChange = () => {} }) {
  const owner = [deviceId, project.project_id || project.id, agent ? agent.agent_id || agent.id : ""];
  const fallback = agent ? agentDefault(isProjectAgent) : "default";
  const saved = () => {
    const choice = iconChoice(...owner);
    return choice.kind === "default" ? { kind: fallback } : choice;
  };
  const picker = mountChoice(host, {
    label: agent ? "Agent icon" : "Project icon", agent, withActions: !agent, fallback, saved,
    enabled: () => iconsSupported(deviceId) && !projectIsArchived(project),
    icons: () => marks({ deviceId, project, agent }), imageUrl: () => iconImageUrl(...owner),
    commit: choice => saveIcon(...owner, choice), onChange,
  });
  const unwatch = watchIcons(deviceId, picker.paint);
  return {
    dirty: picker.dirty, valid: picker.valid, save: picker.save, isOpen: picker.isOpen,
    repaint(nextProject = project, nextAgent = agent) {
      project = nextProject;
      agent = nextAgent;
      picker.paint();
    },
    dispose() { unwatch(); picker.dispose(); },
  };
}

/** Space icons are saved in the settings document alongside the name.
 * This editor never reads or writes a device's icon directory. */
export function mountSpaceIconPicker(host, { icon, defaultMark, imageUrl, onChange }) {
  return mountChoice(host, {
    label: "Space icon", fallback: "default", saved: () => icon, enabled: () => true,
    icons: () => ({ default: defaultMark, image: ICON_IMAGE, emoji: ICON_SMILE }),
    imageUrl: () => imageUrl, onChange,
  });
}

function mountChoice(host, { label, agent, withActions, fallback, saved, enabled, icons, imageUrl, commit, onChange }) {
  let editor, mode, draft, menu;
  let busy = false;
  let reading = false;
  let disposed = false;
  const dirty = () => Boolean(draft && !sameChoice(draft, saved()));
  const valid = () => !busy && !reading && (!mode || mode === (draft || saved()).kind);
  const value = () => draft?.canvas ? encodeIconImage(draft.canvas) : draft || saved();

  function clearEditor() {
    editor?.dispose();
    editor = null;
    mode = null;
    reading = false;
    host.querySelector("[data-icon-editor]")?.replaceChildren();
  }

  function openPicker() {
    host.innerHTML = pickerHtml(label, agent, withActions);
    if (withActions) projectActions(host, { save, reset });
    menu = mountSplitMenu(host.querySelector("[data-icon-menu]"), { onChoose: choose });
  }

  function clearPicker() {
    menu?.closeMenu();
    menu = null;
    clearEditor();
    draft = null;
    host.replaceChildren();
  }

  function paint() {
    if (disposed) return;
    if (!enabled()) return clearPicker();
    if (!host.firstElementChild) openPicker();
    const choice = draft || saved();
    const choices = icons();
    host.querySelector("fieldset").disabled = busy;
    paintChoices(host, choices, mode || choice.kind);
    showPreview(host, choice, choices, fallback, imageUrl());
    if (withActions) {
      host.querySelector(".icon-picker-actions").hidden = !mode && !dirty();
      host.querySelector("[data-icon-save]").disabled = !dirty() || !valid();
    }
  }

  function setDraft(choice, pending = false) {
    draft = choice;
    reading = pending;
    host.querySelector("[role=alert]").textContent = "";
    paint();
    onChange();
  }

  function reset() {
    clearEditor();
    setDraft(null);
  }

  function failed(error) {
    reading = false;
    host.querySelector("[role=alert]").textContent = messageOf(error);
    paint();
    onChange();
  }

  function updateCrop(canvas) {
    if (canvas !== draft?.canvas) return setDraft({ kind: "image", canvas });
    updateThumbnail(host.querySelector("[data-icon-preview]"), canvas);
  }

  function choose(kind) {
    clearEditor();
    if (kind !== "emoji" && kind !== "image") return setDraft({ kind });
    mode = kind;
    setDraft(null);
    const holder = host.querySelector("[data-icon-editor]");
    if (kind === "emoji") {
      editor = mountIconEmoji(holder, { current: saved().emoji, changed: emoji => setDraft({ kind, emoji }), failed });
    } else {
      editor = mountIconUpload(holder, { loading: () => setDraft(null, true), changed: updateCrop, failed });
      editor.open();
    }
  }

  async function save() {
    if (!dirty()) return;
    if (disposed || !valid() || !enabled()) throw new Error("Check the icon before saving.");
    busy = true;
    paint();
    try {
      await commit(value());
      if (!disposed && enabled()) reset();
    } finally {
      busy = false;
      paint();
    }
  }

  const escape = event => {
    if (event.key !== "Escape" || !mode || busy) return;
    event.preventDefault();
    event.stopPropagation();
    const trigger = host.querySelector("[data-icon-menu] .caret");
    reset();
    trigger.focus();
  };
  host.addEventListener("keydown", escape);
  paint();
  return {
    dirty, valid, save, value, paint,
    isOpen: () => Boolean(menu?.isOpen() || host.querySelector("[data-icon-editor]:focus-within")),
    dispose() {
      disposed = true;
      host.removeEventListener("keydown", escape);
      clearPicker();
    },
  };
}
