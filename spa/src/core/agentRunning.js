/** The session's work and the background activity found in cached lineage
 * and surfaces. The session can remain working after its parent turn ends. */
export const agentIsRunning = (agent) => !!agent && agent.state !== "ended"
  && (!!agent.working || agent.agents_running > 0 || !!agent.background_running);

export const agentWorkMode = (agent) => {
  if (!agentIsRunning(agent)) return "";
  return agent.turn_open === false ? "background" : "own";
};

export const agentWorkLabel = (mode) => mode === "background" ? "Background work running" : "Working";

export const agentWorkTime = (agent) => agentIsRunning(agent)
  ? agent.running_time || (agent.working && agent.working_time) || (agent.agents_since ? { since: agent.agents_since } : null)
  : null;
