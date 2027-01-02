// The Agents menu's markup: its frame, and its rows as `patchList` entries.
// core/agentMenuModel.js decides what is listed and in what order;
// core/toolbar.js mounts the menu and answers it.

import { alertsAt, bubbleOf } from "./attentionBubble.js";
import { fieldTraits } from "./fieldTraits.js";
import { ICON_AGENT, ICON_CHECK, ICON_CHEVRON_LEFT, ICON_CHEVRON_RIGHT, ICON_MANAGE_WORKSPACES, ICON_PLUS, ICON_SEARCH, ICON_WORKSPACE } from "./icons.js";
import { agentIconHtml } from "./harnessIcon.js";
import { newIcon } from "./newIcon.js";
import { projectNameText } from "./projectDevice.js";
import { hashFromRoute } from "./router.js";
import { esc } from "./text.js";
import { unreadBadgeHtml } from "./toolbarRender.js";

const projectLabel = (group) => projectNameText(group.name, group.shownDevice);
export const agentSearchLabel = (group) => `Search agents and workspaces in ${group?.name ? projectLabel(group) : "this project"}`;
const createLabel = (group) => (group ? `New workspace in ${projectLabel(group)}` : "New workspace…");

const newAgentIcon = newIcon(ICON_AGENT);

/** What stays put while the rows change: search, New agent and the footer. */
export function agentMenuShellHtml(group, query) {
  const label = agentSearchLabel(group);
  return `<div class="tb-menu-head"><label class="tb-search"><span aria-hidden="true">${ICON_SEARCH}</span>
      <input class="tb-filter mini" type="text" placeholder="Search agents and workspaces" value="${esc(query)}"
        aria-label="${esc(label)}" ${fieldTraits("search", "go")} /></label>
      <button class="tb-row-icon" data-start-agent type="button" aria-label="New agent" title="New agent">${newAgentIcon}</button></div>
    <div class="tbmenu-list"></div>
    <div class="tbmenu-foot">
      <label class="tb-background"><input type="checkbox" data-background-agents /> Show background agents</label>
      <button class="tb-row-icon" data-manage-workspaces type="button" aria-label="Manage workspaces" title="Manage workspaces">${ICON_MANAGE_WORKSPACES}</button>
    </div>`;
}

function newAgentLink(group) {
  const label = esc(`Add an agent to ${group.name}`);
  return `<a class="tb-row-icon" data-new-agent="${esc(group.key)}" href="${esc(hashFromRoute(group.newAgentRoute))}"
      aria-label="${label}" title="${label}">${newAgentIcon}</a>`;
}

/** The workspaces' heading, which stands without any: its + creates the first. */
function workspacesHeading(group) {
  const label = esc(createLabel(group));
  return { key: "workspaces", html: `<div class="tb-group tb-workspaces-heading"><strong class="mt">Workspaces</strong>
      <button class="tb-row-icon" data-create="workspace" type="button" aria-label="${label}" title="${label}">${ICON_PLUS}</button></div>` };
}

const IDLE = { status: "idle", word: "idle" };
const ENDED = { status: "ended", word: "ended" };
/** What the menu shows of `agentStanding`. An agent waiting for the reader is
 *  idle here: its bubble is what says the rest. */
const STATUSES = {
  error: ({ word }) => ({ status: "failed", word: word.toLowerCase() }),
  working: () => ({ status: "working", word: "working" }),
  starting: () => ({ status: "starting", word: "starting" }),
};

/** An ended agent can still have failed, but it is not starting or waiting. */
function agentStatus({ standing, done }) {
  if (done && !["error", "working"].includes(standing.state)) return ENDED;
  return STATUSES[standing.state]?.(standing) || IDLE;
}

/** An agent's row: its robot is its status, said in words by the row's name
 *  and tooltip. `branch` hangs it on the line down from the workspace above it. */
function agentEntry(agent, { branch = false } = {}) {
  const { status, word } = agentStatus(agent);
  const place = { deviceId: agent.deviceId, kind: "agent", id: agent.agentId };
  const bubble = bubbleOf({ ...alertsAt(place.deviceId, place.kind, place.id), unread: agent.unreadCount });
  const label = esc([agent.name, word, ...(bubble ? [bubble.label] : [])].join(", "));
  return { key: `agent:${agent.key}`, html: `<div class="tb-agent-line${branch ? " tb-branch" : ""}"><a class="mi tb-agent-row" data-agent="${esc(agent.key)}"
      href="${esc(hashFromRoute(agent.route))}" data-status="${status}" aria-label="${label}" title="${label}">
      <span class="tb-agent-icon" aria-hidden="true">${agentIconHtml(agent, "robot")}</span><span class="mt">${esc(agent.name)}</span>
      <span class="tb-agent-unread">${unreadBadgeHtml(agent.unreadCount, agent.name, place)}</span></a></div>` };
}

