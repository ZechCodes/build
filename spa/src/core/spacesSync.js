// Sync is the only network owner. Capture both the authenticated document and
// the opening before asking a bridge for a key or sending it to another one.
import { App } from "../appState.js";
import { bridgeAdapter, onBridgeGreeted } from "./changeEvents.js";
import { liveContexts } from "./deviceContexts.js";
import { refreshFeed, subscribeFeed } from "./taskFeed.js";
import { bindSpaces, completedRepairs, lockSpaces, observeAssignments, publishSpaces, rememberSpaceSupport, spaceState } from "./spaces.js";
import { cannotUnlock, checkedDocument, encryptSpaces, initialSpaces, resolveKey } from "./spacesCrypto.js";
import { onSyncReturn, whenVisible } from "./visibility.js";

const stale = () => new Error("Spaces changed elsewhere. Reopen this dialog and try again.");
const unavailable = () => new Error("Reconnect to a bridge that supports spaces.");
let queue = Promise.resolve();

function serialize(work) {
  const next = queue.then(work);
  queue = next.catch(() => {});
  return next;
}

function capture() {
  const { account } = spaceState();
  const epoch = App.accountEpoch;
  const check = () => {
    if (!account || spaceState().account !== account || App.accountEpoch !== epoch) throw unavailable();
  };
  return { account, check };
}

function connected(device, session) {
  const adapter = bridgeAdapter(device);
  if (!adapter?.capabilities.spaces?.v1) throw unavailable();
  const check = () => {
    session.check();
    if (bridgeAdapter(device) !== adapter) throw unavailable();
  };
  async function call(method, params) {
    check();
    const result = await adapter.call(method, params);
    check();
    return result;
  }
  async function read() {
    const result = await call("space.key_get", {});
    if (result.account_id !== session.account) throw unavailable();
    async function install(key) {
      const reply = await call("space.key_install", { account_id: session.account, key });
      if (reply.account_id !== session.account || !reply.key) throw cannotUnlock();
      bridge.key = reply.key;
      return reply.key;
    }
    const bridge = { key: result.key, install, device, call };
    return bridge;
  }
  return { call, read };
}

async function readKeys(session, needKey) {
  const reads = [];
  for (const { deviceId } of liveContexts()) {
    const adapter = bridgeAdapter(deviceId);
    if (!adapter) continue;
    const supported = Boolean(adapter.capabilities.spaces?.v1);
    rememberSpaceSupport(deviceId, supported);
    if (supported && needKey) reads.push(connected(deviceId, session).read());
  }
  const results = await Promise.allSettled(reads);
  session.check();
  return results.filter(result => result.status === "fulfilled").map(result => result.value);
}

