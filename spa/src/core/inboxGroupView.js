// The grouped Inbox owns no connection state. Its frame and its controls stay
// mounted across feed updates, and only the rows in view are patched, so
// folded history stays cheap.
import { ICON_AGENT, ICON_CHEVRON_RIGHT, ICON_PLUS, ICON_PROJECT, ICON_TASK } from "./icons.js";
import { paintBubble } from "./attentionBubble.js";
import { openOnHover } from "./hoverOpen.js";
import { holdInboxFocus, walkInboxWithArrows } from "./inboxGroupFocus.js";
import { GROUP_NAMES } from "./inboxGroups.js";
import { clearTheFoot, groupTravel, holdReaderPlace, misplacedGroups, placeGroups, watchTheFoot } from "./inboxGroupPlacement.js";
import { ICON_CHECK_CHECK } from "./inboxIcons.js";
import { createInboxJump } from "./inboxJump.js";
import { stripHtml } from "./inboxRowActionStrip.js";
import { createInboxRowReveal } from "./inboxRowReveal.js";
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

const PROJECT_ACTIONS = Object.freeze([
  { id: "agent", icon: newIcon(ICON_AGENT), tip: "New agent", label: (name) => `New agent in ${name}` },
  { id: "open", icon: ICON_PROJECT, tip: "Open project", label: (name) => `Open project ${name}` },
]);

/** A project's own buttons act at once: no list, no question. */
const projectStrip = (name) => stripHtml(name, PROJECT_ACTIONS.map(({ id, icon, tip, label }) => `<button type="button" class="row-action"
    data-project-action="${id}" aria-label="${esc(label(name))}" title="${tip}">${icon}</button>`).join(""));

const HEADING_BUBBLE = '<span class="conversation-heading-bubble" aria-hidden="true" hidden><attention-pill hidden></attention-pill></span>';
const GROUP_COUNT = '<span class="conversation-group-count" aria-hidden="true"></span>';

