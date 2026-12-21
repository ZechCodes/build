const setters = new Set(["project.set_compaction", "workspace.set_compaction"]);
export const needsCompactionSupport = (method, params) => setters.has(method) || Object.hasOwn(params || {}, "compaction_thresholds");
const HARNESS_DEFAULT = "harness_default";
const invalidThreshold = (value) => value !== null && value !== HARNESS_DEFAULT && (!Number.isSafeInteger(value) || value <= 0);

/** Refuse new write shapes locally on an old greeting, never silently drop a
 * requested policy. Legacy positive/null conversation limits retain their wire.
 * `harnessDefault` is the bridge's `compaction.harnessDefault` capability. */
export function compactionWriteError(method, params, supported, harnessDefault = false) {
  params = params && typeof params === "object" ? params : {};
  const thresholds = params.compaction_thresholds;
  const values = ["compact_above_tokens", "max_context_tokens"]
    .filter((field) => Object.hasOwn(params, field)).map((field) => params[field]);
  if (thresholds && typeof thresholds === "object") values.push(...Object.values(thresholds));
  if (values.some(invalidThreshold)) return {
    code: "invalid_params", message: "Compaction thresholds must be positive whole numbers, \"harness_default\", or null to inherit.",
  };
  if (!harnessDefault && values.includes(HARNESS_DEFAULT)) return {
    code: "unknown_method", message: "Update the bridge to choose the harness default.",
  };
  if (!supported && needsCompactionSupport(method, params)) return {
    code: "unknown_method", message: "Update the bridge to set compaction defaults by harness.",
  };
  return null;
}
