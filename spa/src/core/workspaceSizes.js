// The bridge queues measurements and publishes sizes through the workspace
// roster. The Workspaces settings can reuse recent measurements from that roster.

import { bridgeAdapter, bridgeCapabilities, onBridgeGreeted } from "./changeEvents.js";
import { workspaceCanBeMeasured } from "./workspaceLifecycle.js";

const SIZE_REUSE_WINDOW_MS = 5 * 60 * 1000; // bridge/src/reclaim/sizes.rs

function hasFreshSize(lifecycle, now) {
  const bytes = lifecycle?.size_bytes;
  const measuredAt = lifecycle?.size_measured_at_ms;
  if (!Number.isFinite(bytes) || bytes < 0 || !Number.isSafeInteger(measuredAt) || measuredAt < 0) return false;
  // The browser and the routed device can disagree about wall time.
  const age = now - measuredAt;
  return age >= 0 && age < SIZE_REUSE_WINDOW_MS;
}

export function projectNeedsWorkspaceSizes(workspaces, projectKey) {
  const now = Date.now();
  return workspaces?.some((workspace) => workspace.projectKey === projectKey
    && workspaceCanBeMeasured(workspace) && !hasFreshSize(workspace.lifecycle, now)) ?? false;
}

/**
 * Ask one machine to measure one project's workspaces, once.
 *
 * A machine not greeted yet is asked when it greets; one whose greeting does
 * not name the verb is not asked at all. An ask that does not reach the
 * machine is made again at its next greeting. `stop` ends the wait: the tab
 * that asked has closed. Automatic callers can recheck demand at greeting.
 */
export function askForWorkspaceSizes(deviceId, call, projectId, needsSizes = () => true) {
  let done = false;
  let stopListening = () => {};
  const finish = () => {
    done = true;
    stopListening();
  };
  const attempt = async () => {
    if (done || !bridgeAdapter(deviceId)) return;
    if (bridgeCapabilities(deviceId).workspaces?.measureSizes !== true || !needsSizes()) return finish();
    try {
      await call("workspace.measure_sizes", { project_id: projectId });
      finish();
    } catch {
      // Not reached; the next greeting asks again.
    }
  };
  stopListening = onBridgeGreeted((greeted) => {
    if (String(greeted) === String(deviceId)) void attempt();
  });
  void attempt();
  return { stop: finish };
}
