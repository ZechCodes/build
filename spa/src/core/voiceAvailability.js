// Whether a recording can be sent to a recipient, and what to say when not.
//
// This is the one rule for models that cannot listen: the microphone is off
// and says why. The bridge marks a model `audio_input` only once a recording
// has been heard on its route, so a model without the mark, and any bridge too
// old to send it, is one that cannot listen.

import { agentModelsFromFeed } from "./agentModelBadge.js";
import { matchCatalogModel } from "./modelPicker.js";

const CAN_LISTEN = Object.freeze({ enabled: true, reason: "" });
const off = (reason) => ({ enabled: false, reason });

/** The model as this machine's own catalog lists it. The provider is matched
 *  exactly: another one offering the same name is another route. */
function offeredModel({ providers = [] }, { provider }, modelId) {
  const offered = providers.find(({ id }) => id === provider);
  return matchCatalogModel(offered?.models || [], modelId) || { label: modelId };
}

export function voiceAvailability(catalog, agent) {
  if (!catalog) return off("This machine has not said which models can listen to recordings.");
  const model = offeredModel(catalog, agent, agent.active_model || agent.model);
  if (model.audio_input === true) return CAN_LISTEN;
  return off(`${model.label || "This agent’s model"} can’t listen to recordings.`);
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
