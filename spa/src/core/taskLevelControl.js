// What a task brings to the reader, as its header's level menu shows and sets
// it: on the full task page and in the chat's header (#506). A pick is one for
// the whole app (core/levelChanges.js), so both faces show it at once, and
// both let go of a refused one.
import { keepsAlerts, loadAlerts, onAlertsChanged } from "./alertStore.js";
import { levelOfOptionId } from "./attentionLevel.js";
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
  // A page opened by its link paints before that record is read. Until then the
  // device's kind is unknown, and a guess would flash the other kind's control.
  let read = false;
  const settle = () => {
    read = true;
    if (!state.disposed) onChange();
  };
  void loadAlerts([state.deviceId]).then(settle, settle);
  return {
    /** The level to show, null on a device that keeps none, or undefined until
     *  the cache has been read. */
    shown() {
      if (keepsAlerts(state.deviceId)) return shownLevel(place(), state.task);
      return read ? null : undefined;
    },
    /** Take the menu row the reader chose. */
    pick: (optionId) => void pickLevel(place(), levelOfOptionId(optionId)),
    dispose: () => stops.forEach((stop) => stop()),
  };
}
