// The global Inbox (#1666): every watched conversation and task, grouped,
// under one header. Both grouping modes use
// the same watched message totals for unfinished conversations, including
// the rows a filter hides.
import { appIconCount, paintAppIcon } from "./appIconBadge.js";
import { visibleProjectRows } from "./archivedProjectModel.js";
import { alertsAt, alertsAtPlaces, alertsOnDevices, hasAlerts } from "./attentionBubble.js";
import { rowIdentityBadgeHtml } from "./environmentIdentity.js";
import { publishInboxAttentionCount, publishUnreadConversations } from "./inboxAttention.js";
import { inboxConversations, activeConversationKey } from "./inboxConversations.js";
import { accepts, activeFilterCount, deviceChoices, keptFilters, noFilters, onlyChosen, sameFilters, withFilter } from "./inboxFilters.js";
import { createInboxGroups, projectInboxGroups } from "./inboxGroups.js";
import { closeInboxRowMenu, renderInboxGroups } from "./inboxGroupView.js";
import { createInboxHeader } from "./inboxHeader.js";
import { bulkReadMessage, cachedReadSources, createInboxMarkAllRead } from "./inboxMarkAllRead.js";
import { isBulkReadTarget } from "./inboxReadBounds.js";
import { projectMenuModel } from "./toolbarModel.js";

const NOTICE_MS = 6000;

const earliest = (times) => {
  const due = times.filter(Number.isFinite);
  return due.length ? Math.min(...due) : null;
};

/** The place whose alerts a row shows. */
const alertPlace = (row) => row.kind === "task"
  ? { deviceId: row.deviceId, kind: "task", id: row.taskId }
  : { deviceId: row.deviceId, kind: "agent", id: row.agentId };

function rowAlerts(row) {
  const { deviceId, kind, id } = alertPlace(row);
  return alertsAt(deviceId, kind, id);
}

/** The rows of the feed with their open alerts, each saying the device its project is followed by. */
function namedRows(feed, projects) {
  const rows = visibleProjectRows(inboxConversations(feed), feed.projects);
  const names = new Map(projects.map((item) => [item.key, item.shownDevice]));
  for (const row of rows) {
    row.deviceName = names.get(row.projectKey);
    row.alerts = rowAlerts(row);
  }
  return rows;
}

/** Whether the cache holds no list from any device the filter leaves. An empty
 *  group then says nothing about what those devices hold. */
function nothingListed(feed, devices, deviceIds) {
  if (!feed.devices) return false;
  const chosen = devices.filter((device) => accepts(deviceIds, device.id));
  return chosen.length > 0 && !chosen.some((device) => feed.devices[device.id]?.boardListed);
}

/** When the rows on screen next read differently: a hold or a notice. Rows
 *  say no time of their own (#201), so no clock asks for a redraw. */
function nextChange(result, notice) {
  return earliest([result.nextAt, notice?.until]);
}

/**
 * `open(row)` shows a conversation; `create(choice, projectKey, anchor)` opens
 * an editor; `mountSearch(button)` gives the shell's search panel. A shell that owns the
 * device filter passes `onDeviceFilter` and hands the chosen devices back on
 * every `update`; without it the Inbox keeps the choice itself.
 * `refreshTaskDetail(row)` may warm a task whose read bound the cache has not
 * proven; `readPass` replaces the Mark all read pass whole. `rowActions` is
 * what the rows' menus offer and do (core/inboxRowActions.js).
 */
