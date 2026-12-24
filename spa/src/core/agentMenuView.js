// The Agents menu's markup: its frame, and its rows as `patchList` entries.
// core/agentMenuModel.js decides what is listed and in what order;
// core/toolbar.js mounts the menu and answers it.

import workspaceIcon from "lucide-static/icons/monitor.svg?raw";
import { fieldTraits } from "./fieldTraits.js";
import { ICON_AGENT, ICON_CHECK, ICON_CHEVRON_LEFT, ICON_CHEVRON_RIGHT, ICON_PLUS, ICON_SEARCH, ICON_SETTINGS } from "./icons.js";
import { hashFromRoute } from "./router.js";
import { esc } from "./text.js";
import { unreadBadgeHtml } from "./toolbarRender.js";

export const agentSearchLabel = (group) => `Search agents and workspaces in ${group?.name || "this project"}`;
const createLabel = (group) => (group ? `New workspace in ${group.name}` : "New workspace…");

/** What stays put while the rows change: search, the overview and the footer. */
export function agentMenuShellHtml(group, query) {
  const label = agentSearchLabel(group);
  return `<label class="tb-search"><span aria-hidden="true">${ICON_SEARCH}</span>
      <input class="tb-filter mini" type="text" placeholder="${esc(label)}" value="${esc(query)}"
        aria-label="${esc(label)}" ${fieldTraits("search", "go")} /></label>
    <div class="tbmenu-list"></div>
    <button type="button" class="mi" data-agents-overview>Agents overview</button>
    <div class="tbmenu-foot">
      <label class="tb-background"><input type="checkbox" data-background-agents /> Show background agents</label>
      <button class="tb-row-icon" data-manage-workspaces type="button" aria-label="Manage workspaces" title="Manage workspaces">${ICON_SETTINGS}</button>
    </div>`;
}

/** What `data-new-agent` says for the project; a workspace's says its key. */
export const PROJECT_OWNER = "project";

const agentIcon = `<span class="tb-agent-icon" aria-hidden="true">${ICON_AGENT}</span>`;
const newAgentIcon = `<span class="tb-new-agent-icon" aria-hidden="true">${ICON_AGENT}<span>${ICON_PLUS}</span></span>`;
const newAgentLabel = ({ name }) => esc(`Add an agent to ${name}`);

function newAgentLink(owner, place) {
  const label = newAgentLabel(place);
  return `<a class="tb-row-icon" data-new-agent="${esc(owner)}" href="${esc(hashFromRoute(place.newAgentRoute))}"
      aria-label="${label}" title="${label}">${newAgentIcon}</a>`;
}

/** What stands for the project's agents when none is listed: a row that starts one. */
function newProjectAgentEntry(project) {
  return { key: "new-project-agent", html: `<a class="mi tb-new-agent-row" data-new-agent="${PROJECT_OWNER}"
      href="${esc(hashFromRoute(project.newAgentRoute))}" title="${newAgentLabel(project)}">
      <span class="mi-line">${newAgentIcon}<span class="mt">New agent</span></span></a>` };
}

/** The workspaces' heading, which stands without any: its + creates the first. */
function workspacesHeading(group) {
  const label = esc(createLabel(group));
  return { key: "workspaces", html: `<div class="tb-group tb-workspaces-heading"><strong class="mt">Workspaces</strong>
      <button class="tb-row-icon" data-create="workspace" type="button" aria-label="${label}" title="${label}">${ICON_PLUS}</button></div>` };
}

function agentState(agent) {
  if (agent.working) return "Working";
  return agent.done ? "Ended" : "";
}

/** An agent's row: its link, then `control`, which is never inside the link.
 *  `branch` hangs it on the line down from the workspace above it. */
function agentEntry(agent, { branch = false, control = "" } = {}) {
  return { key: `agent:${agent.key}`, html: `<div class="tb-agent-line${branch ? " tb-branch" : ""}"><a class="mi tb-agent-row" data-agent="${esc(agent.key)}"
      href="${esc(hashFromRoute(agent.route))}" title="${esc(agent.name)}">
      <span class="mi-line">${agentIcon}<span class="mt">${esc(agent.name)}</span>${unreadBadgeHtml(agent.unreadCount, agent.name)}</span>
      <span class="md">${agentState(agent)}</span></a>${control}</div>` };
}

/** The project's own agents, the first with the project's new-agent button. */
function projectEntries(agents, project, searching) {
  if (!project) return agents.map((agent) => agentEntry(agent));
  if (!agents.length) return searching ? [] : [newProjectAgentEntry(project)];
  return agents.map((agent, index) => agentEntry(agent, { control: index ? "" : newAgentLink(PROJECT_OWNER, project) }));
}

/** Ready is how a workspace is expected to be, so only another state is said. */
const statusHtml = ({ status, statusText }) => (status === "ready" || !statusText ? ""
  : `<span class="md" title="${esc(statusText)}">${esc(statusText)}</span>`);

const currentMark = `<span class="tb-current">Current <span aria-hidden="true">${ICON_CHECK}</span></span>`;

function workspaceEntry(group) {
  const open = esc(`Open workspace ${group.name}`);
  return { key: `workspace:${group.key}`, html: `<div class="tb-workspace-group${group.current ? " current" : ""}">
      <span class="mi-line identity-line"><span class="tb-workspace-icon" aria-hidden="true">${workspaceIcon}</span><span class="tb-workspace-text"><span class="mt" title="${esc(group.name)}">${esc(group.name)}</span>${statusHtml(group)}</span></span>
      ${group.current ? currentMark : ""}
      ${group.newAgentRoute ? newAgentLink(group.key, group) : ""}
      <a class="tb-row-icon" data-workspace="${esc(group.key)}" href="${esc(group.hash)}"
        aria-label="${open}" title="${open}"${group.current ? ' aria-current="page"' : ""}>${ICON_CHEVRON_RIGHT}</a></div>` };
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
 * and `project` is the menu's own, as `{ name, newAgentRoute }`.
 */
export function agentMenuEntries(model, { searching, finishedOpen, listed, project }) {
  const { projectAgents, active, finished } = model;
  const workspaceRows = [...active.flatMap(groupEntries), ...finishedEntries(finished, searching || finishedOpen)];
  const empty = !workspaceRows.length && !(searching && projectAgents.length);
  return [...projectEntries(projectAgents, project, searching), workspacesHeading(project), ...workspaceRows,
    ...noteEntries(model, empty, { searching, listed })];
}
