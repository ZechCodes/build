// Whether a device keeps levels, for a head that paints before its cached
// record is read. Until then the device's kind is unknown, and a guess would
// flash the other kind's control.
import { keepsAlerts, loadAlerts } from "./alertStore.js";

/** `onRead()` is called once the record has been read. The answer is `kept()`
 *  on a device that keeps levels, null on one that does not, and undefined
 *  until the cache has said. */
export function followDeviceLevels(deviceId, onRead) {
  let read = false;
  const settle = () => {
    read = true;
    onRead();
  };
  void loadAlerts([deviceId]).then(settle, settle);
  return (kept) => {
    if (keepsAlerts(deviceId)) return kept();
    return read ? null : undefined;
  };
}
