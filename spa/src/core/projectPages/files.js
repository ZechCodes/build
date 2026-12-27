// One publish location for the lifetime of a page frame. The frame supplies
// relative paths and the last revision it saw, never a device or scope.
import { bytesOfBase64 } from "../bodyPages.js";
import { bridgeCapabilities, onBridgeGreeted, watchChanges } from "../changeEvents.js";
import { knownDeviceContext, whenGreeted } from "../deviceContexts.js";
import { normalizedDirectoryHint } from "../directoryPages.js";
import { directoryWatchSpec } from "../directoryWatcher.js";
import { encodeUploadBytes, uploadNameValid } from "../fileUploadsModel.js";
import { workspaceDisplayName, workspaceScope } from "../workspaceModel.js";

export function pageFolder({ deviceId, projectId }, source, workspaces, name) {
  const { workspace_id, source_id } = source;
  const workspace = workspaces?.find(row => row.deviceId === deviceId && row.project_id === projectId
    && (row.workspace_id || row.id) === workspace_id && row.status !== "finished");
  // An unobserved roster is not evidence that the workspace disappeared.
  if (workspace_id && source_id && (workspace || !workspaces)) {
    return { deviceId, name: workspaceDisplayName(workspace), scope: workspaceScope(workspace_id, source_id, workspace) };
  }
  return { deviceId, name, scope: projectScope(projectId, source) };
}

function projectScope(projectId, { workspace_id, source_id, source_path }) {
  const scope = { project_id: projectId };
  if (source_id && (!workspace_id || source_path)) scope.source_id = source_id;
  if (scope.source_id && source_path) scope.source_path = source_path;
  return scope;
}

function checkPath(path) {
  if (typeof path !== "string" || !path.split("/").every(uploadNameValid)) {
    throw new Error("Use a relative file path inside this folder.");
  }
}

function textFile(file) {
  if (file.truncated || !file.revision) throw new Error("Build could not read the complete file.");
  const bytes = bytesOfBase64(file.content_b64);
  if (bytes.includes(0)) throw new Error("This file contains binary data.");
  return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), revision: file.revision };
}

function fileRpc(deviceId) {
  return async (method, params) => {
    const context = knownDeviceContext(deviceId);
    const request = await whenGreeted(context, () => {
      const fs = bridgeCapabilities(deviceId).fs;
      if (params.source_path && !fs?.projectSourcePath || method === "fs.createFile" && !fs?.createFile) {
        throw new Error("Update the bridge to edit files in this folder.");
      }
      return context.rpc(method, params);
    });
    if (!request) throw new Error("The project's device is unavailable.");
    return request.sent;
  };
}

function watchFolder({ deviceId, scope }, notify) {
  let watcher;
  const refresh = () => notify(null);
  function onChanges(items) {
    for (const item of items) {
      const hint = normalizedDirectoryHint(item.files);
      if (hint.truncated) return refresh();
      hint.paths.forEach(notify);
    }
  }
  function bind() {
    watcher?.dispose();
    watcher = watchChanges({ deviceId, ...directoryWatchSpec(scope, deviceId), onChanges, refresh });
  }
  const stop = onBridgeGreeted(changed => {
    if (changed === deviceId) { bind(); refresh(); }
  });
  bind();
  return () => { stop(); watcher.dispose(); };
}

const missing = error => error.code === "not_found" || /no such file or directory|os error 2\)/i.test(error.message);
const conflict = current => Object.assign(
  new Error("The file changed since you opened it. Reload or merge your edits before saving."),
  { code: "CONFLICT", current },
);

export function pageFiles(folder, rpc = fileRpc(folder.deviceId)) {
  const call = (method, params) => rpc(method, { ...folder.scope, ...params });
  const listeners = new Set();
  const notify = path => listeners.forEach(listener => listener(path));
  let stop;

  async function read(path) {
    checkPath(path);
    try {
      return textFile(await call("fs.read", { path }));
    } catch (error) {
      if (missing(error)) throw Object.assign(new Error("File not found: " + path), { code: "NOT_FOUND" });
      throw error;
    }
  }

  async function list(path = "") {
    if (path !== "") checkPath(path);
    const { entries } = await call("fs.tree", { path });
    return entries.map(({ name, kind }) => ({ name, kind: kind === "dir" ? "directory" : kind }));
  }

  async function create(path) {
    const parts = path.split("/");
    const name = parts.pop();
    await call("fs.createFile", { parent: parts.join("/"), name });
    const empty = await read(path);
    if (empty.text !== "") throw conflict(empty);
    return empty.revision;
  }

  async function write(path, text, revision) {
    checkPath(path);
    if (typeof text !== "string" || text.includes("\0")) throw new Error("Expected UTF-8 text.");
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > 1048576) throw new Error("The file exceeds the 1 MiB edit limit.");
    try {
      const expected_revision = revision === null ? await create(path) : revision;
      const saved = textFile(await call("fs.write", { path, expected_revision, content_b64: encodeUploadBytes(bytes) }));
      if (saved.text !== text) throw conflict(saved);
      notify(path);
      return saved;
    } catch (error) {
      if (error.code === "already_exists" || error.message.includes("revision conflict")) {
        throw conflict(await read(path).catch(() => null));
      }
      if (missing(error)) throw conflict(null);
      throw error;
    }
  }

  return {
    read, list, write,
    onChange(listener) {
      listeners.add(listener);
      stop ??= watchFolder(folder, notify);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) { stop(); stop = null; }
      };
    },
  };
}