const sectionHtml = (id, foldId, project) => `<section data-inbox-group="${esc(id)}"${project ? " data-inbox-project" : ""}>
  <button type="button" class="conversation-heading" aria-controls="${foldId}"${HEADING_TITLE[id] ? ` title="${HEADING_TITLE[id]}"` : ""}>
    <span class="conversation-heading-label"><b></b>${project ? deviceChipHtml() : ""}${ICON_CHEVRON_RIGHT}${project ? GROUP_COUNT : ""}${HEADING_BUBBLE}</span>
  </button>${id === "unread" ? MARK_READ : ""}${project?.actions ? projectStrip(projectNameText(project.label, project.device)) : ""}
  ${project ? "" : GROUP_COUNT}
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

function pressProjectAction(model, hit, frame) {
  const { projectKey } = model.metadata.get(hit.closest("[data-inbox-group]").dataset.inboxGroup);
  frame.reveal.used();
  model.projectActions[hit.dataset.projectAction](projectKey, hit);
}

/** One listener serves every paint: it reads the model of the moment. */
const ACTIONS = Object.freeze([
  [".conversation-heading", (model, hit) => model.onToggle(hit.closest("[data-inbox-group]").dataset.inboxGroup)],
  ["[data-project-action]", pressProjectAction],
  ["[data-row-action]", (_model, hit, frame) => frame.reveal.press(hit)],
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

function mount(list) {
  frames.get(list)?.reveal.dispose();
  frames.get(list)?.jump.dispose();
  list.innerHTML = FRAME;
  const scroll = list.firstElementChild;
  const frame = { scroll, open: scroll.querySelector(".inbox-open"), anchored: scroll.querySelector(".inbox-anchored"),
    sections: Object.create(null), model: null, nextFoldId: 0 };
  scroll.addEventListener("click", (event) => onPress(frame, event));
  frame.reveal = createInboxRowReveal(scroll, { modelOf: () => frame.model,
    repaintAround: (host) => paintSection(host.closest("[data-inbox-group]"), frame) });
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
    if (wanted.has(id) && needsActions === Boolean(section.querySelector(":scope > [data-row-actions]"))) continue;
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

/** The count at a heading's end. Returned in words, for the heading's own name. */
function paintGroupCount(section, { length }) {
  say(section.querySelector(".conversation-group-count"), length > 99 ? "99+" : String(length));
  return `, ${length} ${length === 1 ? "conversation" : "conversations"}`;
}

/** The heading's own name says the bubble in words. */
function paintHeadingBubble(heading, alerts) {
  const slot = heading.querySelector(".conversation-heading-bubble");
  const key = `heading:${heading.getAttribute("aria-expanded")}:${heading.closest("[data-inbox-group]").dataset.inboxGroup}`;
  const bubble = paintBubble(slot.firstElementChild, alerts || {}, { className: "conversation-count", key });
  if (slot.hidden !== !bubble) slot.hidden = !bubble;
  return bubble ? `, ${bubble.label}` : "";
}

function paintStatusHeading(section, heading, name, rows, alerts) {
  say(heading.querySelector("b"), name);
  heading.setAttribute("aria-label", `${name}${paintGroupCount(section, rows)}${paintHeadingBubble(heading, alerts)}`);
}

/** A project's bubble stands in its count's place (#647). */
function paintProjectHeading(section, heading, { label, device }, rows, alerts) {
  const name = projectNameText(label, device);
  say(heading.querySelector("b"), label);
  syncDeviceChip(heading, device);
  const counted = paintGroupCount(section, rows);
  const bubble = paintHeadingBubble(heading, alerts);
  heading.querySelector(".conversation-group-count").hidden = Boolean(bubble);
  heading.setAttribute("aria-label", `${name}${counted}${bubble}`);
  const strip = section.querySelector(":scope > [data-row-actions]");
  if (!strip) return;
  strip.setAttribute("aria-label", `Actions for ${name}`);
  PROJECT_ACTIONS.forEach((action, index) => strip.children[index].setAttribute("aria-label", action.label(name)));
}

/** What an empty group says, from what the cache has been told. */
function emptyText(id, { hiddenUnread, unlisted }) {
  if (id === "unread" && hiddenUnread) return "No matches";
  return (unlisted && UNLISTED) || EMPTY[id] || "No conversations";
}

function paintSection(section, { model, reveal }) {
  const id = section.dataset.inboxGroup;
  const rows = model.groups[id];
  section.hidden = HIDDEN_WHEN_EMPTY.has(id) && !rows.length;
  const expanded = model.expanded.has(id);
  const heading = section.querySelector(".conversation-heading");
  heading.setAttribute("aria-expanded", String(expanded));
  const project = model.metadata?.get(id);
  const alerts = model.headingAlerts?.get(id);
  if (project) paintProjectHeading(section, heading, project, rows, alerts);
  else paintStatusHeading(section, heading, GROUP_LABELS[id], rows, alerts);
  const fold = section.querySelector(".conversation-fold");
  fold.inert = !expanded;
  fold.setAttribute("aria-hidden", String(!expanded));
  const hint = section.querySelector(".conversation-empty");
  say(hint, emptyText(id, model));
  hint.hidden = Boolean(rows.length);
  const view = { group: id, showProject: !project, optionsFor: model.rowActions?.optionsFor, askingOf: reveal.askingOf, activeKey: model.activeKey, now: model.now ?? Date.now() };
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

/** Put away the row buttons, their list and their question before the pane hides. */
export const closeInboxRowActions = (list) => frames.get(list)?.reveal.close();

/** The key of the row whose buttons the reader has open, which a paint must not take away. */
export const engagedInboxRow = (list) => frames.get(list)?.reveal.engagedRow() ?? null;

export function renderInboxGroups(list, model) {
  const fresh = !frames.get(list)?.scroll.isConnected;
  const frame = fresh ? mount(list) : frames.get(list);
  frame.model = model;
  frame.reveal.beforePaint();
  const restoreFocus = holdInboxFocus(frame.scroll, model.groups);
  const restoreView = holdView(frame, model, fresh, Boolean(model.metadata));
  syncSections(frame, model.metadata ? Object.keys(model.groups) : GROUP_NAMES, model.metadata);
  paintStatus(frame, model);
  placeGroups(frame, model.expanded, Boolean(model.metadata));
  for (const id of frame.ids) paintSection(frame.sections[id], frame);
  if (frame.sections.unread) paintMarkRead(frame.sections.unread, model.expanded.has("unread"), model.markRead);
  restoreFocus();
  restoreView();
  frame.reveal.settle();
  frame.jump.sync();
}
