// How far each bridge's clock is from this device's. Bridges stamp work with
// their own clock, so an instant here is read on theirs before the two are
// compared.
const ahead = new Map();

/** Note what a bridge's clock said in an answer that just arrived. */
export function noteBridgeClock(deviceId, nowMs) {
  if (Number.isFinite(nowMs)) ahead.set(deviceId, nowMs - Date.now());
}

/** This device's instant on a bridge's clock. A bridge that has not said its
 *  time is taken to agree with this device. */
export const bridgeTime = (deviceId, localMs) => localMs + (ahead.get(deviceId) ?? 0);

/** Tests: forget every clock. */
export const resetBridgeClocks = () => ahead.clear();
