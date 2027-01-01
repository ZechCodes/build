// Synchronize the device's icon directory independently of activity or the board.
import { App } from "../appState.js";
import { bridgeAdapter } from "./changeEvents.js";
import { mergeCachedAtomically, readCanonicalCached, recordWriteOf, writeCachedIfStill } from "./localCache.js";
import { iconsAddress, ownerOf, revisionOf } from "./iconStore.js";

export { iconChoice, iconImageUrl, iconsSupported, loadIcons, watchIcons } from "./iconStore.js";

const requests = new Map();
const scope = (project_id, agent_id) => agent_id ? { project_id, agent_id } : { project_id };

function imageBytes(data) {
  if (!data || data.length > 131072 || !data.startsWith("iVBORw0KGgo")) return null;
  return Uint8Array.from(atob(data), c => c.charCodeAt(0));
}

async function readImage(call, icon) {
  const { project_id, agent_id, revision } = icon;
  try {
    const reply = await call("icon.read", { ...scope(project_id, agent_id), revision });
    return imageBytes(reply.png_base64);
  } catch {
    // Leave this choice in place and retry on the next sync.
    return null;
  }
}

// Only icon.read may supply pixels. Keep the wire directory and write
// responses confined to the descriptor fields, even on a newer bridge.
function descriptor({ project_id, agent_id, kind, revision, emoji }) {
  return { ...scope(project_id, agent_id), kind, revision, ...(kind === "emoji" ? { emoji } : {}) };
}

function sameDirectory(before, value) {
  return before?.supported === value.supported && before.icons.length === value.icons.length
    && before.icons.every((icon, i) => revisionOf(icon) === revisionOf(value.icons[i]));
}

function withCachedImages(icons, before) {
  const images = new Map((before?.icons || []).filter(row => row.bytes).map(row => [revisionOf(row), row.bytes]));
  return icons.map(descriptor).map(icon => {
    const bytes = icon.kind === "image" && images.get(revisionOf(icon));
    return bytes ? { ...icon, bytes } : icon;
  });
}

async function fillImages(address, icons, call, current) {
  const missing = icons.filter(icon => icon.kind === "image" && !icon.bytes);
  for (let i = 0; current() && i < missing.length; i += 4) {
    const rows = missing.slice(i, i + 4);
    const bytes = await Promise.all(rows.map(icon => readImage(call, icon)));
    if (!bytes.some(Boolean)) continue;
    const loaded = new Map(rows.map((row, j) => [revisionOf(row), bytes[j]]));
    await mergeCachedAtomically(address, held => {
      if (!held?.supported || !current()) return null;
      let changed = false;
      const updated = held.icons.map(icon => {
        const data = loaded.get(revisionOf(icon));
        if (!data || icon.bytes) return icon;
        changed = true;
        return { ...icon, bytes: data };
      });
      return changed ? { ...held, icons: updated } : null;
    });
  }
}

function storeDirectory(address, before, value) {
  if (sameDirectory(before?.value, value)) return true;
  const guard = { address, written: recordWriteOf(before) };
  return writeCachedIfStill({ guard, puts: [{ address, value }] });
}

// A later greeting, invalidation or cache write wins, including one in another
// tab. Never resurrect a deleted owner from a request still in flight.
export async function refreshIcons(deviceId, call, active = () => true) {
  const request = {};
  requests.set(deviceId, request);
  const current = () => requests.get(deviceId) === request && active();
  const address = iconsAddress(deviceId);
  const before = await readCanonicalCached(address);
  if (!current()) return;
  const list = call ? (await call("icon.list", {})).icons : [];
  if (!current() || !Array.isArray(list)) return;
  const icons = withCachedImages(list, before?.value);
  const value = { supported: Boolean(call), icons };
  const accepted = await storeDirectory(address, before, value);
  if (!accepted || !current()) return;
  await fillImages(address, icons, call, current);
}

export function iconSession(deviceId) {
  const adapter = bridgeAdapter(deviceId);
  const epoch = App.accountEpoch;
  const active = () => bridgeAdapter(deviceId) === adapter && App.accountEpoch === epoch;
  const call = adapter?.capabilities.icons?.v1 ? adapter.call : null;
  return { call, active };
}

export async function saveIcon(deviceId, projectId, agentId, choice) {
  const { call, active } = iconSession(deviceId);
  if (!call) throw new Error("Connect to a bridge with icon support to save this change.");
  const owner = scope(projectId, agentId);
  const address = iconsAddress(deviceId);
  const before = await readCanonicalCached(address);
  if (!active()) throw new Error("Reconnect before saving this icon.");
  const { icon } = await call("icon.set", { ...choice, ...owner });
  if (!active()) return;
  // Use the confirmed revision immediately. Its pixels must come from the
  // bridge's canonical encoding, never from unverified input.
  const icons = (before?.value?.icons || []).filter(row => ownerOf(row) !== ownerOf(owner));
  if (icon) icons.push(descriptor(icon));
  await storeDirectory(address, before, { supported: true, icons });
  if (active()) await refreshIcons(deviceId, call, active).catch(() => {});
}
