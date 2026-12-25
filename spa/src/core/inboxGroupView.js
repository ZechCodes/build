// The grouped Inbox owns no connection state. Its frame and its controls stay
// mounted across feed updates, and only the rows in view are patched, so
// folded history stays cheap.
import { ICON_AGENT, ICON_CHEVRON_RIGHT, ICON_ELLIPSIS, ICON_PLUS, ICON_PROJECT, ICON_TASK } from "./icons.js";
import { bubbleHtml, bubbleOf } from "./attentionBubble.js";
import { openOnHover } from "./hoverOpen.js";
import { holdInboxFocus, walkInboxWithArrows } from "./inboxGroupFocus.js";
import { countsAsUnread, GROUP_NAMES } from "./inboxGroups.js";
import { clearTheFoot, groupTravel, holdReaderPlace, misplacedGroups, placeGroups, watchTheFoot } from "./inboxGroupPlacement.js";
import { ICON_CHECK_CHECK } from "./inboxIcons.js";
import { createInboxJump } from "./inboxJump.js";
import { createInboxProjectMenu } from "./inboxProjectMenu.js";
import { createInboxRowMenu } from "./inboxRowMenu.js";
import { GROUP_LABELS, inboxRowHtml, inboxRowPresentation } from "./inboxRowView.js";
import { deviceChipHtml, syncDeviceChip } from "./deviceChip.js";
import { projectNameText } from "./projectDevice.js";
import { newIcon } from "./newIcon.js";
import { claimSurface, releaseSurface } from "./openSurface.js";
import { patchList } from "./patchList.js";
import { menuButtonMarkup, mountSplitMenu } from "./splitButton.js";
import { esc } from "./text.js";
import "../styles/inboxGroups.css";

const EMPTY = Object.freeze({ unread: "You’re all caught up", working: "Nothing working", idle: "Nothing idle", snoozed: "Nothing snoozed",
  done: "Nothing completed in the last 72 hours", closed: "Nothing closed in the last 72 hours" });
const HIDDEN_WHEN_EMPTY = new Set(["snoozed", "closed"]);
const UNLISTED = "No conversations synced yet";
const HEADING_TITLE = Object.freeze({ done: "Completed in the last 72 hours", closed: "Closed in the last 72 hours" });
const MARK_READ = `<button type="button" class="conversation-mark-read" data-inbox-mark-read hidden>
    ${ICON_CHECK_CHECK}Mark all read</button>`;
const frames = new WeakMap(); // #inbox-list -> its mounted frame
const paintedTiles = new WeakMap(); // tile slot -> the markup it shows

const CREATE_ACTIONS = [
  { id: "agent", label: "New Agent", icon: newIcon(ICON_AGENT) },
  { id: "task", label: "New Task", icon: newIcon(ICON_TASK) },
  { id: "project", label: "New Project", icon: newIcon(ICON_PROJECT) },
];

const CREATE_MENU_EDGE = 8;

function placeCreateMenu(menu, rail) {
  if (menu.hidden) return;
  const viewportWidth = menu.ownerDocument.documentElement.clientWidth;
  const bounds = rail?.getBoundingClientRect() || { left: 0, right: viewportWidth };
  menu.style.translate = "";
  const box = menu.getBoundingClientRect();
  const left = Math.max(0, bounds.left) + CREATE_MENU_EDGE;
  const right = Math.min(viewportWidth, bounds.right) - CREATE_MENU_EDGE;
  const shift = Math.max(left - box.left, 0) || Math.min(right - box.right, 0);
  if (shift) menu.style.translate = `${shift}px 0`;
}

