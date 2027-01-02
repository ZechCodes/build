// One cache transaction replaces a device's directory and the PNGs it references.
// The same owner on another device, or a sibling sharing its badge hue, is distinct.
import { createDeviceRecordMirror } from "./deviceRecordMirror.js";
import { readCanonicalCached, subscribeCache } from "./localCache.js";

const EMPTY = Object.freeze({ supported: false, icons: [] });
const DEFAULT = Object.freeze({ kind: "default" });
export const iconsAddress = deviceId => ({ deviceId, entityId: "", kind: "identity-icons" });
export const iconOwner = (projectId, agentId = "") => JSON.stringify([projectId, agentId]);
export const ownerOf = icon => iconOwner(icon.project_id, icon.agent_id);
export const revisionOf = icon => JSON.stringify([ownerOf(icon), icon.revision]);

const mirror = createDeviceRecordMirror({
  read: async deviceId => (await readCanonicalCached(iconsAddress(deviceId)))?.value,
  subscribe: (deviceId, listener) => subscribeCache(iconsAddress(deviceId), listener),
  empty: EMPTY,
});
export const loadIcons = mirror.load;
export const iconsSupported = deviceId => mirror.get(deviceId).supported === true;
export const watchAllIcons = mirror.onChange;
export const watchIcons = (id, fn) => watchAllIcons(deviceId => { if (id === deviceId) fn(); });

const indexes = new WeakMap();
function lookup(record) {
  if (!indexes.has(record)) indexes.set(record, new Map(record.icons.map(icon => [ownerOf(icon), icon])));
  return indexes.get(record);
}
export function iconChoice(deviceId, projectId, agentId) {
  return lookup(mirror.get(deviceId)).get(iconOwner(projectId, agentId)) ?? DEFAULT;
}

// URLs belong to this page only. Never put them on the wire or in IndexedDB.
const urls = new Map();
export function iconImageUrl(deviceId, projectId, agentId) {
  const icon = iconChoice(deviceId, projectId, agentId);
  if (!icon.bytes?.length || icon.kind !== "image") return "";
  if (!urls.has(deviceId)) urls.set(deviceId, new Map());
  const held = urls.get(deviceId);
  const key = revisionOf(icon);
  if (!held.has(key)) {
    const blob = new Blob([icon.bytes], { type: "image/png" });
    held.set(key, URL.createObjectURL(blob));
  }
  return held.get(key);
}

watchAllIcons(deviceId => {
  const held = urls.get(deviceId);
  if (!held) return;
  const live = new Set(mirror.get(deviceId).icons.filter(icon => icon.bytes).map(revisionOf));
  for (const [key, url] of held) {
    if (live.has(key)) continue;
    if (url) URL.revokeObjectURL(url);
    held.delete(key);
  }
  if (!held.size) urls.delete(deviceId);
});

export function failedIconUrl(src) {
  for (const [deviceId, held] of urls) {
    for (const [key, url] of held) {
      if (!url || src !== url) continue;
      held.set(key, "");
      URL.revokeObjectURL(url);
      return deviceId;
    }
  }
}
