// The Agents menu's markup: its frame, and its rows as `patchList` entries.
// core/agentMenuModel.js decides what is listed and in what order;
// core/toolbar.js mounts the menu and answers it.

import workspaceIcon from "lucide-static/icons/monitor.svg?raw";
import { fieldTraits } from "./fieldTraits.js";
import { ICON_CHECK, ICON_CHEVRON_LEFT, ICON_PLUS, ICON_SEARCH } from "./icons.js";
import { hashFromRoute } from "./router.js";
import { esc } from "./text.js";
import { unreadBadgeHtml } from "./toolbarRender.js";

export const agentSearchLabel = (group) => `Search agents and workspaces in ${group?.name || "this project"}`;
export const createLabel = (group) => (group ? `New workspace in ${group.name}` : "New workspace…");

/** What stays put while the rows change: search, the checkbox and the footer. */
export function agentMenuShellHtml(group, query) {
  const label = agentSearchLabel(group);
  return `<label class="tb-search"><span aria-hidden="true">${ICON_SEARCH}</span>
      <input class="tb-filter mini" type="text" placeholder="${esc(label)}" value="${esc(query)}"
        aria-label="${esc(label)}" ${fieldTraits("search", "go")} /></label>
    <div class="tbmenu-list"></div>
    <button type="button" class="mi" data-agents-overview>Agents overview</button>
    <label class="tb-background"><input type="checkbox" data-background-agents /> Show background agents</label>
    <div class="tbmenu-foot">
      <button class="mi" data-create="workspace" type="button"><span aria-hidden="true">${ICON_PLUS}</span><span class="mt">${esc(createLabel(group))}</span></button>
      <button class="mi" data-manage-workspaces type="button">Manage</button>
    </div>`;
}

const PROJECT_HEADING = { key: "project-agents", html: '<div class="tb-group tb-agents-heading"><strong class="mt">Project agents</strong></div>' };

function agentState(agent) {
  if (agent.working) return "Working";
  return agent.done ? "Ended" : "";
}

function agentEntry(agent) {
  return { key: `agent:${agent.key}`, html: `<a class="mi tb-agent-row" data-agent="${esc(agent.key)}"
      href="${esc(hashFromRoute(agent.route))}" title="${esc(agent.name)}">
      <span class="mi-line"><span class="mt">${esc(agent.name)}</span>${unreadBadgeHtml(agent.unreadCount, agent.name)}</span>
      <span class="md">${agentState(agent)}</span></a>` };
}

function workspaceEntry(group) {
  const state = group.current ? `Current <span aria-hidden="true">${ICON_CHECK}</span>` : esc(group.statusText);
  return { key: `workspace:${group.key}`, html: `<div class="tb-workspace-group${group.current ? " current" : ""}">
      <span class="mi-line identity-line"><span class="tb-workspace-icon" aria-hidden="true">${workspaceIcon}</span><span class="mt" title="${esc(group.name)}">${esc(group.name)}</span></span>
      <span class="md">${state}</span>
      <a class="tb-workspace-open" data-workspace="${esc(group.key)}" href="${esc(group.hash)}"
        aria-label="${esc(`Open workspace ${group.name}`)}"${group.current ? ' aria-current="page"' : ""}>Open</a></div>` };
}

const groupEntries = (group) => [workspaceEntry(group), ...group.agents.map(agentEntry)];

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
function noteEntries({ hiddenMatches }, rows, context) {
  const text = hiddenMatches ? hiddenMatchesText(hiddenMatches) : !rows.length && emptyText(context);
  return text ? [{ key: "none", html: `<div class="tb-none dim">${text}</div>` }] : [];
}

/**
 * `model` as list entries. `searching` opens the Finished fold, as
 * `finishedOpen` does; `listed` says the project's workspaces have been read.
 */
export function agentMenuEntries(model, { searching, finishedOpen, listed }) {
  const { projectAgents, active, finished } = model;
  const rows = [
    ...(projectAgents.length ? [PROJECT_HEADING, ...projectAgents.map(agentEntry)] : []),
    ...active.flatMap(groupEntries),
    ...finishedEntries(finished, searching || finishedOpen),
  ];
  return [...rows, ...noteEntries(model, rows, { searching, listed })];
}
