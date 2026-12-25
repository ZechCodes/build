// Reads the level of an agent or task that an open alert is placed on, when no
// cached record says it (#578). A muted task is the one least likely to be
// cached, and until its level is known its alert counts in the bubbles.
//
// Writes the cache and paints nothing.

import { placesWithoutLevel } from "./alertStanding.js";
import { passInFlight, syncDevice } from "./cacheSync.js";
import { createInboxTaskDetailDemand } from "./inboxTaskDetailDemand.js";
import { readCached } from "./localCache.js";
import { repairReadOwner } from "./readStateRepair.js";

const taskDetails = createInboxTaskDetailDemand();
const readUnder = new WeakMap(); // the greeting's adapter → the places read under it

/** The project's own agent is in its roster; any other is on the board. */
async function readAgent(deviceId, place, { adapter, current }) {
  const projects = (await readCached({ deviceId, entityId: "", kind: "projects" }))?.value || [];
  const project = !place.workspace_id && projects.find(({ id }) => id === place.project_id);
  if (project) {
    await repairReadOwner({ deviceId, call: adapter.call, capabilities: adapter.capabilities, active: current },
      project.entity_id || project.run_id);
  } else if (!await syncDevice(deviceId, "connection")) throw new Error("the board was not read");
}

const readTask = (deviceId, place) =>
  taskDetails.refresh({ deviceId, projectId: place.project_id, taskId: place.task_ids[0] });

async function readLevels(deviceId, places, fence, read) {
  const done = readUnder.get(fence.adapter) || new Set();
  readUnder.set(fence.adapter, done);
  await Promise.all(places.filter(([key]) => !done.has(key)).map(async ([key, place]) => {
    try {
      await read(deviceId, place, fence);
      done.add(key);
    } catch (error) {
      // The next read of the alerts asks again.
      if (fence.current()) console.warn("an alert's level could not be read:", error?.message || String(error));
    }
  }));
}

const unknown = async (deviceId, ofAgents) =>
  [...await placesWithoutLevel(deviceId)].filter(([, place]) => Boolean(place.agent_id) === ofAgents);

async function readAgentLevels(deviceId, fence) {
  if (!(await unknown(deviceId, true)).length) return;
  // The pass a greeting starts brings the agents' levels itself.
  await passInFlight(deviceId);
  if (fence.current()) await readLevels(deviceId, await unknown(deviceId, true), fence, readAgent);
}

/** Read each unknown level once under the greeting `fence` stands for. */
export async function readUnknownLevels(deviceId, fence) {
  if (!fence.current()) return;
  await Promise.all([
    unknown(deviceId, false).then((places) => readLevels(deviceId, places, fence, readTask)),
    readAgentLevels(deviceId, fence),
  ]);
}
