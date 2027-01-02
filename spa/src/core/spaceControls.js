import { requestSpace } from "../app.js";
import { ICON_LOCK, ICON_PENCIL, ICON_PLUS, ICON_TRASH_2 } from "./icons.js";
import { mountLongPress } from "./longPress.js";
import { createPopupMenu } from "./popupMenu.js";
import { retainMarkup } from "./retainedMarkup.js";
import { confirmSpaceDeletion, editSpace, spaceImage, spaceMark } from "./spaceDialog.js";
import { readSpaces, subscribeSpaces } from "./spaces.js";
import { spaceChoices, subscribeSpaceView } from "./spaceView.js";
import { esc } from "./text.js";
import "../styles/spaceControls.css";

function iconHtml({ id, icon, locked }) {
  if (locked) return ICON_LOCK;
  if (icon?.kind === "emoji") return esc(icon.emoji);
  const src = spaceImage(icon);
  return src ? `<img alt="" draggable="false" src="${esc(src)}">` : spaceMark(id);
}

function buttonHtml(space, openId) {
  const id = esc(space.id);
  const name = esc(space.name);
  return `<button type="button" data-space-id="${id}" data-patch-key="${id}"
    aria-pressed="${space.id === openId}" aria-label="${name}" title="${name}">
    <span aria-hidden="true">${iconHtml(space)}</span>
  </button>`;
}

function mountMenu(list) {
  const spaceFor = owner => spaceChoices().find(row => row.id === owner.dataset.spaceId);
  const menu = createPopupMenu(document, {
    title: "Space options", className: "space-menu", ownerToggles: true,
    onChoose(action, owner) {
      const space = spaceFor(owner);
      if (!space) return;
      if (action === "edit") editSpace(owner, space);
      if (action === "delete") void confirmSpaceDeletion(owner, space);
    },
  });
  const show = owner => {
    const space = spaceFor(owner);
    if (!space || space.locked || readSpaces().locked) return;
    const items = [{ id: "edit", label: "Edit", iconHtml: ICON_PENCIL }];
    if (space.id !== "default") items.push({ id: "delete", label: "Delete", iconHtml: ICON_TRASH_2, danger: true });
    const { top, left, width } = owner.getBoundingClientRect();
    menu.show(owner, items, size => ({ x: left + (width - size.width) / 2, y: top - size.height - 4 }));
  };
  const targetOf = event => event.target.closest("[data-space-id]");
  const trigger = event => {
    const owner = targetOf(event);
    if (!owner) return;
    event.preventDefault();
    if (menu.owner() !== owner) show(owner);
  };
  mountLongPress(list, { targetOf, onReveal: show, onDismiss() {}, enabled: () => true });
  list.oncontextmenu = trigger;
  list.onkeydown = event => {
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) trigger(event);
  };
  list.onclick = event => {
    menu.close();
    const owner = targetOf(event);
    if (owner) void requestSpace(owner.dataset.spaceId);
  };
  return menu;
}

/** Lives with the Inbox rail. The icons scroll within the group so the final
 * plus stays in reach even when the open space is at the other end. */
export function mountSpaceBar(rail) {
  const bar = document.createElement("nav");
  bar.className = "space-bar";
  bar.setAttribute("aria-label", "Spaces");
  bar.innerHTML = `<div class="space-list"></div>
    <button type="button" data-new-space aria-label="New space" title="New space">${ICON_PLUS}</button>`;
  rail.append(bar);
  const list = bar.querySelector(".space-list");
  const plus = bar.querySelector("[data-new-space]");
  plus.onclick = () => editSpace(plus);
  const menu = mountMenu(list);
  const retain = retainMarkup(list);
  const paint = () => {
    const { openId, locked } = readSpaces();
    plus.disabled = locked;
    if (retain(spaceChoices().map(space => buttonHtml(space, openId)).join("")) || locked) {
      menu.close();
      list.querySelector('[aria-pressed="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest", container: "nearest" });
    }
  };
  subscribeSpaces(paint);
  subscribeSpaceView(paint);
  paint();
}
