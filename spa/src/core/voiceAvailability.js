// Whether a recording can be sent to a recipient, and what to say when not.
//
// This is the one rule for recipients a recording cannot reach: the microphone
// is hidden, and a finished recording says why it cannot be sent. The bridge marks a model `audio_input` when the
// installed CLI lists it with audio and Build's connection to that CLI passes
// sound on. A missing mark says nothing about what the model itself can do, so
// the reason never does either.

import { agentModelsFromFeed } from "./agentModelBadge.js";
import { matchCatalogModel } from "./modelPicker.js";

const CAN_LISTEN = Object.freeze({ enabled: true, reason: "" });
const off = (reason) => ({ enabled: false, reason });
/** `unknown` until the machine lists its models: it may yet be able to listen. */
const UNKNOWN = Object.freeze({ ...off("This machine has not said which models accept recordings."), unknown: true });

/** The provider and model as this machine's own catalog lists them. The
 *  provider is matched exactly: another one offering the same name is another
 *  route. */
function offeredRoute({ providers = [] }, { provider }, modelId) {
  const offered = providers.find(({ id }) => id === provider);
  return { connection: offered?.label, model: matchCatalogModel(offered?.models || [], modelId) || { label: modelId } };
}

export function voiceAvailability(catalog, agent) {
  if (!catalog) return UNKNOWN;
  const { connection, model } = offeredRoute(catalog, agent, agent.active_model || agent.model);
  if (model.audio_input === true) return CAN_LISTEN;
  const through = connection ? ` through ${connection}` : "";
  return off(`Recordings can’t reach ${model.label || "this agent’s model"}${through}.`);
}

const HOLDERS = {
  agent: (assignee) => assignee.agent_id,
  project_agent: (_assignee, project) => project?.projectRoster?.pinned_agent_id,
};

/** A recording on a task is for the agent that holds it. */
export function taskVoiceAvailability({ catalog, feed, projectKey, task }) {
  const project = feed?.projects?.find((row) => row.projectKey === projectKey);
  const holder = HOLDERS[task?.assignee?.kind]?.(task.assignee, project);
  const agent = holder && agentModelsFromFeed(feed, projectKey)[holder];
  return agent ? voiceAvailability(catalog, agent) : off("Voice messages need an agent on this task.");
}