async function settings(session, body) {
  session.check();
  const response = await fetch("/api/spaces", {
    method: body ? "PUT" : "GET", cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json", "X-Build-Account": session.account },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  session.check();
  if (response.status === 409) throw stale();
  if (!response.ok) throw new Error("Could not sync spaces. Try again later.");
  const result = await response.json();
  session.check();
  return result;
}

async function repair({ call, device }, deletedIds) {
  if (!deletedIds.length) return;
  const { projects } = await call("project.list", {});
  const stale = projects.filter(row => deletedIds.includes(row.space_id));
  let complete = true;
  for (const row of stale) {
    try {
      await call("project.set_space", { project_id: row.project_id, space_id: "default", if_space_id: row.space_id });
    } catch {
      // A concurrent move or failed write must not block unrelated projects.
      complete = false;
    }
  }
  if (stale.length) await refreshFeed(device);
  return complete;
}

async function reconcile(session, bridges, doc, revision) {
  if (!doc.deletedIds.length) return;
  const results = await Promise.allSettled(bridges.map(bridge => repair(bridge, doc.deletedIds)));
  session.check();
  const done = new Set(bridges.filter((_, i) => results[i].value === true).map(b => b.device));
  if (done.size && App.devices.every(device => done.has(device.id))) completedRepairs(revision);
}

function lock(session) {
  session.check();
  lockSpaces();
  throw cannotUnlock();
}

async function load(session, edit) {
  const record = await settings(session);
  const { revision } = record;
  if (!Number.isSafeInteger(revision) || revision < spaceState().revision) return lock(session);
  const bridges = await readKeys(session, edit || revision > 0);
  if (!revision && record.ciphertext === null && !edit) {
    return { doc: initialSpaces(), bridges, revision };
  }
  if (!bridges.length && revision === spaceState().revision) throw unavailable();
  const resolved = await resolveKey(session.account, record, bridges).catch(() => lock(session));
  session.check();
  if (revision < spaceState().revision) throw stale();
  return { ...resolved, revision, bridges };
}

async function synchronize(session) {
  const { account } = session;
  const { doc, revision, bridges } = await load(session, false);
  const cached = spaceState();
  if (!cached.known || cached.locked || revision > cached.revision) publishSpaces(account, doc, revision);
  await reconcile(session, bridges, doc, revision);
}

export function syncSpaces() {
  const session = capture();
  return serialize(() => synchronize(session)).catch(() => {}); // Offline preserves the last good cache.
}

async function commit(session, expected, update) {
  const { account } = session;
  if (expected !== spaceState().revision) throw stale();
  const { doc, key, revision, bridges } = await load(session, true);
  if (expected !== revision) {
    publishSpaces(account, doc, revision);
    throw stale();
  }
  const result = update(doc);
  const ciphertext = await encryptSpaces(account, revision + 1, key, doc);
  const saved = await settings(session, { revision, ciphertext });
  if (saved.revision !== revision + 1) throw stale();
  publishSpaces(account, doc, saved.revision);
  // Only a committed key may leave the first bridge. A concurrent install
  // returns its own winner and never overwrites a different resident key.
  await Promise.allSettled(bridges.filter(b => !b.key).map(b => b.install(key)));
  await reconcile(session, bridges, doc, saved.revision);
  return result;
}

function edit(expected, update) {
  const session = capture();
  return serialize(() => commit(session, expected, update)).catch(error => {
    void syncSpaces();
    throw error;
  });
}

function save({ id, name, icon }, expected) {
  return edit(expected, doc => {
    const old = doc.spaces.find(row => row.id === id);
    if (id && !old) throw stale();
    const order = old?.order ?? doc.spaces.at(-1).order + 1;
    const row = { id: id || crypto.randomUUID(), name: name.trim(), icon, order };
    if (old) Object.assign(old, row);
    else doc.spaces.push(row);
    checkedDocument(doc);
    return row;
  });
}

function remove(id, expected) {
  if (id === "default") throw new Error("Default cannot be deleted.");
  return edit(expected, doc => {
    if (!doc.spaces.some(row => row.id === id)) throw stale();
    doc.spaces = doc.spaces.filter(row => row.id !== id);
    doc.deletedIds.push(id);
  });
}

async function assign(device, project, id) {
  const state = spaceState();
  if (state.locked || !state.spaces.some(row => row.id === id)) throw cannotUnlock();
  await connected(device, capture()).call("project.set_space", { project_id: project, space_id: id });
  await refreshFeed(device);
}

export function startSpaceSync() {
  if (!spaceState().account) return () => {};
  const unbind = bindSpaces({ save, remove, assign });
  const unsubscribe = subscribeFeed(observeAssignments, { allSpaces: true });
  const greeting = onBridgeGreeted(device => {
    rememberSpaceSupport(device, Boolean(bridgeAdapter(device)?.capabilities.spaces?.v1));
    void syncSpaces();
  });
  const resume = onSyncReturn(syncSpaces);
  const timer = setInterval(whenVisible(syncSpaces), 30000);
  void syncSpaces();
  return () => { clearInterval(timer); greeting(); resume(); unsubscribe(); unbind(); };
}
