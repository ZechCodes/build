const bytes = (text) => new TextEncoder().encode(text).byteLength;
const id = /^[A-Za-z0-9_-]{1,64}$/u;
const MAX_CALLS = 8;
const MAX_SEEN = 1024;
const MAX_PAYLOAD = 4096;
const MAX_DEADLINE_MS = 12_000;
const callKind = "response.function_call_arguments.done";
const retireKind = "build.call_retired";
const invalid = () => { throw new Error("protocol"); };
const reasons = new Set(["cancelled", "expired"]);

export const toolFrame = (frame) => frame.kind === callKind || frame.kind === retireKind;
const isId = (value) => typeof value === "string" && id.test(value);

const validArgs = (args) => args && typeof args === "object" && !Array.isArray(args)
  && bytes(JSON.stringify(args)) <= MAX_PAYLOAD;

function callOf(frame, offered) {
  if (!isId(frame.response_id) || !isId(frame.call_id) || !offered.has(frame.name)) invalid();
  if (!validArgs(frame.arguments)) invalid();
  if (!Number.isInteger(frame.remaining_ms) || frame.remaining_ms < 1 || frame.remaining_ms > MAX_DEADLINE_MS) invalid();
  return { id: frame.call_id, name: frame.name, arguments: frame.arguments, remainingMs: frame.remaining_ms };
}

function outputOf(value) {
  let output;
  try { output = JSON.stringify(value); } catch { /* Use the bounded error result. */ }
  return output && bytes(output) <= MAX_PAYLOAD ? output : '{"status":"error","code":"tool_result_unavailable"}';
}

/** Only an offered call on this stream may produce a result. Its local timer
 * also contains providers that drop a retirement event. */
export function createToolFrames({ tools, onToolCall, onToolRetired, live }) {
  const offered = new Set((tools ?? []).map(({ name }) => name));
  const seen = new Set();
  const pending = new Map();

  function take(callId) {
    const token = pending.get(callId);
    if (token) { clearTimeout(token.timer); pending.delete(callId); }
    return token;
  }

  function retire(callId, reason) {
    if (take(callId)) onToolRetired?.(callId, reason);
  }

  async function reply(call, token, send) {
    let value;
    try { value = await onToolCall?.(call); }
    catch { value = { status: "error", code: "tool_failed" }; }
    if (!live() || pending.get(call.id) !== token) return;
    if (performance.now() >= token.deadline) return retire(call.id, "expired");
    if (value === undefined) return retire(call.id, "cancelled");
    const output = outputOf(value);
    take(call.id);
    send({ kind: "conversation.item.create", item: { type: "function_call_output", call_id: call.id, output } });
  }

  function receive(frame, only, send) {
    if (frame.kind === retireKind) {
      only(frame, ["call_id", "reason"]);
      if (!seen.has(frame.call_id) || !reasons.has(frame.reason)) invalid();
      return retire(frame.call_id, frame.reason);
    }
    only(frame, ["response_id", "call_id", "name", "arguments", "remaining_ms"]);
    const call = callOf(frame, offered);
    if (seen.has(call.id) || seen.size >= MAX_SEEN || pending.size >= MAX_CALLS) invalid();
    seen.add(call.id);
    const token = {
      deadline: performance.now() + call.remainingMs,
      timer: setTimeout(() => retire(call.id, "expired"), call.remainingMs),
    };
    pending.set(call.id, token);
    void reply(call, token, send);
  }

  function close() {
    for (const callId of pending.keys()) retire(callId, "cancelled");
  }

  return { receive, close };
}
