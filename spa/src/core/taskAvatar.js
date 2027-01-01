// The author icon in a task comment header (#54, #1431).
//
// The maintainer: "On task comments show the harness icon as the profile
// picture."
//
// Every author wore one grey circle with a letter in it, and the letter was
// the one thing about an author that carries nothing: "A" for every agent
// that has ever commented, whichever harness it runs on and whether it was
// the project's own agent or one standing in a workspace.
//
// So the mark resolves from the author. The user keeps their own. The
// project's agent wears its project's badge and a workspace agent the logo of
// the harness it runs on, both through `agentIconHtml` (core/harnessIcon.js),
// which every other surface draws an agent with.
//
// An agent this client has never read — one from a workspace it has not
// opened, or one since gone — keeps the generic mark. A picture is a claim
// about what wrote the comment, and guessing one is worse than not making it.
//
// Pure: HTML in, no DOM.

import { esc } from "./text.js";
import { agentIconHtml } from "./harnessIcon.js";
import { actorInitials } from "./trackerModel.js";
import { actorName } from "./trackerLineWords.js";
import { isProjectActor } from "./projectActor.js";
export { isProjectActor } from "./projectActor.js";

/** The id a project's own agent is minted under. The bridge writes it as an
 *  ordinary agent actor on some paths and as its own actor kind on others, so
 *  both are asked about — one agent must not have two faces. */
/**
 * The mark for one author.
 *
 * `agentProviders` is what this client knows of the project's agents — built
 * off the same workspace agents the assignee picker reads
 * (core/trackerAssignee.js), so an agent is drawn by the record it is named
 * by.
 *
 * The surface sizes the icon alongside its author label.
 */
export function taskAvatarHtml(actor, context = {}) {
  // The label the card already shows in its head, as hover text: the picture
  // is a hint, and a hint nobody can resolve is a worse one.
  const title = ` title="${esc(actorName(actor, context))}"`;
  const icon = authorIconHtml(actor, context);
  if (icon) return `<span class="task-avatar is-harness"${title} aria-hidden="true">${icon}</span>`;
  return `<span class="task-avatar"${title} aria-hidden="true">${esc(actorInitials(actor))}</span>`;
}

/** An agent author's icon, or nothing where this client knows none. The mark
 *  around it carries the tooltip, so the project's badge needs no second one. */
function authorIconHtml(actor, context) {
  if (!isAgent(actor)) return "";
  const isProjectAgent = isProjectActor(actor, context);
  const agentId = actor.agent_id || (isProjectAgent && context.agentGroups?.find(group => group.kind === "project")?.pinnedAgentId);
  const provider = harnessOf(agentId, actor, context);
  return isProjectAgent || provider ? agentIconHtml({ provider, isProjectAgent, agentId,
    deviceId: context.deviceId, projectId: context.projectId, projectBadge: context.projectBadge }) : "";
}

const isAgent = (actor) => actor?.kind === "agent" || actor?.kind === "project_agent";

/** The harness an agent author runs on, as far as this client knows. */
const harnessOf = (id, actor, context) => context.agentModels?.[id]?.provider || context.agentProviders?.[id]
  || actor.identity?.provider || context.identities?.[id]?.provider;
