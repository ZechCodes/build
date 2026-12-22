// The last machine reading each device gave (`device.metrics`), out of the
// cache. Views paint from here; core/deviceMetricsRefresh.js is what asks.

import { createDeviceProjection } from "./deviceCacheProjection.js";
import { writeCached } from "./localCache.js";

const projection = createDeviceProjection("device-metrics", (value) => (value?.reading ? value : null));

export const deviceMetricsAddress = projection.address;

/** `{ reading, receivedAt }` — the reply as it arrived, and this browser's
 *  clock when it did — or null when none is held. */
export const deviceMetricsOf = projection.of;

export const readDeviceMetrics = projection.read;

/** `fn(deviceId)` once a device's held reading has moved. Answers unsubscribe. */
export const onDeviceMetricsChanged = projection.onChanged;

export const writeDeviceMetrics = (deviceId, reading, receivedAt = Date.now()) =>
  writeCached(deviceMetricsAddress(deviceId), { reading, receivedAt });

/** How old a sample is now, in ms, or null when it was never taken. Its age on
 *  arrival comes from the bridge's own clock and the time since from ours, so
 *  two machines whose clocks disagree still agree on the age. */
export function sampleAgeMs({ reading, receivedAt }, sampledAt, now = Date.now()) {
  const onArrival = Date.parse(reading.now) - Date.parse(sampledAt ?? "");
  return Number.isNaN(onArrival) ? null : Math.max(0, onArrival) + Math.max(0, now - receivedAt);
}
