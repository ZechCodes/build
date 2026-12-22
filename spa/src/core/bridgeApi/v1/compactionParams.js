const setters = new Set(["project.set_compaction", "workspace.set_compaction"]);
export const needsCompactionSupport = (method, params) => setters.has(method) || Object.hasOwn(params || {}, "compaction_thresholds");
const HARNESS_DEFAULT = "harness_default";
const invalidNumber = (value) => value !== null && (!Number.isSafeInteger(value) || value <= 0);
const invalidThreshold = (value) => value !== HARNESS_DEFAULT && invalidNumber(value);

/** Every threshold a write carries that accepts the word as well as a number. */
function thresholdsOf(params) {
  const own = Object.hasOwn(params, "max_context_tokens") ? [params.max_context_tokens] : [];
  const map = params.compaction_thresholds;
  return map && typeof map === "object" ? [...own, ...Object.values(map)] : own;
}
/** The legacy device scalar is a number for every harness, never the word. */
const invalidScalar = (params) => Object.hasOwn(params, "compact_above_tokens") && invalidNumber(params.compact_above_tokens);

/** Refuse new write shapes locally on an old greeting, never silently drop a
 * requested policy. Legacy positive/null conversation limits retain their wire.
 * `harnessDefault` is the bridge's `compaction.harnessDefault` capability. */
export function compactionWriteError(method, params, supported, harnessDefault = false) {
  params = params && typeof params === "object" ? params : {};
  const values = thresholdsOf(params);
  if (invalidScalar(params) || values.some(invalidThreshold)) return {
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
