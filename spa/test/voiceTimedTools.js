import { vi } from "vitest";
import { createRequestLimits } from "../src/core/voiceAgent/requestLimits.js";
import { createToolDispatch } from "../src/core/voiceAgent/toolDispatch.js";

const LIMIT_MS = 11_987;
/** A pause for the user leaves a call part of its time, never a round number. */
const isTheLimit = (ms) => ms === LIMIT_MS || (ms > 10_000 && ms < LIMIT_MS && !Number.isInteger(ms));

/** Runs calls as a live session does, each a request of its own unless it repeats
 * the last one. Time ends when the test calls `timeUp`, however slow the machine is. */
export function timedTools(handler) {
  const session = new AbortController();
  const startTimer = globalThis.setTimeout;
  const timers = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation((run, ms, ...rest) => {
    if (!isTheLimit(ms)) return startTimer(run, ms, ...rest);
    timers.push(run);
    return undefined;
  });
  let held = false;
  const tools = createToolDispatch({ handler, signal: session.signal, isLive: () => true, isHeld: () => held, isRegistered: () => true });
  let calls = 0;
  let limits;
  function run(name, args, heard) {
    const call = { id: `call-${calls += 1}`, name, arguments: args, remainingMs: LIMIT_MS, spokenSince: performance.now(), ...heard };
    return limits.run(call, (request) => tools.dispatch({ ...call, request }));
  }
  return {
    call(...call) {
      limits = createRequestLimits({ onStop: () => {} });
      return run(...call);
    },
    /** One more call of the same request. */
    again: run,
    timeUp: () => { for (const expire of timers.splice(0)) expire(); },
    replaced: () => tools.cancelAll("cancelled"),
    hold: () => { held = true; tools.cancelAll("held"); },
    retired: (reason) => tools.retire(`call-${calls}`, reason),
  };
}

/** Holds back what `operation` answers until `release`, once it has been asked. */
export function slowly(operation, isHeld = () => true) {
  const asked = Promise.withResolvers();
  const released = Promise.withResolvers();
  return {
    asked: asked.promise, release: released.resolve,
    answer: async (params) => {
      const reply = await operation(params);
      if (!isHeld(params)) return reply;
      asked.resolve(params);
      const { lost } = (await released.promise) ?? {};
      if (lost) throw lost;
      return reply;
    },
  };
}
