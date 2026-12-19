// The global Inbox (#1666): every watched conversation and task, grouped,
// under one header. Project navigation stays independent; both rail faces use
// the same watched message totals for unfinished conversations, including
// the rows a filter hides.
import { visibleProjectRows } from "./archivedProjectModel.js";
import { publishInboxAttentionCount } from "./inboxAttention.js";
import { inboxConversations, activeConversationKey } from "./inboxConversations.js";
import { activeFilterCount, deviceChoices, keptFilters, noFilters, withFilter } from "./inboxFilters.js";
import { createInboxGroups } from "./inboxGroups.js";
import { renderInboxGroups } from "./inboxGroupView.js";
import { createInboxHeader } from "./inboxHeader.js";
import { bulkReadMessage, cachedReadSources, createInboxMarkAllRead } from "./inboxMarkAllRead.js";
import { isBulkReadTarget } from "./inboxReadBounds.js";
import { inboxClock } from "./inboxRelativeTime.js";
import { projectMenuModel } from "./toolbarModel.js";

const NOTICE_MS = 6000;

const earliest = (times) => {
  const due = times.filter(Number.isFinite);
  return due.length ? Math.min(...due) : null;
};

/** The rows of the feed, each saying its device where project names clash. */
function namedRows(feed, projects) {
  const rows = visibleProjectRows(inboxConversations(feed), feed.projects);
  const names = new Map(projects.filter((item) => item.clash).map((item) => [item.key, item.deviceName || item.deviceId]));
  for (const row of rows) row.deviceName = names.get(row.projectKey);
  return rows;
}

/** When the rows on screen next read differently: a clock, a hold or a notice. */
function nextChange(result, expanded, now, notice) {
  const shown = Object.keys(result.groups).filter((id) => expanded.has(id)).flatMap((id) => result.groups[id]);
  const clocks = shown.map((row) => inboxClock(row.lastMessageMs, now)?.nextAt);
  return earliest([result.nextAt, notice?.until, ...clocks]);
}

/**
 * `open(row)` shows a conversation; `create(choice, projectKey, anchor)` opens
 * an editor; `jump(anchor)` opens the shell's jump menu. A shell that owns the
 * device filter passes `onDeviceFilter` and hands the chosen device back on
 * every `update`; without it the Inbox keeps the choice itself.
 * `refreshTaskDetail(row)` may warm a task whose read bound the cache has not
 * proven; `readPass` replaces the Mark all read pass whole.
 */
export function createConversationInbox({ redraw, open, create, renderTask, jump = null, onDeviceFilter = null,
  refreshTaskDetail, readPass = null }) {
  const grouping = createInboxGroups();
  const expanded = new Set(["unread"]);
  const bulk = readPass || createInboxMarkAllRead({ io: cachedReadSources({ refreshTask: refreshTaskDetail }) });
  let filters = noFilters();
  let notice = null;
  let targets = [];
  let face = "inbox";

  // Keep the same filter object on cache repaints. A response belongs
  // only to the selection that started the read.
  function setFilters(next) {
    if (Object.keys(filters).every(key => filters[key] === next[key])) return;
    filters = next;
    notice = null;
  }

  function refilter(next) {
    setFilters(next);
    redraw();
  }

  function onFilter(control, value) {
    if (control === "device") onDeviceFilter?.(value);
    refilter(withFilter(filters, control, value));
  }

  function onReset() {
    if (filters.deviceId != null) onDeviceFilter?.(null);
    refilter({ ...noFilters(), kind: face === "projects" ? filters.kind : null });
  }

  const header = createInboxHeader({ host: document.querySelector("#inbox-header"), jump, onFilter, onReset,
    create: (choice, anchor) => create(choice, filters.projectKey, anchor) });

  function onClear() {
    expanded.add("unread");
    onReset();
    header.focusFilter();
  }

  function onToggle(group) {
    if (expanded.has(group)) expanded.delete(group);
    else expanded.add(group);
    redraw();
  }

  /** The rows are frozen by the click; nothing that arrives later is read. */
  async function onMarkRead() {
    const selection = filters;
    const pass = bulk.run(targets);
    notice = null;
    redraw();
    const outcome = await pass;
    if (!outcome) return;
    if (selection !== filters) return redraw();
    const message = bulkReadMessage(outcome);
    notice = { ...message, until: message.retry ? null : Date.now() + NOTICE_MS };
    redraw();
  }

  /** A shell that owns the device choice is believed over the popover. */
  function settleFilters(shell, projects) {
    const device = onDeviceFilter ? { deviceId: shell.deviceFilter ?? null } : null;
    setFilters(keptFilters({ ...filters, ...device }, projects));
    if (Number.isFinite(notice?.until) && notice.until <= (shell.now ?? Date.now())) notice = null;
  }

  function update({ list, visible, feed, devices, route, selectedAgentId, paintProjects, workspace, ...shell }) {
    face = paintProjects ? "projects" : "inbox";
    const projects = projectMenuModel({ projects: feed.projects, devices });
    settleFilters(shell, projects);
    const rows = namedRows(feed, projects);
    const activeKey = "activeKey" in shell ? shell.activeKey : activeConversationKey(rows, route, { selectedAgentId });
    const options = { expanded, ...filters, now: shell.now, activeKey };
    const result = grouping.project(rows, options);
    if (result.revealUnread) expanded.add("unread");
    publishInboxAttentionCount(result.totalUnread);
    const shownFilters = paintProjects ? { ...filters, kind: null } : filters;
    const matchCount = paintProjects ? paintProjects(filters.projectKey) : result.matchCount;
    header.paint({ list, visible: Boolean(paintProjects) || visible, face, workspace, activeCount: activeFilterCount(shownFilters),
      menu: { devices: deviceChoices(projects, devices, filters.deviceId), projects, filters: shownFilters, matchCount } });
    if (!visible || !list) return result.nextAt;
    targets = Object.values(result.groups).flat().filter(isBulkReadTarget);
    bulk.prepare(targets);
    renderInboxGroups(list, { ...options, ...result, notice, onClear, onToggle, onMarkRead, renderTask,
      markRead: { count: targets.length, busy: bulk.isRunning() },
      onOpen: (key) => open(rows.find((row) => row.key === key)) });
    return nextChange(result, expanded, shell.now ?? Date.now(), notice);
  }

  return { update, closeMenus: header.closeMenus, dispose: header.closeMenus };
}
