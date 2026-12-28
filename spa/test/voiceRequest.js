import { createRequestLimits } from "../src/core/voiceAgent/requestLimits.js";

/** What a call may use of the session it runs in, when nothing cuts it short. */
export const steadyCall = (over) => ({ signal: new AbortController().signal, isCurrent: () => true, approved: () => {},
  sent: () => {}, wasSent: () => false, hasSent: () => false, repeats: () => {}, shares: () => {},
  waitForUser: (show) => show(), ...over });

/** Runs each call as a request of its own, as when the user speaks before every one. */
export const ownRequests = (handler) => (call, lifetime) => createRequestLimits({ onStop: () => {} })
  .run(call, (request) => handler({ ...call, request }, lifetime));
