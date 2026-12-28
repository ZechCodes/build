import { refusedByBridge } from "../bridgeApi/index.js";
import { captureDeviceGreeting, knownDeviceContext } from "../deviceContexts.js";
import { displayText } from "./displayText.js";
import { LATE_CHANGE } from "./lateChange.js";
import { voicePermission } from "./permissionRows.js";
import { refused } from "./refusals.js";
import { watchVoiceSettings } from "./settings.js";

const policyRefusals = new Set(["ask", "denied", "stale"]);
const isAlways = (settings) => voicePermission(settings?.permissions, "submit_verdict") === "always";
const defaultSummary = { approve: "Approved.", request_changes: "Changes requested." };

/** The app's task-comment RPC acts as the authenticated device user, who is
 * a deciding reviewer regardless of the task's assigned reviewer. */
function reviewerOn(deviceId) {
  const context = knownDeviceContext(deviceId);
  if (context && !context.accountActive()) return refused("review_reviewer_unavailable");
  const greeting = captureDeviceGreeting(context);
  if (!greeting?.current()) return refused("review_device_disconnected");
  if (!greeting.capabilities?.reviews?.comments) return refused("review_submission_unavailable");
  return { context, greeting };
}

function sendScope({ context, greeting }, lifetime, policyCurrent) {
  if (!context.accountActive()) return refused("review_reviewer_unavailable");
  if (!policyCurrent) return refused("review_permission_changed");
  if (!greeting.current()) return refused("review_device_disconnected");
  return lifetime.current() ? null : { error: "stale" };
}

function verdictFailure(error, handoffStarted) {
  const failure = error ?? {};
  const { error_code, code, cause } = failure;
  if ((error_code ?? code) === "internal") return LATE_CHANGE;
  if (refusedByBridge(failure)) return refused("review_verdict_refused", displayText(failure.message, 255));
  const { uncertain } = cause ?? failure;
  return uncertain === true || (handoffStarted && uncertain !== false) ? LATE_CHANGE : refused("review_direct_not_sent");
}

async function postVerdict(reviewer, binding, args, body, lifetime, settings, account) {
  const { context } = reviewer;
  let policyCurrent = true;
  let handoffStarted = false;
  let refusal;
  const stop = watchVoiceSettings(account, (next) => {
    policyCurrent &&= next?.revision === settings.revision && next.enabled && !next.policyPending && isAlways(next);
  });
  const assertCurrent = () => {
    refusal = sendScope(reviewer, lifetime, policyCurrent);
    if (refusal) throw new Error(refusal.error);
    handoffStarted = true;
    lifetime.sent();
  };
  const { taskId, snapshot } = binding;
  try {
    const blocked = sendScope(reviewer, lifetime, policyCurrent);
    if (blocked) return blocked;
    // Once transport takes the verdict, keep listening for its answer even if voice stops.
    await context.rpc("tasks.comment", { task_id: taskId, body, opinion: { snapshot_id: snapshot.id, verdict: args.verdict } }, {
      assertCurrent, assertReplyCurrent: () => {},
    });
    return { status: "verdict_sent", revision: snapshot.number };
  } catch (error) {
    return refusal || verdictFailure(error, handoffStarted);
  } finally {
    stop();
  }
}

/** A direct verdict never claims a local draft or creates work to retry. The
 * second live read catches review changes before passing the exact snapshot to
 * the bridge, whose comment API can also record historical opinions. */
export async function directVerdict({ target, args, lifetime, account, commit, read, sameVerdictRevision }) {
  const body = args.summary?.trim() || defaultSummary[args.verdict];
  if (!body) return refused("review_reason_required");
  const { deviceId } = target;
  const reviewer = reviewerOn(deviceId);
  if (reviewer.error) return reviewer;
  const first = await read();
  const fresh = first.error ? first : await read();
  const result = await commit((settings) => {
    if (!isAlways(settings)) return refused("review_permission_changed");
    const latest = reviewerOn(deviceId);
    if (latest.error) return latest;
    if (!reviewer.greeting.current()) return refused("review_device_disconnected");
    const changed = first.error ? first : sameVerdictRevision(first.binding, fresh);
    return changed || postVerdict(latest, fresh.binding, args, body, lifetime, settings, account);
  });
  return policyRefusals.has(result.error) ? refused("review_permission_changed") : result;
}
