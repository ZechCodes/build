// The webhook settings contract (fixtures/webhooks/settings-v1.json) read into
// the shapes the settings panels draw. Every value that reaches the cache or
// the screen passes an allowlist here, so a bridge that adds a field — or a
// credential — by mistake never gets it stored or painted.

export const ROTATE_OVERLAP_MINUTES = 15;

const CALL_STATES = new Map([
  ["pending", { label: "Waiting for this device", settled: false }],
  ["stored", { label: "Received by this device", settled: false }],
  ["running", { label: "Script running", settled: false }],
  ["delivered", { label: "Delivered to the agent's queue", settled: true }],
  ["script_failed", { label: "Script failed", settled: true }],
  ["expired", { label: "Expired", settled: true }],
  ["cancelled", { label: "Cancelled", settled: true }],
  ["refused", { label: "Refused", settled: true }],
]);

const FAILURES = new Map([
  ["script_exit_nonzero", "The script exited with an error"],
  ["script_timeout", "The script ran out of time"],
  ["script_output_invalid", "The script's output was empty, too large or not text"],
  ["script_setup_failed", "Script could not start"],
  ["script_interrupted", "Processing interrupted after three attempts"],
  ["target_missing", "The target agent no longer exists"],
  ["target_mismatch", "The hook's target changed"],
  ["hook_revoked", "The hook was deleted"],
  ["decrypt_failed", "This device could not open the call"],
  ["retention_elapsed", "Not received within seven days"],
  ["pairing_replaced", "Device pairing replaced. Tracking ended; if this device had received the call, whether it ran is unknown"],
  // Hand-off refusals: neither says the script failed or that the agent
  // never saw the call; delivery_failed in particular leaves that unknown.
  ["target_closed", "The target agent or conversation was closed, so Build didn't hand the call to it"],
  ["delivery_failed", "Build couldn't confirm delivery to the agent after 10 attempts"],
]);

const HOOK_STATES = new Map([
  ["active", "Active"],
  ["revoked", "Deleted"],
  ["target_missing", "Target agent missing"],
  ["pairing_replaced", "Device pairing replaced"],
]);

export const callStateLabel = state => CALL_STATES.get(state)?.label ?? "Unknown state";
export const failureLabel = code => FAILURES.get(code) ?? "Failed: reason not recognised";
export const hookStateLabel = state => HOOK_STATES.get(state) ?? "Unknown state";
export const isSettled = state => CALL_STATES.get(state)?.settled === true;
/** An active hook whose first credential has never been shown. */
export const awaitsFirstCredential = hook => hook.state === "active" && hook.credential.issued === false;

const text = value => typeof value === "string" ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const time = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const flag = value => typeof value === "boolean" ? value : null;
const known = (map, value) => typeof value === "string" && map.has(value) ? value : "unknown";

function lastCallOf(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    delivery_id: text(raw.delivery_id), state: known(CALL_STATES, raw.state), failure_code: text(raw.failure_code),
    received_at_ms: time(raw.received_at_ms), settled_at_ms: time(raw.settled_at_ms),
  };
}

function credentialOf(raw) {
  return {
    key_version: count(raw?.key_version),
    rotated_at_ms: time(raw?.rotated_at_ms),
    previous_valid_until_ms: time(raw?.previous_valid_until_ms),
    // null on rows from bridges (or caches) older than the field: treated as issued.
    issued: flag(raw?.issued),
  };
}

export { credentialOf };

// A webhooks.rotate reply, read for the dialog. Only a `shown` reply carries a
// value. A `superseded` reply (a newer rotation committed first) never reveals
// one, even if a value arrives by mistake: its top-level fields describe the
// newer credential the row should show.
const ROTATION_OUTCOMES = {
  shown: result => typeof result.credential === "string" ? { kind: "shown", secret: result.credential } : { kind: "lost" },
  superseded: result => ({ kind: "superseded", credential: credentialOf({ ...result, issued: true }) }),
};

/** What a rotate reply lets the dialog do: show a value, say it was
 *  superseded, or say the value is lost. */
export function rotationOutcomeOf(result) {
  const read = Object.hasOwn(ROTATION_OUTCOMES, result?.credential_state) ? ROTATION_OUTCOMES[result.credential_state] : null;
  return read ? read(result) : { kind: "lost" };
}

/** One hook row, or null when it lacks an id. */
export function hookOf(raw) {
  if (!text(raw?.hook_id)) return null;
  return {
    hook_id: raw.hook_id,
    project_id: text(raw.project_id),
    label: text(raw.label),
    state: known(HOOK_STATES, raw.state),
    target: { agent_id: text(raw.target?.agent_id), agent_name: text(raw.target?.agent_name) },
    created_at_ms: time(raw.created_at_ms),
    credential: credentialOf(raw.credential),
    pending: { count: count(raw.pending?.count), oldest_received_at_ms: time(raw.pending?.oldest_received_at_ms) },
    last_call: lastCallOf(raw.last_call),
    revision: count(raw.revision),
  };
}

/** One call row, or null when it lacks an id. */
export function callOf(raw) {
  if (!text(raw?.delivery_id)) return null;
  return {
    ...lastCallOf(raw),
    state: known(CALL_STATES, raw.state),
    expires_at_ms: time(raw.expires_at_ms),
    body_bytes: count(raw.body_bytes),
    attempts: count(raw.attempts),
  };
}

const pageOf = (rows, of, result) => ({
  rows: rows.map(of).filter(Boolean),
  nextCursor: text(result.next_cursor),
  serverNowMs: time(result.server_now_ms),
});

/** A webhooks.list result for the scope asked, or null when the bridge
 *  answered a different scope or the shape is wrong. */
export function inventoryPageOf(result, projectId) {
  const echoed = result?.scope && Object.hasOwn(result.scope, "project_id") ? result.scope.project_id : undefined;
  if (echoed !== (projectId ?? null) || !Array.isArray(result.hooks)) return null;
  const { rows, ...page } = pageOf(result.hooks, hookOf, result);
  return { projectId: projectId ?? null, hooks: rows, ...page };
}

/** A webhooks.calls result for the hook asked, or null. */
export function callsPageOf(result, hookId) {
  if (result?.hook_id !== hookId || !Array.isArray(result.calls)) return null;
  const { rows, ...page } = pageOf(result.calls, callOf, result);
  return { hookId, calls: rows, ...page };
}

/** Elapsed time from `fromMs` to the bridge's `nowMs`, at most two units. */
export function ageText(fromMs, nowMs) {
  const minutes = Math.max(0, Math.floor((nowMs - fromMs) / 60_000));
  if (minutes < 1) return "under 1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`.replace(/ 0m$/, "");
  return `${Math.floor(hours / 24)}d ${hours % 24}h`.replace(/ 0h$/, "");
}

/** A UTC wall time, to the minute. */
export const utcText = ms => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
