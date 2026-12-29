const bytes = (text) => new TextEncoder().encode(text).byteLength;
const id = /^[A-Za-z0-9_-]{1,64}$/u;
const MAX_CALLS = 8;
const MAX_SEEN = 1024;
const MAX_PAYLOAD = 4096;
const MAX_WORK_MS = 12_000;
const callKind = "response.function_call_arguments.done";
const retireKind = "build.call_retired";
const tooLongKind = "build.results_too_long";
const invalid = () => { throw new Error("protocol"); };
/** The bridge cancels a call when it hears the user speak or the model withdraws
 * it. The app's own "cancelled" means the session ended, so this gets its own name. */
const reasons = new Map([["cancelled", "interrupted"], ["expired", "expired"]]);
const permissionDecisions = new Set(["asked", "approved", "declined", "withdrawn"]);

export const toolFrame = (frame) => frame.kind === callKind || frame.kind === retireKind || frame.kind === tooLongKind;
const isId = (value) => typeof value === "string" && id.test(value);

const validArgs = (args) => args && typeof args === "object" && !Array.isArray(args)
  && bytes(JSON.stringify(args)) <= MAX_PAYLOAD;

const validBudget = (ms) => Number.isInteger(ms) && ms >= 1 && ms <= MAX_WORK_MS;
/** Marks the bridge puts on a call. Neither kind may change anything. */
const marks = ["unprompted", "incomplete"];
const marksOf = (frame) => marks.filter((mark) => Object.hasOwn(frame, mark));

function callOf(frame, offered) {
  if (!isId(frame.response_id) || !isId(frame.call_id) || !offered.has(frame.name)) invalid();
  if (!validArgs(frame.arguments) || !validBudget(frame.remaining_ms)) invalid();
  const given = marksOf(frame);
  if (given.some((mark) => frame[mark] !== true)) invalid();
  return { id: frame.call_id, responseId: frame.response_id, name: frame.name, arguments: frame.arguments, remainingMs: frame.remaining_ms,
    ...Object.fromEntries(given.map((mark) => [mark, true])) };
}

function outputOf(value) {
  let output;
  try { output = JSON.stringify(value); } catch { /* Use the bounded error result. */ }
  return output && bytes(output) <= MAX_PAYLOAD ? output : '{"status":"error","code":"tool_result_unavailable"}';
}

/** The dispatcher budgets work. The bridge retires calls when their provider
 * lifetime ends. Keep the one wire reply available until the tool finishes: a
 * withdrawn call still says how it ended, because it may have been too late. */
export function createToolFrames({ tools, onToolCall, onToolRetired, onResultsTooLong, live, settleStopped = false, approvals, localDebug, debug, send }) {
  const offered = new Set((tools ?? []).map(({ name }) => name));
  const seen = new Set();
  const pending = new Set();
  const withdrawn = new Set();
  const asking = new Set();

  function retire(callId, reason) {
    if (!pending.delete(callId)) return;
    if (reason === "interrupted") withdrawn.add(callId);
    onToolRetired?.(callId, reason);
  }

  function drop(callId) {
    withdrawn.delete(callId);
    retire(callId, "cancelled");
  }

  const owesAnswer = (callId) => pending.delete(callId) || withdrawn.delete(callId);

  /** Names every call that waits for the user on the screen, and nothing else.
   * The first, empty list says that this page tells. */
  function tellApprovals() {
    if (approvals && live()) send({ kind: "build.approvals", waiting: [...asking] });
  }

  function permission(callId, decision) {
    const open = pending.has(callId);
    if (localDebug === true && open && permissionDecisions.has(decision)) {
      debug({ kind: "build.debug.permission", call_id: callId, decision });
    }
    if (decision !== "asked" && asking.delete(callId)) tellApprovals();
    if (decision === "asked" && open) {
      asking.add(callId);
      tellApprovals();
    }
  }

  /** `onToolCall` returns undefined when it ended the turn instead of answering. */
  async function dispatch(call) {
    if (approvals || localDebug === true) call.onPermission = (decision) => permission(call.id, decision);
    let value;
    try { value = await onToolCall?.(call); }
    catch { value = { status: "error", code: "tool_failed" }; }
    if (value === undefined && !settleStopped) return drop(call.id);
    if (value === undefined) value = { error: "interrupted" };
    if (!live() || !owesAnswer(call.id)) return;
    send({ kind: "conversation.item.create", item: {
      type: "function_call_output", call_id: call.id, output: outputOf(value),
    } });
  }

  function receive(frame, only) {
    if (frame.kind === tooLongKind) {
      only(frame, []);
      return onResultsTooLong?.();
    }
    if (frame.kind === retireKind) {
      only(frame, ["call_id", "reason"]);
      if (!seen.has(frame.call_id) || !reasons.has(frame.reason)) invalid();
      return retire(frame.call_id, reasons.get(frame.reason));
    }
    only(frame, ["response_id", "call_id", "name", "arguments", "remaining_ms", ...marksOf(frame)]);
    const call = callOf(frame, offered);
    if (seen.has(call.id) || seen.size >= MAX_SEEN || pending.size >= MAX_CALLS) invalid();
    seen.add(call.id);
    pending.add(call.id);
    void dispatch(call);
  }

  function close() {
    for (const callId of [...pending, ...withdrawn]) drop(callId);
  }

  return { receive, tellApprovals, close };
}
