// The stand-in for core/changeEvents.js: every export the real module has,
// answering as a bridge nobody greeted and hearing nothing. A suite replaces
// the exports it is about and inherits the rest, so a module that starts
// reading another export still finds one:
//
//   vi.mock("../src/core/changeEvents.js", async () =>
//     (await import("./changeEventsFixture.js")).changeEventsDouble({
//       bridgeCapabilities: () => ({ changes: { subscriptions: true } }),
//     }));
//
// changeEventsFixture.test.js holds this list to the real module's exports.
import { PRE_ALPHA_API_VERSION, SPA_API_RANGE } from "../src/core/bridgeApi/index.js";

const REAL_MODULE = "core/changeEvents.js";
const stopHearing = () => {};
const hearNothing = () => stopHearing;

/** No capability table is copied here to drift from the real one: a suite
 *  whose subject reads capabilities says which ones it should see. */
function unstatedCapabilities() {
  throw new Error("changeEventsDouble: the code under test read bridgeCapabilities; pass the capabilities it should see");
}

const UNGREETED = Object.freeze({
  SPA_API_RANGE,
  armChangeEvents: () => false,
  disarmChangeEvents: () => {},
  endSubscriptionOpening: () => {},
  changeEventsArmed: () => false,
  bridgeApiVersion: () => PRE_ALPHA_API_VERSION,
  bridgeAdapter: () => null,
  bridgeCapabilities: unstatedCapabilities,
  resetChangeEvents: () => {},
  subscriptionsActive: () => false,
  onSubscriptionsChange: hearNothing,
  onSubscriptionHeld: hearNothing,
  subscriptionsSettled: async () => {},
  subscriptionsSettledFor: async () => {},
  watchChanges: () => ({ dispose() {} }),
  watchSecretInventory: hearNothing,
  dispatchChangeEvent: () => false,
  refetchEverything: () => {},
  greetBridge: async () => false,
  requestSessionHello: async () => null,
  onBridgeGreeted: hearNothing,
});

function refuseUnrealReplacement([name, replacement]) {
  if (!Object.hasOwn(UNGREETED, name)) throw new Error(`${REAL_MODULE} has no export "${name}"`);
  const realType = typeof UNGREETED[name];
  if (typeof replacement !== realType) {
    throw new Error(`${REAL_MODULE} exports "${name}" as a ${realType}, not a ${typeof replacement}`);
  }
}

/** The whole module as a `vi.mock` factory's answer, with `replacements` over
 *  the ungreeted defaults. A replacement the real module has no export for is
 *  refused, so a renamed export cannot leave a dead override behind. */
export function changeEventsDouble(replacements = {}) {
  Object.entries(replacements).forEach(refuseUnrealReplacement);
  return { ...UNGREETED, ...replacements };
}
