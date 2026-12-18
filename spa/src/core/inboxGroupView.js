// The grouped Inbox owns no connection state. Keep controls mounted across feed
// updates, and patch only visible rows so folded history stays cheap.
import { harnessIconHtml } from "./harnessIcon.js";
import { ICON_CHEVRON_RIGHT, ICON_MESSAGE_CIRCLE, ICON_PLUS, ICON_SQUARE_CHECK } from "./icons.js";
import { patchList } from "./patchList.js";
import { menuButtonMarkup, mountSplitMenu } from "./splitButton.js";
import { esc } from "./text.js";
import "../styles/inboxGroups.css";

const labels = { unread: "Unread", working: "Working", idle: "Idle", done: "Done", closed: "Closed" };
const empty = { unread: "You’re all caught up", working: "Nothing working", idle: "Nothing idle",
  done: "Nothing completed in the last 72 hours", closed: "Nothing closed in the last 72 hours" };

export function mountInboxAdd(host, onChoose) {
  host.innerHTML = menuButtonMarkup("", [
    { id: "agent", label: "New Agent" }, { id: "task", label: "New Task" },
  ], { title: "New agent or task", iconHtml: ICON_PLUS });
  for (const option of host.querySelectorAll("[data-action]")) {
    option.dataset.inboxCreate = option.dataset.action;
    option.insertAdjacentHTML("afterbegin", option.dataset.action === "agent" ? ICON_MESSAGE_CIRCLE : ICON_SQUARE_CHECK);
  }
  return mountSplitMenu(host, { onChoose, liftFromScroller: false });
}

const section = ([id, label]) => `<section data-inbox-group="${id}">
  <button type="button" class="conversation-heading" aria-controls="group-${id}">
    ${ICON_CHEVRON_RIGHT}${label}${id === "done" || id === "closed" ? "<small>72h</small>" : ""}<span></span>
  </button>
  <div class="conversation-fold" id="group-${id}"><div>
    <div class="conversation-rows"></div>
    <p class="conversation-empty"></p>
  </div></div>
</section>`;

function frame(list) {
  list.innerHTML = `<div class="conversation-filters">
    <select data-inbox-filter="project" aria-label="Filter by project"></select>
    <select data-inbox-filter="kind" aria-label="Filter by type">
      <option value="">All types</option><option value="chat">Chats</option><option value="task">Tasks</option>
    </select>
  </div>
  <div class="conversation-banner" hidden><div role="status"></div>
    <button type="button" data-inbox-clear>Clear Filters</button>
  </div>
  ${Object.entries(labels).map(section).join("")}`;
}

function paintFilters(list, { projects, projectKey, kind, hiddenUnread, onFilter, onClear }) {
  const project = list.querySelector('[data-inbox-filter="project"]');
  const choices = [new Option("All projects", ""), ...projects.map(item =>
    new Option(item.clash ? `${item.name} · ${item.deviceName || item.deviceId}` : item.name, item.key))];
  const same = choices.length === project.length && choices.every((option, index) =>
    option.value === project[index].value && option.text === project[index].text);
  if (!same) project.replaceChildren(...choices);
  project.value = projectKey || "";
  list.querySelector('[data-inbox-filter="kind"]').value = kind || "";
  for (const select of list.querySelectorAll("[data-inbox-filter]")) {
    select.classList.toggle("filtered", Boolean(select.value));
    select.onchange = () => onFilter(select.dataset.inboxFilter, select.value || null);
  }
  paintBanner(list, hiddenUnread, projectKey || kind);
  list.querySelector("[data-inbox-clear]").onclick = () => { onClear(); project.focus(); };
}

function paintBanner(list, hiddenUnread, filtered) {
  const banner = list.querySelector(".conversation-banner");
  banner.hidden = !hiddenUnread && !filtered;
  const message = hiddenUnread === 1 ? "1 unread message is not shown" : `${hiddenUnread} unread messages are not shown`;
  const status = banner.firstElementChild;
  status.hidden = !hiddenUnread;
  const text = hiddenUnread ? message : "";
  if (status.textContent !== text) status.textContent = text;
}

const shortTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function timeLabel(ms, today) {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const format = date.toDateString() === today ? shortTime : shortDate;
  return `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString())}">${esc(format.format(date))}</time>`;
}

function rowContext(row, group, status) {
  const held = row.unreadCount === 0 && status !== labels[group];
  const agent = row.name === row.agentName ? null : row.agentName;
  return [held && status, row.project, row.deviceName, agent, row.detail || row.facts].filter(Boolean).join(" · ");
}

function rowHtml(row, current, group, today) {
  const task = row.kind === "task";
  const icon = task ? ICON_SQUARE_CHECK : harnessIconHtml(row.provider);
  const status = row.closed ? "Closed" : row.done ? "Done" : row.working ? "Working" : "Idle";
  const context = rowContext(row, group, status);
  const badge = row.unreadCount > 0 ? `<span class="conversation-count" role="img" aria-label="${row.unreadCount} unread">${row.unreadCount}</span>` : "";
  return `<div class="conversation-row" data-kind="${row.kind}">
    <button type="button" ${current ? 'aria-current="page"' : ""} title="${esc(row.name)} · ${esc(context)}">
      <span class="conversation-icon" role="img" aria-label="${task ? "Task" : "Chat"}, ${status}">${icon}</span>
      <span class="conversation-name">${esc(row.name)}</span>${timeLabel(row.lastMessageMs, today)}
      <span class="conversation-context">${esc(context)}</span>${badge}
    </button></div>`;
}

function paintSection(host, model, today) {
  const id = host.dataset.inboxGroup;
  const rows = model.groups[id];
  host.hidden = id === "closed" && !rows.length;
  const expanded = model.expanded.has(id);
  const button = host.querySelector(".conversation-heading");
  button.setAttribute("aria-expanded", String(expanded));
  button.querySelector("span").textContent = rows.length;
  button.onclick = () => model.onToggle(id);
  const fold = host.querySelector(".conversation-fold");
  fold.inert = !expanded;
  fold.setAttribute("aria-hidden", String(!expanded));
  const hint = host.querySelector(".conversation-empty");
  hint.hidden = Boolean(rows.length);
  hint.textContent = id === "unread" && model.hiddenUnread ? "No matches" : empty[id];
  const container = host.querySelector(".conversation-rows");
  patchList(container, expanded ? rows : [], {
    keyOf: row => row.key,
    render: row => {
      const render = () => rowHtml(row, row.key === model.activeKey, id, today);
      return row.kind === "task" ? model.renderTask(row, render) : render();
    },
  });
  container.onclick = event => {
    const row = event.target.closest(".conversation-row");
    if (row) model.onOpen(row.dataset.key);
  };
}

// A group change replaces the row even when its key is unchanged. Follow it
// to its new button, or to the disclosure that now contains it.
function preserveConversationFocus(list, groups) {
  const focused = list.querySelector(".conversation-row button:focus");
  if (!focused) return () => {};
  const key = focused.closest(".conversation-row").dataset.key;
  const previous = focused.closest("[data-inbox-group]").dataset.inboxGroup;
  return () => {
    if (document.activeElement === focused) return;
    const row = [...list.querySelectorAll(".conversation-row")].find(node => node.dataset.key === key);
    const group = Object.keys(groups).find(id => groups[id].some(item => item.key === key)) || previous;
    const button = row?.querySelector("button") || list.querySelector(`[data-inbox-group="${group}"] .conversation-heading`);
    button?.focus({ preventScroll: true });
  };
}

export function renderInboxGroups(list, model) {
  if (!list.querySelector(".conversation-filters")) frame(list);
  paintFilters(list, model);
  const restoreFocus = preserveConversationFocus(list, model.groups);
  const today = new Date(model.now ?? Date.now()).toDateString();
  for (const host of list.querySelectorAll("[data-inbox-group]")) paintSection(host, model, today);
  restoreFocus();
}
