// A machine's past CPU, memory and drive readings: the bridge's
// device.metrics_history, held in the cache per device and range.
//
// A view paints from the cached record alone and asks the machine in the
// background; the answer reaches it through the cache. The record is
// `{ reply, problem }`: the last history the machine answered (or null), and
// why the newest ask brought none — "" when it did. A problem never takes the
// history away. A machine that could not be reached changes nothing.

import { bridgeAdapter } from "./changeEvents.js";
import { canAnswer, contextFor } from "./deviceContexts.js";
import { DASHBOARD_RANGES } from "./deviceDashboardRoute.js";
import { deviceMethodSupport, readDeviceMethodSupport } from "./deviceMethodSupport.js";
import { mergeCached, readCached, subscribeCache } from "./localCache.js";

export const HISTORY_RANGES = DASHBOARD_RANGES;
export const DEFAULT_HISTORY_RANGE = "24h";

export const HISTORY_METHOD = "device.metrics_history";

export const metricHistoryAddress = (deviceId, range) =>
  ({ deviceId, entityId: "", kind: "device-metric-history", sub: range });

const saidByBridge = (error) => typeof error?.code === "string" && error.code !== "unknown" && !error.timedOut;

const write = (deviceId, range, next) => mergeCached(metricHistoryAddress(deviceId, range), next);
const noteProblem = (deviceId, range, problem) =>
  write(deviceId, range, (held) => (held?.problem === problem ? null : { reply: held?.reply ?? null, problem }));

async function ask(deviceId, range) {
  const context = contextFor(deviceId);
  // Until the bridge greets, what it can answer is not known.
  if (!canAnswer(context) || !bridgeAdapter(deviceId)) return;
  await readDeviceMethodSupport(deviceId);
  if (!deviceMethodSupport(deviceId, HISTORY_METHOD)) return;
  try {
    const reply = await context.call(HISTORY_METHOD, { range });
    await write(deviceId, range, () => ({ reply, problem: "" }));
  } catch (error) {
    if (saidByBridge(error)) await noteProblem(deviceId, range, error.message || String(error));
  }
}

const asking = new Map();

/** Ask the machine for one range and cache the answer. Never throws; asks for
 *  the same range share one request. */
export function refreshMetricHistory(deviceId, range) {
  const key = JSON.stringify([deviceId, range]);
  if (!asking.has(key)) asking.set(key, ask(deviceId, range).catch(() => {}).finally(() => asking.delete(key)));
  return asking.get(key);
}

/** Call `listener` with the cached record now and after every change: null
 *  when there is none, else its value and `savedAt`. Answers the way to stop. */
export function watchMetricHistory(deviceId, range, listener) {
  const address = metricHistoryAddress(deviceId, range);
  let stopped = false;
  let newest = 0;
  const read = async () => {
    const mine = ++newest;
    const record = await readCached(address);
    if (stopped || mine !== newest) return;
    listener(record ? { ...record.value, savedAt: record.at } : null);
  };
  const unsubscribe = subscribeCache(address, () => void read());
  void read();
  return () => {
    stopped = true;
    unsubscribe();
  };
}
