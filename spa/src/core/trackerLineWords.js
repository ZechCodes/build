// The words a task line says: what was done, and who did it.
//
// One table for both lines — the tracking notice (#38) and the agent's own
// action line (#18) — because the same verb reaching a reader two ways with
// two spellings is how a vocabulary drifts. They were two tables for a while
// and they had already drifted: one said "commented on" and the other said
// "commented", and neither handled the token the bridge actually sends.
//
// The maintainer, on the rolled build (#40): the rows read "commented_on #39"
// and "created #39" with no actor, and the project's own agent came out as
// "Agent 01M2" — it is not an agent of any workspace, so the feed had no label
// for it and it fell through to four characters of its id.
//
// Since #63 this is also the tracker's only naming function: the task page,
// the dashboard, search results and the rail all read an actor through `actorName`, so
// the project's agent cannot be "Build agent" on a notice line and "Agent
// 01M2" on its own comment two panes away.
//
// Pure: no DOM, no app imports.

import { agentDisplayName, projectAgentName, workspaceAgentLabel } from "./agentName.js";
import { FALLBACK_COLUMNS } from "./trackerModel.js";
import { isProjectActor } from "./projectActor.js";

/**
 * What the bridge's verb is called on screen.
 *
 * Keys are matched after lowercasing and after underscores become spaces, so
 * `comment`, `commented` and `commented_on` are one entry rather than three.
 */
const ACTION_WORDS = Object.freeze({
  "create": "created",
  "created": "created",
  "comment": "commented on",
  "commented": "commented on",
  "comment on": "commented on",
  "commented on": "commented on",
  "assign": "assigned",
  "assigned": "assigned",
  // Handing a task back is its own word. A line that called it "assigned"
  // said the opposite of what happened.
  "unassign": "unassigned",
  "unassigned": "unassigned",
  // The wire's word is `tasks.update`; a reader calls it an edit, and the
  // reader's word is the one on screen.
  "update": "edited",
  "updated": "edited",
  "edit": "edited",
  "edited": "edited",
  "move": "moved",
  "moved": "moved",
  "close": "closed",
  "closed": "closed",
  "reopen": "reopened",
  "reopened": "reopened",
  "link": "linked",
  "linked": "linked",
  "track": "tracked",
  "tracked": "tracked",
});

/**
 * The verb, in the sentence the line is.
 *
 * A phrase the bridge wrote — "moved to In review", "assigned to Agent 2" —
 * passes through as it reads: the verbs that need a target carry one, and a
 * client that rewrote those would have to know every column and every agent
 * there will ever be.
 *
 * A token this build has never heard of still reads as words rather than as a
 * token, because the underscore on screen is the defect being fixed and a new
 * verb from a later bridge must not reintroduce it.
 *
 * Always mid-sentence: since #49 the number leads every line, so nothing here
 * ever opens one.
 */
export function actionPhrase(action) {
  const said = String(action || "").trim();
  if (!said) return "";
  const words = said.replace(/_/g, " ");
  return ACTION_WORDS[words.toLowerCase()] || words;
}

/** The column's display name for a slug the bridge sent, or the slug itself as
 *  words when the bridge named a column this client has never heard of. */
export const columnName = (slug) =>
  FALLBACK_COLUMNS.find((column) => column.id === slug)?.name ?? String(slug).replace(/_/g, " ");

/** A column as a line names it (#323): in curly quotes, so "moved to “In
 *  review”" reads as the column's name rather than as more of the sentence. */
export const quoted = (text) => `“${text}”`;

/** Words that open a line. */
export const capitalised = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** An agent's name on a task line, without its workspace; names are
 *  mid-sentence, so the reader is "you". Full identities stay on hover. */
export const shownName = (name) => {
  const short = String(name).split(" · ").pop();
  return short === "You" ? "you" : short;
};

// A role-only assignment can still carry its coordinator's captured identity.
function coordinatorIdentity(id, identities = {}) {
  if (id) return identities[id];
  return Object.values(identities).find(agent => agent?.project_role === "coordinator");
}