/** Ready is how a workspace is expected to be, so only another state is said. */
const statusHtml = ({ status, statusText }) => (status === "ready" || !statusText ? ""
  : `<span class="md" title="${esc(statusText)}">${esc(statusText)}</span>`);

const counted = (count, what) => `${count} ${what}${count === 1 ? "" : "s"}`;

/** How many agents a workspace has, then how many more are in the background.
 *  A workspace with none says nothing. */
function agentCountsHtml({ foreground, background }) {
  if (!foreground && !background) return "";
  const label = [counted(foreground, "agent"), ...(background ? [counted(background, "background agent")] : [])].join(", ");
  return `<span class="tb-agent-counts" role="img" aria-label="${label}" title="${label}"><span>${foreground}</span>${
    background ? `<span>${background}</span>` : ""}</span>`;
}

const currentMark = `<span class="tb-current" title="Current workspace"><span class="tb-current-word">Current</span> <span aria-hidden="true">${ICON_CHECK}</span></span>`;

function workspaceEntry(group) {
  const open = esc(`Open workspace ${group.name}`);
  return { key: `workspace:${group.key}`, html: `<div class="tb-workspace-group${group.current ? " current" : ""}">
      <span class="mi-line identity-line"><span class="tb-workspace-icon" aria-hidden="true">${ICON_WORKSPACE}</span><span class="tb-workspace-text"><span class="mt" title="${esc(group.name)}">${esc(group.name)}</span>${statusHtml(group)}</span></span>
      ${unreadBadgeHtml(group.unreadCount, group.name, { deviceId: group.deviceId, kind: "workspace", id: group.workspaceId, compact: true })}
      ${group.current ? currentMark : ""}
      <span class="tb-workspace-tools">${agentCountsHtml(group.agentCounts)}
        ${group.newAgentRoute ? newAgentLink(group) : ""}
        <a class="tb-row-icon" data-workspace="${esc(group.key)}" href="${esc(group.hash)}"
          aria-label="${open}" title="${open}"${group.current ? ' aria-current="page"' : ""}>${ICON_CHEVRON_RIGHT}</a></span></div>` };
}

const groupEntries = (group) => [workspaceEntry(group), ...group.agents.map((agent) => agentEntry(agent, { branch: true }))];

function finishedEntries(finished, expanded) {
  if (!finished.length) return [];
  const fold = { key: "finished", html: `<button class="mi tb-finished-fold" data-finished-fold type="button" aria-expanded="${expanded}">
    <span aria-hidden="true">${ICON_CHEVRON_LEFT}</span> Finished (${finished.length})</button>` };
  return [fold, ...(expanded ? finished.flatMap(groupEntries) : [])];
}

function hiddenMatchesText(count) {
  const [found, them] = count === 1 ? ["1 background agent matches", "it"] : [`${count} background agents match`, "them"];
  return `${found}. Select “Show background agents” to see ${them}.`;
}

function emptyText({ searching, listed }) {
  if (searching) return "No agent or workspace by that name.";
  return listed ? "No workspaces in this project" : "No cached workspaces yet";
}

/** The line under the rows: matches that are hidden, or why there are none. */
function noteEntries({ hiddenMatches }, empty, context) {
  const text = hiddenMatches ? hiddenMatchesText(hiddenMatches) : empty && emptyText(context);
  return text ? [{ key: "none", html: `<div class="tb-none dim">${text}</div>` }] : [];
}

/**
 * `model` as list entries. `searching` opens the Finished fold, as
 * `finishedOpen` does; `listed` says the project's workspaces have been read,
 * and `project` is the menu's own, as `{ name }`.
 */
export function agentMenuEntries(model, { searching, finishedOpen, listed, project }) {
  const { projectAgents, active, finished } = model;
  const workspaceRows = [...active.flatMap(groupEntries), ...finishedEntries(finished, searching || finishedOpen)];
  const empty = !workspaceRows.length && !(searching && projectAgents.length);
  return [...projectAgents.map((agent) => agentEntry(agent)), workspacesHeading(project), ...workspaceRows,
    ...noteEntries(model, empty, { searching, listed })];
}
