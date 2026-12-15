// Project navigation stays independent. Both rail faces use the same watched
// message totals, including filtered and recently completed conversations.
import { visibleProjectRows } from "./archivedProjectModel.js";
import { inboxConversations, activeConversationKey } from "./inboxConversations.js";
import { createInboxGroups } from "./inboxGroups.js";
import { renderInboxGroups, mountInboxAdd } from "./inboxGroupView.js";
import { publishInboxAttentionCount } from "./inboxAttention.js";
import { projectMenuModel } from "./toolbarModel.js";

// A message time becomes a date at local midnight, including on DST changes.
function nextRedraw(list, now, deadline) {
  if (!list.querySelector("time")) return deadline;
  return Math.min(deadline ?? Infinity, new Date(now).setHours(24, 0, 0, 0));
}

export function createConversationInbox({ redraw, open, create, renderTask }) {
  const grouping = createInboxGroups();
  const expanded = new Set(["unread"]);
  let projectKey = null;
  let kind = null;
  const add = document.querySelector("#inbox-add");
  const menu = add && mountInboxAdd(add, choice => create(choice, projectKey, add.querySelector("button")));

  function onFilter(filter, value) {
    if (filter === "project") projectKey = value;
    else kind = value;
    redraw();
  }

  function onClear() {
    projectKey = null;
    kind = null;
    expanded.add("unread");
    redraw();
  }

  function onToggle(group) {
    if (expanded.has(group)) expanded.delete(group);
    else expanded.add(group);
    redraw();
  }

  function update({ list, visible, feed, route, selectedAgentId, devices, now }) {
    if (add) add.hidden = !visible;
    if (!visible && menu?.isOpen()) menu.closeMenu();
    const projects = projectMenuModel({ projects: feed.projects, devices });
    if (!projects.some(item => item.key === projectKey)) projectKey = null;
    const rows = visibleProjectRows(inboxConversations(feed), feed.projects);
    const names = new Map(projects.filter(item => item.clash).map(item => [item.key, item.deviceName || item.deviceId]));
    for (const row of rows) row.deviceName = names.get(row.projectKey);
    const activeKey = activeConversationKey(rows, route, { selectedAgentId });
    const options = { expanded, projectKey, kind, now, activeKey };
    const result = grouping.project(rows, options);
    if (result.revealUnread) expanded.add("unread");
    publishInboxAttentionCount(result.totalUnread);
    if (visible && list) {
      renderInboxGroups(list, { ...options, ...result, projects, onFilter, onClear, onToggle,
        renderTask, onOpen: key => open(rows.find(row => row.key === key)) });
      return nextRedraw(list, now, result.nextAt);
    }
    return result.nextAt;
  }

  return { update, dispose: () => menu?.closeMenu() };
}
