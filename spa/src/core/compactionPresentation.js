// Shared vocabulary for configured intent and observations of an opened session.
export const COMPACTION_TIMING = "Applies when the agent next starts or resumes. Running work keeps its current setting.";
export const COMPACTION_SAVED = "Saved. Applies on the next start or resume.";
export const COMPACTION_FALLBACK = "This harness version checks the threshold between turns. A long turn can exceed it.";

export const positiveCompactionTokens = (value) => Number.isSafeInteger(value) && value > 0;
/** The wire word for "Build sets no threshold; the harness decides". */
export const HARNESS_DEFAULT = "harness_default";
export const HARNESS_DEFAULT_LABEL = "Harness default";
/** A stored value (`"harness_default"`) or an observation (`harness_default: true`). */
export const isHarnessDefault = (policy) => policy === HARNESS_DEFAULT || policy?.harness_default === true;

/** Abbreviate only exact thousands. Preserve unsupported wire decimals verbatim. */
export function compactionTokenLabel(policy) {
  if (isHarnessDefault(policy)) return HARNESS_DEFAULT_LABEL;
  if (policy?.tokens_decimal) return `${policy.tokens_decimal} tokens`;
  const tokens = policy?.tokens;
  if (!positiveCompactionTokens(tokens)) return "Unknown";
  return `${tokens % 1000 === 0 ? `${tokens / 1000}k` : tokens.toLocaleString("en-US")} tokens`;
}

export function inheritedCompactionLabel(policy) {
  if (!policy) return "Use inherited setting";
  const builtIn = policy.source?.kind === "default" && isHarnessDefault(policy);
  const source = builtIn ? null : { workspace: "workspace", project: "project", device: "device", default: "default" }[policy.source?.kind];
  return `Use inherited setting — ${compactionTokenLabel(policy)}${source ? ` from ${source}` : ""}`;
}

export function compactionPendingLabel(compaction) {
  if (!compaction?.pending_change) return "";
  return `Configured: ${compactionTokenLabel(compaction.configured)} · Applied at last start: ${compactionTokenLabel(compaction.active)}`;
}

export function compactionObservationCopy(compaction) {
  if (!compaction) return "Update the bridge to set compaction defaults by harness.";
  const applied = compaction?.active ? `Applied at last start: ${compactionTokenLabel(compaction.active)}.` : "Applied setting unknown.";
  const fallback = compaction?.enforcement === "between_turn" ? COMPACTION_FALLBACK : "";
  const pending = compactionPendingLabel(compaction);
  return [pending ? `${pending}.` : applied, fallback, COMPACTION_TIMING].filter(Boolean).join(" ");
}
