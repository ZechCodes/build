import { createRequestLimits } from "../src/core/voiceAgent/requestLimits.js";

/** Runs each call as a request of its own, as when the user speaks before every one. */
export const ownRequests = (handler) => (call, lifetime) => createRequestLimits({ onStop: () => {} })
  .run(call, (request) => handler({ ...call, request }, lifetime));
