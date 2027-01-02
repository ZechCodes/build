// Synchronous first paint. Only the document and last choice cross windows.
// An existing window never follows another window's selection.
import { notifyEach } from "./notifyEach.js";
import { authenticatedAccountId } from "./accountIdentity.js";
import { checkedDocument, initialSpaces } from "./spacesCrypto.js";
import { deletePushKey, rememberPushSpace } from "../pushKeys.js";

const listeners = new Set();
let held;
let writer;
let stopSync;
const cacheKey = account => "build.spaces.v1:" + account;
const openKey = account => "build.spaces.open:" + account;
const supportKey = (account, device) => "build.spaces.support:" + account + ":" + device;

function get(store, key) {
  try { return globalThis[store].getItem(key); } catch { return null; }
}

function put(store, key, value) {
  try { globalThis[store].setItem(key, value); return true; } catch { return false; }
}

function load(account) {
  const text = get("localStorage", cacheKey(account));
  if (text) {
    try {
      const cached = JSON.parse(text);
      if (Number.isSafeInteger(cached.revision) && cached.revision >= 0) {
        return { ...checkedDocument(cached), known: true, revision: cached.revision, locked: Boolean(cached.locked) };
      }
    } catch { /* Never treat a damaged document as a fresh writable one. */ }
  }
  return { ...initialSpaces(), revision: 0, locked: Boolean(text) };
}

function windowSelection(key) {
  // A popup gets a copy of its opener's sessionStorage. Only reuse that
  // window's own choice on reload or history traversal.
  const copied = globalThis.opener && performance.getEntriesByType("navigation")[0]?.type === "navigate";
  return (!copied && get("sessionStorage", key)) || get("localStorage", key) || "default";
}

export function spaceState() {
  const account = authenticatedAccountId();
  if (held && held.account === account) return held;
  const key = openKey(account);
  const openId = account ? windowSelection(key) : "default";
  if (account) put("sessionStorage", key, openId);
  held = { account, openId, ...(account ? load(account) : { ...initialSpaces(), revision: 0, locked: true }) };
  return held;
}

export function readSpaces() {
  const { spaces, openId, revision, locked } = spaceState();
  return { spaces, openId, revision, locked };
}

export function subscribeSpaces(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const projectSpaceId = project => project?.space_id ?? "default";
export const supportsSpaces = device => get("localStorage", supportKey(spaceState().account, device)) === "1";

function announce() {
  notifyEach(listeners, readSpaces());
}

export function rememberSpaceSupport(device, supported) {
  if (supportsSpaces(device) === supported) return;
  put("localStorage", supportKey(spaceState().account, device), supported ? "1" : "0");
  announce();
}

export function pushSpaceState() {
  const state = spaceState();
  const { account, openId, spaces, deletedIds, locked } = state;
  const settled = deletedIds.length === 0 || state.repaired === state.revision;
  const defaultOnly = Boolean(state.known && !locked && spaces.length === 1 && settled && !state.outside);
  return { account, openId, locked, defaultOnly };
}

// Keep tombstones for returning bridges even after the known projects moved.
// No names, project IDs or device IDs need to go to the push worker.
export function observeAssignments({ projects }) {
  const state = spaceState();
  const outside = projects.some(project => projectSpaceId(project) !== "default");
  if (outside === state.outside) return;
  state.outside = outside;
  mirror();
}

export function completedRepairs(revision) {
  const state = spaceState();
  if (state.revision !== revision || state.repaired === revision) return;
  state.repaired = revision;
  mirror();
}

function mirror() {
  const state = pushSpaceState();
  if (!state.account) return;
  state.openId = get("localStorage", openKey(state.account)) || state.openId;
  void rememberPushSpace(state).catch(() => {});
}

export function openSpace(id) {
  if (typeof id !== "string" || !id) throw new Error("Invalid space.");
  const state = spaceState();
  state.openId = id;
  if (state.account) {
    put("sessionStorage", openKey(state.account), id);
    put("localStorage", openKey(state.account), id);
  }
  mirror();
  announce();
}

function adopt(record) {
  const state = spaceState();
  if (record.revision < state.revision) return;
  Object.assign(state, record, { known: true });
  if (record.deletedIds.includes(state.openId)) openSpace("default");
  else announce();
}

// Other windows may have access to a different set of bridges.
export function lockSpaces() {
  const state = spaceState();
  if (state.locked) return;
  state.locked = true;
  mirror();
  announce();
}

export function publishSpaces(account, doc, revision) {
  if (spaceState().account !== account || revision < Math.max(load(account).revision, held.revision)) return;
  const record = { ...checkedDocument(doc), revision, locked: false };
  const saved = put("localStorage", cacheKey(account), JSON.stringify(record));
  adopt(record);
  mirror();
  if (!saved) throw new Error("Spaces could not be cached on this browser. Check available storage.");
}

function clearSpaceEntries(store) {
  try {
    const storage = globalThis[store];
    for (const key of Object.keys(storage)) {
      if (/^build\.spaces\./.test(key)) storage.removeItem(key);
    }
  } catch { /* Storage may be unavailable in a restricted browser. */ }
}

export function wipeSpaces() {
  if (held) held.disposed = true;
  stopSync?.();
  held = undefined;
  writer = undefined;
  clearSpaceEntries("localStorage");
  clearSpaceEntries("sessionStorage");
  void deletePushKey("spaces:last").catch(() => {});
}

export function bindSpaces(actions, stop) {
  writer = actions;
  stopSync = stop;
  const state = spaceState();
  if (!state.account) return;
  mirror();
  const storage = event => {
    if (state !== spaceState()) return;
    if (event.key === cacheKey(state.account)) {
      if (event.newValue === null) return wipeSpaces();
      adopt(load(state.account));
    }
    if (event.key?.startsWith(supportKey(state.account, ""))) announce();
  };
  const reply = event => {
    if (event.data?.type === "build.spaces.query") event.ports[0]?.postMessage(pushSpaceState());
  };
  // Browser logout leaves the SPA for the server's confirmation form.
  const leaving = event => {
    if (event.target.closest?.('a[href="/auth/logout"]')) wipeSpaces();
  };
  globalThis.document?.addEventListener?.("click", leaving, true);
  globalThis.addEventListener("storage", storage);
  globalThis.navigator?.serviceWorker?.addEventListener("message", reply);
  return () => {
    stopSync = undefined;
    writer = undefined;
    globalThis.document?.removeEventListener?.("click", leaving, true);
    globalThis.removeEventListener("storage", storage);
    globalThis.navigator?.serviceWorker?.removeEventListener("message", reply);
  };
}

function actions() {
  if (!writer) throw new Error("Connect a bridge to edit spaces.");
  return writer;
}

export async function saveSpace(row, revision) { return actions().save(row, revision); }
export async function deleteSpace(id, revision) { return actions().remove(id, revision); }
export async function setProjectSpace(device, project, id) { return actions().assign(device, project, id); }