export function mountInboxAdd(host, onChoose) {
  host.innerHTML = menuButtonMarkup("", CREATE_ACTIONS, { title: "Create an agent, task, or project", iconHtml: ICON_PLUS });
  for (const { id, icon } of CREATE_ACTIONS) {
    const option = host.querySelector(`[data-action="${id}"]`);
    option.dataset.inboxCreate = id;
    option.insertAdjacentHTML("afterbegin", icon);
  }
  const menu = host.querySelector(".splitmenu");
  // The fourth action can arrive from a cache paint while the menu is open.
  const placement = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    placeCreateMenu(menu, host.closest("#inbox-rail"));
  }) : null;
  const surface = { element: () => menu, close: () => control.closeMenu() };
  const control = mountSplitMenu(host, {
    onChoose,
    liftFromScroller: false,
    onOpenChange(open) {
      (open ? claimSurface : releaseSurface)(surface);
      if (open) {
        placement?.observe(menu);
        const rail = host.closest("#inbox-rail");
        if (rail) placement?.observe(rail);
      } else placement?.disconnect();
    },
  });
  openOnHover(host, ".caret", {
    ...surface, isOpen: control.isOpen, open: () => control.openMenu(),
    engage: () => host.querySelector(".caret").focus({ preventScroll: true }),
  });
  return control;
}

/** The ⋯ opens the project's actions as a menu over the list (core/inboxProjectMenu.js). */
const projectActions = (project) => `<button type="button" class="iconbtn conversation-project-tools"
    data-project-tools="${esc(project.projectKey)}" aria-haspopup="menu" aria-expanded="false">${ICON_ELLIPSIS}</button>`;

const sectionHtml = (id, foldId, project) => `<section data-inbox-group="${esc(id)}">
  <button type="button" class="conversation-heading" aria-controls="${foldId}"${HEADING_TITLE[id] ? ` title="${HEADING_TITLE[id]}"` : ""}>
    <span class="conversation-heading-label">
      ${project ? '<span class="conversation-project-unread inbox-status-dot inbox-status-unread" aria-hidden="true" hidden></span><span class="conversation-project-tile" aria-hidden="true"></span>' : ""}
      <b></b>${project ? deviceChipHtml() : ""}${ICON_CHEVRON_RIGHT}<span class="conversation-heading-bubble" aria-hidden="true" hidden></span>
    </span>
  </button>${id === "unread" ? MARK_READ : ""}${project?.actions ? projectActions(project) : ""}
  <span class="conversation-group-count" aria-hidden="true"></span>
  <div class="conversation-fold" id="${foldId}">
    <div class="conversation-rows"></div>
    <p class="conversation-empty"></p>
  </div>
</section>`;

const FRAME = `<div class="inbox-scroll">
  <div class="inbox-open">
    <div class="conversation-banner" hidden><div role="status"></div>
      <button type="button" data-inbox-clear>Clear Filters</button>
    </div>
    <p class="conversation-notice" role="status" hidden></p>
  </div>
  <div class="inbox-anchored"></div>
</div>`;

/** One listener serves every paint: it reads the model of the moment. */
const ACTIONS = Object.freeze([
  [".conversation-heading", (model, hit) => model.onToggle(hit.closest("[data-inbox-group]").dataset.inboxGroup)],
  ["[data-project-tools]", (_model, hit, frame) => frame.projectMenu.toggle(hit)],
  ["[data-row-menu]", (_model, hit, frame) => frame.rowMenu.toggle(hit)],
  ["[data-conversation-key]", (model, hit) => model.onOpen(hit.dataset.conversationKey)],
  ["[data-inbox-mark-read]", (model, hit) => hit.getAttribute("aria-disabled") !== "true" && model.onMarkRead?.()],
  ["[data-inbox-clear]", (model) => model.onClear()],
]);

function onPress(frame, event) {
  for (const [selector, act] of ACTIONS) {
    const hit = event.target.closest(selector);
    if (hit) return void act(frame.model, hit, frame);
  }
}

const MENUS = Object.freeze(["rowMenu", "projectMenu"]);
const eachMenu = (frame, act) => MENUS.forEach((name) => frame?.[name][act]());

