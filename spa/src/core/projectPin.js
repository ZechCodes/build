/** Identify the project coordinator from its cached roster, including legacy rows. */
export function projectPin(agents, pinnedAgentId) {
  if (pinnedAgentId !== undefined) return agents.find((agent) => agent.id === pinnedAgentId);
  const coordinator = agents.find((agent) => agent.project_role === "coordinator");
  // A recorded null role does not make a lone worker the coordinator. Older
  // rows without role or pin fields keep their historical single-agent rule.
  return coordinator || (agents.length === 1 && !Object.hasOwn(agents[0], "project_role") ? agents[0] : undefined);
}
