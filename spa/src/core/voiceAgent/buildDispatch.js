import { parseVoiceArguments } from "./toolDefinitions.js";

const refusal = (error) => ({ error });
const allowed = (check) => check.choice === "ask" || check.choice === "always";

async function approve({ plan, permission, preview, lifetime }) {
  if (permission.choice === "always") return true;
  return preview(plan, { ...lifetime, policyRevision: permission.revision });
}

export function createBuildVoiceDispatch({ policy, prepare, preview, report, revision, definitions }) {
  return async (call, lifetime) => {
    const args = parseVoiceArguments(call.name, call.arguments, definitions);
    if (!args) return refusal("invalid_arguments");
    const held = revision();
    const current = () => lifetime.isCurrent() && revision() === held;
    const owned = { ...lifetime, current, revision: held };
    const gate = policy(current);
    const initial = await gate.check(call.name);
    if (!allowed(initial)) return refusal("denied");
    const plan = await prepare(call.name, args, initial.settings, owned);
    if (!current()) return refusal("stale");
    if (!plan?.execute && !plan?.confirm) return plan || refusal("unavailable");
    return executePlan({ call, gate, plan, initial, preview, report, owned });
  };
}

async function executePlan({ call, gate, plan, initial, preview, report, owned }) {
  const permission = await gate.check(call.name);
  if (!allowed(permission) || permission.revision !== initial.revision) return refusal("stale");
  const approval = permission.choice === "ask" ? permission.revision : undefined;
  const commit = async (effect) => {
    const decision = await gate.dispatch(call.name, (settings) =>
      settings.revision === permission.revision && owned.current() ? effect() : refusal("stale"), approval);
    return decision.status === "ran" ? decision.value : refusal(decision.status);
  };
  const execute = plan.confirm ? await plan.confirm(commit, permission.revision)
    : await approve({ plan, permission, preview, lifetime: owned }) && plan.execute;
  if (typeof execute !== "function") return execute || refusal("cancelled");
  const outcome = await execute(commit);
  if (outcome?.status) report(plan, outcome);
  return outcome;
}