function mount(list) {
  eachMenu(frames.get(list), "dispose");
  frames.get(list)?.jump.dispose();
  list.innerHTML = FRAME;
  const scroll = list.firstElementChild;
  const frame = { scroll, open: scroll.querySelector(".inbox-open"), anchored: scroll.querySelector(".inbox-anchored"),
    sections: Object.create(null), model: null, nextFoldId: 0 };
  scroll.addEventListener("click", (event) => onPress(frame, event));
  frame.rowMenu = createInboxRowMenu(list.ownerDocument, () => frame.model);
  frame.projectMenu = createInboxProjectMenu(list.ownerDocument);
  for (const name of MENUS) scroll.addEventListener("keydown", frame[name].onKey);
  walkInboxWithArrows(scroll);
  watchTheFoot(frame);
  frame.jump = createInboxJump(list, frame);
  frames.set(list, frame);
  return frame;
}

function mountSection(frame, id, project) {
  const holder = frame.scroll.ownerDocument.createElement("template");
  const foldId = project ? `group-project-${frame.nextFoldId++}` : `group-${id}`;
  holder.innerHTML = sectionHtml(id, foldId, project);
  return holder.content.firstElementChild;
}

function syncSections(frame, ids, metadata) {
  const wanted = new Set(ids);
  for (const [id, section] of Object.entries(frame.sections)) {
    const needsActions = Boolean(metadata?.get(id)?.actions);
    if (wanted.has(id) && needsActions === Boolean(section.querySelector("[data-project-tools]"))) continue;
    section.remove();
    delete frame.sections[id];
  }
  for (const id of ids) frame.sections[id] ||= mountSection(frame, id, metadata?.get(id));
  frame.ids = ids;
}

function say(element, text) {
  if (element.textContent !== text) element.textContent = text;
  element.hidden = !text;
}

const hiddenUnreadText = (count) => (count === 1 ? "1 unread message is not shown" : `${count} unread messages are not shown`);

function paintStatus(frame, { hiddenUnread, notice }) {
  const banner = frame.open.querySelector(".conversation-banner");
  banner.hidden = !hiddenUnread;
  say(banner.firstElementChild, hiddenUnread ? hiddenUnreadText(hiddenUnread) : "");
  say(frame.open.querySelector(".conversation-notice"), notice?.text || "");
}

function paintMarkRead(section, expanded, { count = 0, busy = false } = {}) {
  const button = section.querySelector("[data-inbox-mark-read]");
  button.hidden = !expanded || (!count && !busy);
  button.setAttribute("aria-disabled", String(busy));
  button.setAttribute("aria-busy", String(busy));
  button.title = `Mark ${count} ${count === 1 ? "conversation" : "conversations"} read`;
}

/** The heading's own name says the bubble in words. */
function paintHeadingBubble(heading, alerts) {
  const slot = heading.querySelector(".conversation-heading-bubble");
  const bubble = alerts && bubbleOf(alerts);
  slot.hidden = !bubble;
  if (slot.textContent !== (bubble?.mark || "")) slot.innerHTML = bubble ? bubbleHtml(alerts, { className: "conversation-count" }) : "";
  return bubble ? `, ${bubble.label}` : "";
}

const headingNoun = (rows) => {
  if (rows.some((row) => row.auxiliary)) return rows.length === 1 ? "entry" : "entries";
  return rows.length === 1 ? "conversation" : "conversations";
};

function paintGroupHeading(section, heading, { name, device = "" }, rows, alerts) {
  const label = projectNameText(name, device);
  say(heading.querySelector("b"), name);
  syncDeviceChip(heading, device);
  const dot = heading.querySelector(".conversation-project-unread");
  const unread = dot && heading.getAttribute("aria-expanded") === "false" && rows.some(countsAsUnread);
  if (dot) dot.hidden = !unread;
  const count = rows.length;
  const alertWords = paintHeadingBubble(heading, alerts);
  heading.setAttribute("aria-label", `${label}, ${count} ${headingNoun(rows)}${alertWords}${unread ? ", unread activity" : ""}`);
  section.querySelector("[data-project-tools]")?.setAttribute("aria-label", `Actions for ${label}`);
  say(section.querySelector(".conversation-group-count"), count > 99 ? "99+" : String(count));
}