function coordinatorLabel(id, { projectName, agentGroups, agentLabels, identities }) {
  const group = agentGroups?.find(entry => entry.kind === "project");
  if (group?.coordinatorName && group.pinnedAgentId && (!id || group.pinnedAgentId === id)) return group.coordinatorName;
  return agentLabels?.[id] || projectAgentName(projectName, coordinatorIdentity(id, identities));
}

/** The four characters an agent wears wherever nothing can name it — the same
 *  four a message's sender chip wears (core/thread.js), so one agent reads as
 *  one agent on every surface. */
const AGENT_LABEL_CHARS = 4;

const shortAgentLabel = (agentId) => {
  const trimmed = String(agentId || "").trim();
  const body = trimmed.includes("-") ? trimmed.slice(trimmed.indexOf("-") + 1) : trimmed;
  const short = body.replace(/[^a-z0-9]/gi, "").slice(0, AGENT_LABEL_CHARS).toUpperCase();
  return short ? `Agent ${short}` : "Agent";
};

/** An agent of a workspace: what the rest of the project calls it, or the
 *  four characters it wears where nothing can. */
const agentName = (agentId, agentLabels, identities = {}) => {
  // The roster reflects renames and clears. Saved identities still name
  // agents whose workspace or conversation has since gone away.
  if (agentLabels[agentId]) return agentLabels[agentId];
  const identity = identities[agentId];
  if (identity?.workspace_name) return workspaceAgentLabel(identity.workspace_name, identity, 1);
  if (identity?.name) return String(identity.name).trim();
  if (identity?.ordinal) return agentDisplayName(identity);
  return shortAgentLabel(agentId);
};

const actorIdentities = (actor, identities) => {
  const id = actor.agent_id;
  const identity = actor.identity || identities[id] || (actor.name && { name: actor.name });
  return identity ? { ...identities, [id]: identity } : identities;
};

/**
 * Who did it, as a reader knows them.
 *
 * Takes the tagged actor shape and the bare strings the wire and the body's
 * prose both carry, because a notice's actor arrives either way depending on
 * whether the structured field is there.
 *
 * Never a bare id. An agent of a workspace is what the rest of the project
 * calls it; the project's own agent is named after its project; an agent
 * nothing can name wears the four characters it wears everywhere else.
 */
export function actorName(actor, reading = {}) {
  if (!actor) return "";
  if (typeof actor !== "string") return taggedActorName(actor, reading);
  return writtenActorName(actor.trim(), reading);
}

/** The actor kinds that are one name whoever reads them: the human, and Build
 *  itself for what the bridge records on its own (#135). */
const FIXED_ACTOR_NAMES = Object.freeze({ user: "You", build: "Build" });

/** The wire's tagged shape, which every field but a notice's actor uses. */
function taggedActorName(actor, reading) {
  const { agentLabels = {}, identities = {} } = reading;
  if (actor.kind === "project_agent") return coordinatorLabel(actor.agent_id, reading);
  if (Object.hasOwn(FIXED_ACTOR_NAMES, actor.kind)) return FIXED_ACTOR_NAMES[actor.kind];
  if (actor.kind !== "agent") return String(actor.kind || "");
  const id = String(actor.agent_id || "");
  const known = { ...reading, projectName: actor.projectName || reading.projectName, identities: actorIdentities(actor, identities) };
  return isProjectActor(actor, known) ? coordinatorLabel(id, known)
    : agentName(id, agentLabels, known.identities);
}

/** A bare string: an id off the structured field, or a word out of the body's
 *  prose. Both reach this, because a notice's actor arrives either way
 *  depending on whether the bridge carries the field yet. */
function writtenActorName(said, reading) {
  const { agentLabels = {}, identities = {} } = reading;
  if (!said) return "";
  if (said.startsWith("project-")) return isProjectActor({ agent_id: said }, reading)
    ? coordinatorLabel(said, reading) : agentName(said, agentLabels, identities);
  if (said.startsWith("agent-")) return agentName(said, agentLabels, identities);
  if (said === "user" || said === "you") return "You";
  return said;
}
