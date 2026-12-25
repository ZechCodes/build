// What a task brings to the reader, as its header's level menu shows and sets
// it: on the full task page and in the chat's header (#506). A pick is one for
// the whole app (core/levelChanges.js), so both faces show it at once, and
// both let go of a refused one.
import { onAlertsChanged } from "./alertStore.js";
import { followDeviceLevels } from "./deviceLevels.js";
import { onLevelPicked, pickLevel, shownLevel } from "./levelChanges.js";

/**
 * `state` is the mount's own: `deviceId`, `projectId`, `taskId`, `task` and
 * `disposed`. `onChange()` asks for a repaint.
 */
export function createTaskLevelControl(state, onChange) {
  const place = () => ({
    deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId, number: state.task?.number,
  });
  const stops = [
    onLevelPicked(({ deviceId, taskId }) => {
      if (!state.disposed && deviceId === state.deviceId && taskId === state.taskId) onChange();
    }),
    // The stored record says whether this device keeps levels at all.
    onAlertsChanged((deviceId) => { if (!state.disposed && deviceId === state.deviceId) onChange(); }),
  ];
  const onDevice = followDeviceLevels(state.deviceId, () => { if (!state.disposed) onChange(); });
  return {
    /** The level to show, null on a device that keeps none, or undefined until
     *  the cache has been read. */
    shown: () => onDevice(() => shownLevel(place(), state.task)),
    pick: (level) => void pickLevel(place(), level),
    dispose: () => stops.forEach((stop) => stop()),
  };
}
