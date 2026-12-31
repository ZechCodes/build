// Reading a project's records from its device into the cache: the address, the
// request that ends in a cache write or in nothing, and the bound on how many
// of a kind are kept.

import { canAnswer, deviceContextIdentity, knownDeviceContext } from "./deviceContexts.js";
import { readDeviceMethodSupport } from "./deviceMethodSupport.js";
import { cachedRecords, deleteCached } from "./localCache.js";

/** Addresses of one kind of record within a project. */
export const addressIn = (kind) => ({ deviceId, projectId }, sub = "") => ({ deviceId, entityId: projectId, kind, sub: String(sub) });

/** What became of a request: whether its answer was kept, and what went wrong
 *  if the device refused it. A device that cannot be asked is neither. */
export const NOT_ASKED = Object.freeze({ answered: false, error: null });
export const ANSWERED = Object.freeze({ answered: true, error: null });

async function served(context, deviceId, method) {
  if (!canAnswer(context)) return false;
  return Boolean((await readDeviceMethodSupport(deviceId))?.methods.includes(method));
}

/** Ask the project's device, and hand the answer to `keep` unless the device
 *  or the account changed while it was answering. */
export async function ask({ deviceId, projectId }, method, params, keep, needs = method, options) {
  const context = knownDeviceContext(deviceId);
  if (!(await served(context, deviceId, needs))) return NOT_ASKED;
  const asked = deviceContextIdentity(deviceId);
  const assertCurrent = options?.assertCurrent ?? (() => {});
  try {
    assertCurrent();
    const request = { project_id: projectId, ...params };
    const answer = await (options ? context.rpc(method, request, options) : context.rpc(method, request));
    assertCurrent();
    if (deviceContextIdentity(deviceId) !== asked || !context.active()) return NOT_ASKED;
    await keep(answer);
    return ANSWERED;
  } catch (error) {
    return { answered: false, error };
  }
}

/** Drop all but the `limit` records of one kind written last. */
export async function keepNewest(address, limit) {
  const { deviceId, entityId, kind } = address;
  const records = await cachedRecords({ deviceId, entityId, kind });
  if (records.length <= limit) return;
  const oldest = records.sort((one, other) => other.at - one.at).slice(limit);
  await deleteCached(oldest.map((record) => record.address));
}
