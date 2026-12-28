// The synthetic offer lists the exact ID and all of its model-specific levels.
export const exactModel = "mock/~org/local@latest/模型-20261228";
export const absentModel = "unknown/team/saved@latest";
export const signedOutModel = "gated/org/missing";
export const freeModel = "local/runner";

export function dynamicModelReply({ dropped = 2, discovery = { state: "ready" } } = {}) {
  return {
    default_provider: "claude_adk",
    providers: [
      { id: "claude_adk", label: "Claude Code", models: [{ id: "claude-demo", label: "Claude demo" }] },
      { id: "pi", label: "Pi", installed: true, models: [] },
    ],
    dynamic_harnesses: [{
      id: "opencode",
      label: "OpenCode",
      discovery,
      ...(dropped && { dropped_models: dropped }),
      providers: discovery.state === "ready" ? [
        { id: "mock", label: "Fixture Cloud", availability: "available", auth: "signed_in",
          models: [{ id: exactModel, label: "Fixture <Cloud>", efforts: ["tiny", "big"] }] },
        { id: "gated", label: "Needs Login", availability: "available", auth: "signed_out", models: [] },
        { id: "down", label: "Offline Host", availability: "unavailable", auth: "not_required", models: [] },
        { id: "local", label: "Local Runner", availability: "available", auth: "not_required",
          models: [{ id: freeModel, label: "Free Fixture", efforts: [] }] },
      ] : [],
    }, { id: "pi_rpc", label: "Pi", discovery: { state: "loading" }, providers: [] }],
  };
}
