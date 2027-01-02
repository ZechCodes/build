// The account and the *resulting* CAS revision are authenticated, never supplied
// by the encrypted JSON. Browser storage only gets the validated document.
import { base64OfBytes, bytesOfBase64 } from "./base64.js";

const utf8 = new TextEncoder();
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const spaceId = id => id === "default" || typeof id === "string" && uuid.test(id);
export const initialSpaces = () => ({
  version: 1, deletedIds: [],
  spaces: [{ id: "default", name: "Default", icon: { kind: "default" }, order: 0 }],
});

function validIcon(icon) {
  if (!icon) return false;
  if (icon.kind === "default") return true;
  if (icon.kind === "emoji") return typeof icon.emoji === "string" && icon.emoji.length > 0 && icon.emoji.length <= 64;
  return icon.kind === "image" && typeof icon.png_base64 === "string" && icon.png_base64.length <= 131072
    && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(icon.png_base64);
}

function validRow(row) {
  return spaceId(row?.id) && typeof row.name === "string" && row.name.trim() && row.name.length <= 100
    && validIcon(row.icon) && Number.isSafeInteger(row.order) && row.order >= 0;
}

export function checkedDocument({ version, spaces, deletedIds = [] }) {
  const invalid = new Error("Cannot read these spaces. Check your bridge or update Build.");
  if (version !== 1 || !Array.isArray(spaces) || !spaces.every(validRow)) throw invalid;
  if (!Array.isArray(deletedIds) || !deletedIds.every(spaceId) || deletedIds.includes("default")) throw invalid;
  const ids = new Set([...spaces.map(row => row.id), ...deletedIds]);
  if (!ids.has("default") || ids.size !== spaces.length + deletedIds.length) throw invalid;
  return { version, spaces: [...spaces].sort((a, b) => a.order - b.order), deletedIds };
}

function aes(key, usage) {
  const bytes = bytesOfBase64(key);
  if (bytes.length !== 32) throw new Error("Invalid space key.");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);
}

const params = (account, revision, iv) => ({
  name: "AES-GCM", iv, additionalData: utf8.encode(JSON.stringify(["build.spaces.v1", account, revision])),
});

export async function encryptSpaces(account, revision, key, doc) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = utf8.encode(JSON.stringify(checkedDocument(doc)));
  const sealed = await crypto.subtle.encrypt(params(account, revision, iv), await aes(key, "encrypt"), plaintext);
  const bytes = new Uint8Array(iv.length + sealed.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(sealed), iv.length);
  if (bytes.length > 786432) throw new Error("Spaces are too large. Try using fewer image icons.");
  return base64OfBytes(bytes);
}

export async function decryptSpaces(account, revision, key, ciphertext) {
  const bytes = bytesOfBase64(ciphertext);
  const data = await crypto.subtle.decrypt(params(account, revision, bytes.slice(0, 12)), await aes(key, "decrypt"), bytes.slice(12));
  return checkedDocument(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)));
}

export const cannotUnlock = () => new Error("Connect a bridge that holds the key for these spaces.");

// Initial installs are exclusive on the bridge. Across disjoint sets of
// bridges the server's first successful CAS selects the authoritative key.
// Never distribute a speculative candidate or replace a conflicting key.
export async function resolveKey(account, record, bridges) {
  const keys = new Set(bridges.map(bridge => bridge.key).filter(Boolean));
  if (record.revision === 0 && record.ciphertext === null) {
    if (keys.size > 1 || !bridges.length) throw cannotUnlock();
    const key = keys.size ? [...keys][0] : await bridges[0].install(base64OfBytes(crypto.getRandomValues(new Uint8Array(32))));
    return { key, doc: initialSpaces() };
  }
  for (const key of keys) {
    let doc;
    try { doc = await decryptSpaces(account, record.revision, key, record.ciphertext); }
    catch { continue; }
    await Promise.allSettled(bridges.filter(b => b.key === null).map(b => b.install(key)));
    return { key, doc };
  }
  throw cannotUnlock();
}
