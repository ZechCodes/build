import { pullDeviceProjection } from "./scopedDeviceReads.js";
import { pushFence, pushedSince } from "./pushFence.js";
import { captureCachedRecord, mergeCachedRecordsTogether, readCached, recordWriteOf, subscribeCache, writeCached } from "./localCache.js";

export const deviceSettingsAddress = (deviceId = "") => ({ deviceId, entityId: "", kind: "settings" });
export const deviceModelsAddress = (deviceId = "") => ({ deviceId, entityId: "", kind: "models" });
export const projectSettingsAddress = (deviceId = "", projectId) => ({ deviceId, entityId: projectId, kind: "project-settings" });
export const deviceProjectsAddress = (deviceId = "") => ({ deviceId, entityId: "", kind: "device-projects" });
export const workspaceSettingsAddress = (deviceId = "", workspaceId) => ({ deviceId, entityId: workspaceId, kind: "workspace-settings" });
// Compaction invalidations update these records independently of a mounted
// settings reader, including from another tab before its announcement arrives.
const compactionSettingsKinds = new Set(["settings", "project-settings", "workspace-settings"]);
const captureSettingsRead = (address) => compactionSettingsKinds.has(address.kind) ? captureCachedRecord(address) : null;
const unchangedSettingsRead = (before, held, address, fence) => !pushedSince(address, fence)
  && (before === null || recordWriteOf(held) === recordWriteOf(before));

export const downloadsAddress = { deviceId: "", entityId: "", kind: "downloads" };

/** Mutation replies omit environment identity. Merge with the latest cached
 * row and publish both settings projections in one transaction. An optional
 * acceptance guard retains a caller's request-time cache/push fences. */
export function writeProjectSetting(deviceId, changed, { accept = () => true } = {}) {
  const projectId = changed.project_id;
  return mergeCachedRecordsTogether([projectSettingsAddress(deviceId, projectId), deviceProjectsAddress(deviceId)], ([held, list]) => {
    if (!accept(held)) return null;
    const projects = list?.value;
    const listed = Array.isArray(projects) ? projects.find(row => row.project_id === projectId) : null;
    const project = projectReplyWithIdentity({ ...listed, ...held?.value }, changed);
    return [project, withProjectRow(projects, project)];
  });
}

function projectReplyWithIdentity(current, changed) {
  const project = { ...current, ...changed };
  for (const key of ["environment_id", "environment_name", "project_key"]) {
    if (Object.hasOwn(current, key)) project[key] = current[key];
  }
  return project;
}

function withProjectRow(projects, project) {
  if (!Array.isArray(projects)) return null;
  return projects.some(row => row.project_id === project.project_id)
    ? projects.map(row => row.project_id === project.project_id ? project : row)
    : [...projects, project];
}

/** One addressable record. The callback sees only re-reads after cache writes,
 * including the first read at mount. A pull arriving after another writer's
 * announcement cannot replace that newer record. */
export function watchSettingsRecord(address, paint, { owner } = {}) {
  let active = true;
  let revision = 0;
  let reads = Promise.resolve();
  let observer;
  const reread = () => {
    reads = reads.then(async () => {
      const record = await readCached(address);
      if (active) paint(record?.value);
    });
    return reads;
  };
  const unsubscribe = subscribeCache(address, () => {
    revision += 1;
    void reread();
  });
  const dispose = () => {
    active = false;
    unsubscribe();
    observer?.disconnect();
  };
  if (owner && typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      if (!owner.isConnected) dispose();
    });
    observer.observe(owner.ownerDocument.documentElement, { childList: true, subtree: true });
  }
  void reread();

  return {
    read: reread,
    /** Completion of every read already queued by a cache announcement. */
    whenPainted: () => reads,
    write: async (value) => {
      if (!active) return;
      await writeCached(address, value);
      await reads;
    },
    // An authority-sensitive pull checks acceptance inside the write
    // transaction too: opening the database can outlive the RPC's authority.
    // False asks its caller to fetch again under the new authority.
    pull: async (fetch, { accept } = {}) => {
      const began = revision;
      const fence = pushFence();
      const before = await captureSettingsRead(address);
      const value = await fetch();
      let accepted = true;
      if (active && began === revision) {
        await mergeCachedRecordsTogether([address], ([held]) => {
          accepted = accept ? accept() : true;
          return accepted && active && began === revision && unchangedSettingsRead(before, held, address, fence) ? [value] : null;
        });
      }
      await reads;
      return accepted;
    },
    dispose,
  };
}

export function pullProjectSettings(projectId, { callRpc, deviceId, record }) {
  return pullDeviceProjection(deviceId, record, async () => {
    const listed = await callRpc("project.list");
    const project = (listed.projects || []).find(candidate => candidate.project_id === projectId);
    if (!project) throw new Error("This project is no longer registered on this device.");
    return project;
  });
}
