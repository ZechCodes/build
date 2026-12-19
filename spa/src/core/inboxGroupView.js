// The grouped Inbox owns no connection state. Its frame and its controls stay
// mounted across feed updates, and only the rows in view are patched, so
// folded history stays cheap.
import { ICON_CHEVRON_RIGHT, ICON_FOLDER_PLUS, ICON_MESSAGE_CIRCLE, ICON_PLUS, ICON_SQUARE_CHECK } from "./icons.js";
import { holdInboxFocus, walkInboxWithArrows } from "./inboxGroupFocus.js";
import { GROUP_NAMES } from "./inboxGroups.js";
import { clearTheFoot, groupTravel, holdReaderPlace, misplacedGroups, placeGroups } from "./inboxGroupPlacement.js";
import { ICON_CHECK_CHECK } from "./inboxIcons.js";
import { GROUP_LABELS, inboxRowHtml } from "./inboxRowView.js";
import { patchList } from "./patchList.js";
import { menuButtonMarkup, mountSplitMenu } from "./splitButton.js";
import "../styles/inboxGroups.css";

const EMPTY = Object.freeze({ unread: "You’re all caught up", working: "Nothing working", idle: "Nothing idle",
  done: "Nothing completed in the last 72 hours", closed: "Nothing closed in the last 72 hours" });
const HEADING_TITLE = Object.freeze({ done: "Completed in the last 72 hours", closed: "Closed in the last 72 hours" });
// The label is bare text: a group's direct `button span` is always a count.
const MARK_READ = `<button type="button" class="conversation-mark-read" data-inbox-mark-read hidden>
    ${ICON_CHECK_CHECK}Mark all read</button>`;
const frames = new WeakMap(); // #inbox-list -> its mounted frame

const CREATE_ACTIONS = [
  { id: "agent", label: "New Agent", icon: ICON_MESSAGE_CIRCLE },
  { id: "task", label: "New Task", icon: ICON_SQUARE_CHECK },
  { id: "project", label: "New Project", icon: ICON_FOLDER_PLUS },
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
    option.querySelector("svg").setAttribute("aria-hidden", "true");
  }
  const menu = host.querySelector(".splitmenu");
  // The fourth action can arrive from a cache paint while the menu is open.
  const placement = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    placeCreateMenu(menu, host.closest("#inbox-rail"));
  }) : null;
  return mountSplitMenu(host, {
    onChoose,
    liftFromScroller: false,
    onOpenChange(open) {
      if (open) {
        placement?.observe(menu);
        const rail = host.closest("#inbox-rail");
        if (rail) placement?.observe(rail);
      } else placement?.disconnect();
    },
  });
}

const sectionHtml = (id) => `<section data-inbox-group="${id}">
  <button type="button" class="conversation-heading" aria-controls="group-${id}"${HEADING_TITLE[id] ? ` title="${HEADING_TITLE[id]}"` : ""}>
    ${ICON_CHEVRON_RIGHT}<b>${GROUP_LABELS[id]}</b><span></span>
  </button>${id === "unread" ? MARK_READ : ""}
  <div class="conversation-fold" id="group-${id}">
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
  [".conversation-row", (model, hit) => model.onOpen(hit.dataset.key)],
  ["[data-inbox-mark-read]", (model, hit) => hit.getAttribute("aria-disabled") !== "true" && model.onMarkRead?.()],
  ["[data-inbox-clear]", (model) => model.onClear()],
]);

function onPress(frame, event) {
  for (const [selector, act] of ACTIONS) {
    const hit = event.target.closest(selector);
    if (hit) return void act(frame.model, hit);
  }
}

function mount(list) {
  list.innerHTML = FRAME;
  const scroll = list.firstElementChild;
  const holder = list.ownerDocument.createElement("template");
  holder.innerHTML = GROUP_NAMES.map(sectionHtml).join("");
  const sections = Object.fromEntries([...holder.content.children].map((section) => [section.dataset.inboxGroup, section]));
  const frame = { scroll, open: scroll.querySelector(".inbox-open"), anchored: scroll.querySelector(".inbox-anchored"),
    sections, model: null };
  scroll.addEventListener("click", (event) => onPress(frame, event));
  walkInboxWithArrows(scroll);
  frames.set(list, frame);
  return frame;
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

function paintSection(section, model) {
  const id = section.dataset.inboxGroup;
  const rows = model.groups[id];
  section.hidden = id === "closed" && !rows.length;
  const expanded = model.expanded.has(id);
  const heading = section.querySelector(".conversation-heading");
  heading.setAttribute("aria-expanded", String(expanded));
  say(heading.querySelector("span"), String(rows.length));
  const fold = section.querySelector(".conversation-fold");
  fold.inert = !expanded;
  fold.setAttribute("aria-hidden", String(!expanded));
  const hint = section.querySelector(".conversation-empty");
  say(hint, id === "unread" && model.hiddenUnread ? "No matches" : EMPTY[id]);
  hint.hidden = Boolean(rows.length);
  const view = { group: id, activeKey: model.activeKey, now: model.now ?? Date.now() };
  patchList(section.querySelector(".conversation-rows"), expanded ? rows : [], {
    keyOf: (row) => row.key,
    render: (row) => {
      const render = () => inboxRowHtml(row, view);
      return row.kind === "task" ? model.renderTask(row, render) : render();
    },
  });
}

/** What to do around a paint so that nothing the reader holds is lost. */
function holdView(frame, model, fresh) {
  const moved = fresh ? [] : misplacedGroups(frame, model.expanded);
  if (moved.length) return groupTravel(frame, moved, model.expanded);
  const restorePlace = fresh ? null : holdReaderPlace(frame);
  return () => {
    clearTheFoot(frame);
    restorePlace?.();
  };
}

export function renderInboxGroups(list, model) {
  const fresh = !frames.get(list)?.scroll.isConnected;
  const frame = fresh ? mount(list) : frames.get(list);
  frame.model = model;
  const restoreFocus = holdInboxFocus(frame.scroll, model.groups);
  const restoreView = holdView(frame, model, fresh);
  paintStatus(frame, model);
  placeGroups(frame, model.expanded);
  for (const id of GROUP_NAMES) paintSection(frame.sections[id], model);
  paintMarkRead(frame.sections.unread, model.expanded.has("unread"), model.markRead);
  restoreFocus();
  restoreView();
}
