// The editor and checklist share a cache-first task body writer. A later
// task read confirms the stored body.
import { readTaskRecord, taskAddress } from "./trackerCache.js";
import { mergeTaskContentRecordsTogether, retireTaskContent, TASK_CONTENT_CACHE } from "./taskContentAuthority.js";
import { setMarkdownTaskChecked } from "./markdownTasks.js";
import { readTaskChecklistSupport, TASK_BODY_UPDATE_REQUIRED } from "./taskChecklistSupport.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";

async function bodyHash(body) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Pending saves outlive a mounted page. The same task in another mount uses
// their authority too; a Web Lock orders the brief read snapshot and whole
// save across tabs. Without Locks, this queue still orders mounts in this tab.
const writes = new Map();
function sharedWrite(key) {
  if (!writes.has(key)) writes.set(key, { saving: false, revision: 0, tail: Promise.resolve(), listeners: new Set() });
  return writes.get(key);
}

function withWriteLock(key, state, work) {
  const run = () => globalThis.navigator?.locks
    ? navigator.locks.request(key, work) : work();
  const result = state.tail.then(run);
  state.tail = result.catch(() => {});
  return result;
}

export function createTaskBodyWrites({ deviceId, projectId, taskId, call, refresh, onPending, onFailure }) {
  const address = taskAddress(deviceId, projectId, taskId);
  // Keep the lock name shared with already open clients that only tick boxes.
  const key = `build.taskChecklist:${JSON.stringify([deviceId, projectId, taskId])}`;
  const shared = sharedWrite(key);
  shared.listeners.add(onPending);
  const move = (saving) => {
    shared.saving = saving;
    shared.revision += 1;
    shared.listeners.forEach((listener) => listener(saving));
  };
  const release = () => {
    if (!shared.listeners.size && !shared.saving) writes.delete(key);
  };

  async function putBody(before, after, expectedRetirement) {
    let retirement;
    const committed = await mergeTaskContentRecordsTogether({ deviceId, projectId }, [address], ([record]) => {
      const held = record?.value;
      if (!held?.task || held.task.body !== before) return null;
      if (expectedRetirement && bodyRetirement(held.task) !== expectedRetirement) return null;
      const task = retireTaskContent({ ...held.task, body: after }, "body");
      retirement = bodyRetirement(task);
      return { values: [{ ...held, task }], retire: true };
    });
    return { committed, retirement };
  }

  async function writeBody(source, body) {
    if (!(await readTaskChecklistSupport(deviceId))) throw new Error(TASK_BODY_UPDATE_REQUIRED);
    const optimistic = await putBody(source, body);
    if (!optimistic.committed) throw new Error("The task body changed before it could be saved.");
    try {
      const expectedBodyHash = await bodyHash(source);
      await call("tasks.update", { task_id: taskId, body, expected_body_hash: expectedBodyHash });
      return true;
    } catch (error) {
      // Restore only this save's body, retaining newer fields and timeline entries.
      await putBody(body, source, optimistic.retirement).catch(() => {});
      throw error;
    }
  }

  async function save(source, body, reportFailure) {
    if (shared.saving || source === body) return false;
    return wrapTaskMutationCall(deviceId, "tasks.update", async () => {
      move(true);
      try {
        return await withWriteLock(key, shared, () => writeBody(source, body));
      } catch (error) {
        reportFailure(error);
        return false;
      } finally {
        move(false);
        release();
        void refresh();
      }
    }, { projectId, taskId });
  }

  return {
    busy: () => shared.saving,
    readBasis: () => withWriteLock(key, shared, async () => ({
      revision: shared.revision,
      body: (await readTaskRecord(deviceId, projectId, taskId))?.task?.body ?? null,
    })),
    // A read begun before or during a write cannot undo its optimistic body.
    // The refresh after the write takes a new version and answers any push
    // that arrived while saving too.
    acceptsRead: (basis, held) => !shared.saving && basis.revision === shared.revision &&
      basis.body === (held?.task?.body ?? null),

    save,
    async press(index, checked, source) {
      const body = setMarkdownTaskChecked(source, index, checked);
      return body !== null && save(source, body, onFailure);
    },
    dispose() {
      shared.listeners.delete(onPending);
      release();
    },
  };
}

const bodyRetirement = (task) => task[TASK_CONTENT_CACHE]?.retired?.body;