export function createConversationInbox({ redraw, open, create, renderTask, mountSearch = null, onDeviceFilter = null,
  refreshTaskDetail, readPass = null, onGrouping, onProjectToggle, rowActions = null }) {
  const grouping = createInboxGroups();
  const expanded = new Set(["unread"]);
  const bulk = readPass || createInboxMarkAllRead({ io: cachedReadSources({ refreshTask: refreshTaskDetail }) });
  let filters = noFilters();
  let notice = null;
  let targets = [];
  let face = "inbox";
  let shownList = null;

  // Keep the same filter object on cache repaints. A response belongs
  // only to the selection that started the read.
  function setFilters(next) {
    if (sameFilters(filters, next)) return;
    filters = next;
    notice = null;
  }

  function refilter(next) {
    setFilters(next);
    redraw();
  }

  function onFilter(control, chosen) {
    if (control === "device") onDeviceFilter?.(chosen);
    refilter(withFilter(filters, control, chosen));
  }

  function onReset() {
    if (filters.deviceIds.length) onDeviceFilter?.([]);
    refilter(noFilters());
  }

  const header = createInboxHeader({ host: document.querySelector("#inbox-header"), mountSearch, onFilter, onReset, onGrouping,
    create: (choice, anchor) => create(choice, onlyChosen(filters.projectKeys), anchor) });

  function onClear() {
    expanded.add("unread");
    onReset();
    header.focusFilter();
  }

  function onToggle(group) {
    if (face === "projects") return onProjectToggle(group.slice("project:".length));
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

  /** A shell that owns the device choice is believed over the panel. */
  function settleFilters(shell, projects) {
    const device = onDeviceFilter ? { deviceIds: shell.deviceFilter ?? [] } : null;
    setFilters(keptFilters({ ...filters, ...device }, projects));
    if (Number.isFinite(notice?.until) && notice.until <= (shell.now ?? Date.now())) notice = null;
  }

  /** The menu of the row a button names, while that row is still listed. */
  const rowMenuFor = (openRows) => ({
    optionsFor: (key, now) => (openRows.has(key) ? rowActions.optionsFor(openRows.get(key), now) : []),
    onChoose: (key, action) => openRows.has(key) && rowActions.act(openRows.get(key), action),
  });

  function drawGroups(list, options, result, metadata, openRows) {
    targets = Object.values(result.groups).flat().filter(isBulkReadTarget);
    bulk.prepare(targets);
    renderInboxGroups(list, { ...options, ...result, metadata, notice, onClear, onToggle, onMarkRead, renderTask,
      rowMenu: rowActions && rowMenuFor(openRows), markRead: { count: targets.length, busy: bulk.isRunning() },
      onOpen: (key) => open(openRows.get(key)) });
    return nextChange(result, notice);
  }

  function update({ list, visible = true, feed, devices, route, selectedAgentId, workspace, ...shell }) {
    face = shell.face || "inbox";
    shownList = list;
    const projects = projectMenuModel({ projects: feed.projects, devices });
    settleFilters(shell, projects);
    const rows = namedRows(feed, projects);
    const activeKey = "activeKey" in shell ? shell.activeKey : activeConversationKey(rows, route, { selectedAgentId });
    const options = { expanded, ...filters, now: shell.now ?? Date.now(), activeKey,
      unlisted: nothingListed(feed, devices, filters.deviceIds) };
    const status = grouping.project(rows, options);
    const projection = face === "projects"
      ? projectProjection(status, feed.projects, projects, shell, options)
      : { result: status, options, headingAlerts: foldedAlerts(status.groups, expanded) };
    const { result, metadata, headingAlerts } = projection;
    if (result.revealUnread) expanded.add("unread");
    const deviceIds = devices.map((device) => device.id);
    const everyAlert = alertsOnDevices(deviceIds);
    paintAppIcon(appIconCount({ rows, deviceIds, totalUnread: result.totalUnread }));
    publishInboxAttentionCount(result.totalUnread, everyAlert);
    publishUnreadConversations(result.unreadConversations, everyAlert);
    header.paint({ list, visible, face, workspace, activeCount: activeFilterCount(filters),
      menu: { devices: deviceChoices(projects, devices, filters.deviceIds), projects, filters, matchCount: result.matchCount } });
    if (!visible || !list) return result.nextAt;
    const openRows = new Map(Object.values(result.groups).flat().map(row => [row.key, row]));
    return drawGroups(list, { ...projection.options, headingAlerts }, result, metadata, openRows);
  }

  function closeMenus() {
    header.closeMenus();
    closeInboxRowMenu(shownList);
  }

  return { update, closeMenus, dispose: closeMenus };
}

/** A folded status group shows what its rows would (#422). */
const foldedAlerts = (groups, expanded) => new Map(Object.entries(groups)
  .filter(([id]) => !expanded.has(id)).map(([id, rows]) => [id, alertsAtPlaces(rows.map(alertPlace))]));

/** Whether the project's heading says an alert that no row listed in it does (#541). */
function alertsBeyondRows(all, rows) {
  if (!hasAlerts(all)) return false;
  const listed = alertsAtPlaces(rows.map(alertPlace));
  return all.asks > listed.asks || all.updates > listed.updates;
}

/** A project's heading counts everything in it, listed here or not. */
const projectAlerts = (projects) => new Map(projects.map((project) =>
  [`project:${project.projectKey}`, alertsAt(project.deviceId, "project", project.id)]));

const projectGroupLabel = (project, rows) => project?.name || rows[0]?.project || "Unassigned";

/** The project header's own tile, from the cached row that carries its environment. */
const projectTile = (row, project) => (row && project ? rowIdentityBadgeHtml({ ...row, name: project.name }, "project") : "");

function projectProjection(status, catalog, projects, shell, options) {
  const listed = catalog.filter(project => project.archived_at == null);
  const result = projectInboxGroups(status, listed, options);
  const names = new Map(projects.map(project => [project.key, project]));
  const cached = new Map(listed.map(project => [project.projectKey, project]));
  const metadata = new Map();
  const headingAlerts = projectAlerts(listed);
  const expanded = new Set();
  for (const [id, groupRows] of Object.entries(result.groups)) {
    const projectKey = id.slice("project:".length);
    const project = names.get(projectKey);
    const label = projectGroupLabel(project, groupRows);
    metadata.set(id, { projectKey, label, device: project?.shownDevice || "", tile: projectTile(cached.get(projectKey), project), actions: Boolean(project),
      headingCounts: alertsBeyondRows(headingAlerts.get(id), groupRows) });
    if (!shell.folds?.get(projectKey)) expanded.add(id);
  }
  return { result, metadata, headingAlerts, options: { ...options, expanded } };
}