/** Decorative: the heading's accessible name already says the project. */
function paintProjectTile(section, tile = "") {
  const slot = section.querySelector(".conversation-project-tile");
  if (!slot || paintedTiles.get(slot) === tile) return;
  slot.innerHTML = tile;
  slot.hidden = !tile;
  paintedTiles.set(slot, tile);
}

/** What an empty group says, from what the cache has been told. */
function emptyText(id, { hiddenUnread, unlisted }) {
  if (id === "unread" && hiddenUnread) return "No matches";
  return (unlisted && UNLISTED) || EMPTY[id] || "No conversations";
}

function paintSection(section, model) {
  const id = section.dataset.inboxGroup;
  const rows = model.groups[id];
  section.hidden = HIDDEN_WHEN_EMPTY.has(id) && !rows.length;
  const expanded = model.expanded.has(id);
  const heading = section.querySelector(".conversation-heading");
  heading.setAttribute("aria-expanded", String(expanded));
  const project = model.metadata?.get(id);
  paintGroupHeading(section, heading, project ? { name: project.label, device: project.device } : { name: GROUP_LABELS[id] }, rows, model.headingAlerts?.get(id));
  paintProjectTile(section, project?.tile);
  const fold = section.querySelector(".conversation-fold");
  fold.inert = !expanded;
  fold.setAttribute("aria-hidden", String(!expanded));
  const hint = section.querySelector(".conversation-empty");
  say(hint, emptyText(id, model));
  hint.hidden = Boolean(rows.length);
  const view = { group: id, showProject: !project, optionsFor: model.rowMenu?.optionsFor, activeKey: model.activeKey, now: model.now ?? Date.now() };
  paintRows(section.querySelector(".conversation-rows"), expanded ? rows : [], view, model);
}

function paintRows(container, rows, view, model) {
  const entries = rows.map((row) => ({ row, presentation: row.auxiliary ? null : inboxRowPresentation(row, view) }));
  const painted = patchList(container, entries, {
    keyOf: ({ row }) => row.key,
    signatureOf: ({ presentation }) => presentation ? JSON.stringify(presentation) : Symbol(),
    render: ({ row, presentation }) => presentation ? inboxRowHtml(presentation) : model.renderAuxiliary(row),
  });
  // Report the task's current unread display even when its markup is reused.
  entries.forEach(({ row, presentation }, index) => {
    if (presentation?.kind === "task") model.renderTask(row, () => painted[index]);
  });
}

/** What to do around a paint so that nothing the reader holds is lost. */
function holdView(frame, model, fresh, inline) {
  const moved = fresh || inline ? [] : misplacedGroups(frame, model.expanded);
  if (moved.length) return groupTravel(frame, moved, model.expanded);
  const restorePlace = fresh ? null : holdReaderPlace(frame);
  return () => {
    clearTheFoot(frame);
    restorePlace?.();
  };
}

/** Shut the open row or project menu before its pane hides. */
export const closeInboxRowMenu = (list) => eachMenu(frames.get(list), "close");

export function renderInboxGroups(list, model) {
  const fresh = !frames.get(list)?.scroll.isConnected;
  const frame = fresh ? mount(list) : frames.get(list);
  frame.model = model;
  const restoreFocus = holdInboxFocus(frame.scroll, model.groups);
  const restoreView = holdView(frame, model, fresh, Boolean(model.metadata));
  syncSections(frame, model.metadata ? Object.keys(model.groups) : GROUP_NAMES, model.metadata);
  paintStatus(frame, model);
  placeGroups(frame, model.expanded, Boolean(model.metadata));
  for (const id of frame.ids) paintSection(frame.sections[id], model);
  if (frame.sections.unread) paintMarkRead(frame.sections.unread, model.expanded.has("unread"), model.markRead);
  eachMenu(frame, "settle");
  restoreFocus();
  restoreView();
  frame.jump.sync();
}
