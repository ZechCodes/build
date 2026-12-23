// How often opening the model picker asks a machine for its catalog again:
// once a minute, per device and account, whichever tab opened it and across
// reloads. The claim is a cache record, so it goes with the account's cache.

import { mergeCachedAtomically } from "./localCache.js";

export const OPEN_REFRESH_MS = 60_000;

export const modelsAskedAddress = (deviceId) => ({ deviceId, entityId: "", kind: "models-asked" });

/** A stamp from the future is a clock that has since been set back. */
const recent = (at, now) => now - at >= 0 && now - at < OPEN_REFRESH_MS;

/** Answers `claim(force)`: whether this open may ask, which it may then be the
 *  only one to do for a minute. */
export function createRefreshClaim(deviceId) {
  let lastAt = NaN; // what this tab claimed, for a browser that keeps no cache
  return async (force = false) => {
    const now = Date.now();
    let claimed = false;
    const settle = (at) => {
      claimed = force || !recent(at, now);
      return claimed ? { at: now } : null;
    };
    const committed = await mergeCachedAtomically(modelsAskedAddress(deviceId), (held) => settle(held?.at), { reportCommit: true });
    if (!committed) settle(lastAt);
    if (claimed) lastAt = now;
    return claimed;
  };
}
