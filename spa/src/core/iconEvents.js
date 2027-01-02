const listeners = new Set();
export function onIconsChangedPush(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function iconsChangedOn(deviceId) {
  for (const listener of listeners) listener(deviceId);
}
