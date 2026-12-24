// Which device a project's name is followed by, decided once for every surface.
//
// The rule is how many devices the account has, not whether two projects share
// a name: with more than one, every project says where it lives; with one there
// is nothing to tell apart. An offline device still counts, since its projects
// are still listed. Callers pass the cached device list, never a connection.

/** The device to show after this project's name, or "" for nothing. A device
 *  the list does not hold says nothing: a raw id would tell nobody where. */
export function projectDeviceName(project, devices) {
  if (!((devices?.length || 0) > 1)) return "";
  const device = devices.find(({ id }) => id === project?.deviceId);
  return device ? device.name?.trim() || device.id : "";
}

/** The same identity where only text fits: an option, a title, an aria-label. */
export const projectNameText = (name, deviceName) => (deviceName ? `${name} · ${deviceName}` : name);

/** `projectNameText` for a project still paired with its device list. */
export const projectText = (project, devices) =>
  projectNameText(project.name, projectDeviceName(project, devices));
