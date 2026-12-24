// project.library_changed pushes, handed to whatever follows a library on that
// device. An event names what changed, never its contents: listeners re-read.
const listeners = new Map();

export function onProjectLibraryChanged(deviceId, listener) {
  if (!listeners.has(deviceId)) listeners.set(deviceId, new Set());
  listeners.get(deviceId).add(listener);
  return () => listeners.get(deviceId)?.delete(listener);
}

export function projectLibraryChangedOn(deviceId, event) {
  for (const listener of [...(listeners.get(deviceId) || [])]) listener(event);
}

/** Whether an event is about this project. One that names none says the
 *  session missed some, so every library may be behind. */
export const touchesProject = (event, projectId) => event?.project_id == null || event.project_id === projectId;
