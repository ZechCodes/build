import { fuzzyScore } from "../fuzzy.js";

const folded = (value) => String(value ?? "").normalize("NFC").trim().toLowerCase();

function identity(row) {
  const { deviceId, projectId, workspaceId, taskId, entityId, conversationId, threadId, threadGeneration } = row.target;
  return JSON.stringify([row.kind, row.key, deviceId, projectId, workspaceId, taskId,
    entityId, conversationId, threadId, threadGeneration, row.requestId, row.snapshotId]);
}

export const sameVoiceTarget = (first, next) => identity(first) === identity(next);

export function voiceHandles() {
  const byHandle = new Map();
  const byTarget = new Map();
  let next = 0;
  let scope;
  function advance(revision) {
    if (scope === revision) return;
    scope = revision;
    byHandle.clear();
    byTarget.clear();
  }
  return {
    hold(row, revision) {
      advance(revision);
      const key = identity(row);
      const known = byTarget.get(key);
      if (known) return known;
      if (byHandle.size >= 512) return null;
      const handle = `v${++next}`;
      byHandle.set(handle, row);
      byTarget.set(key, handle);
      return handle;
    },
    read(handle, revision) {
      advance(revision);
      return byHandle.get(handle);
    },
  };
}

function sameName(row, name) {
  return [row.name, row.qualified, row.number ? `#${row.number}` : null].some((part) => folded(part) === name);
}

export function resolveVoiceTarget(args, { rows, complete = true, handles, revision }) {
  if (args.handle) {
    return resolveHeld(args.handle, rows, handles, revision);
  }
  const name = folded(args.name);
  if (!name || name === "it") return { code: "missing_target", choices: [] };
  const exact = rows.filter((row) => sameName(row, name));
  if (exact.length === 1 && complete) return { row: exact[0] };
  if (exact.length) return { code: complete ? "ambiguous" : "incomplete", choices: exact.slice(0, 5) };
  return { code: complete ? "no_exact_match" : "incomplete",
    choices: rows.filter((row) => fuzzyScore(row.name, name) !== null).slice(0, 5) };
}

function resolveHeld(handle, rows, handles, revision) {
  const held = handles.read(handle, revision);
  const row = held && rows.find((candidate) => sameVoiceTarget(candidate, held));
  return row ? { row } : { code: "stale", choices: [] };
}
