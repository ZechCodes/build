// The Inbox's filters: grouping, projects, type and devices, in that order,
// with the number of conversations they leave and a way back to none.
//
// The selectors say what is chosen, so they carry no visible labels; each has
// an accessible name. They stay mounted across paints, so an open list is
// never rebuilt under the reader.

import { mountFilterMenu } from "./filterMenuControl.js";
import { projectChoices } from "./inboxFilters.js";
import { projectNameText } from "./projectDevice.js";
import { createInboxPanel } from "./inboxPanel.js";
import "../styles/inboxPanels.css";

const FRAME = `<div class="inbox-filter-row">
    <select class="snug" data-inbox-group-by aria-label="Group by">
      <option value="projects">Project Grouped</option>
      <option value="inbox">Status Grouped</option>
    </select>
    <span data-inbox-filter="project"></span>
    <select class="snug" data-inbox-filter="kind" aria-label="Type">
      <option value="">Chats &amp; Tasks</option>
      <option value="chat">Chats only</option>
      <option value="task">Tasks only</option>
    </select>
    <span data-inbox-filter="device"></span>
  </div>
  <div class="inbox-filter-foot">
    <span data-inbox-filter-count role="status"></span>
    <button type="button" data-inbox-filter-reset>Reset</button>
  </div>`;

const EVERY_DEVICE = { value: "", label: "All Devices" };
const EVERY_PROJECT = { value: "", label: "All Projects" };

const deviceOptions = (devices) => [EVERY_DEVICE, ...devices.map((device) => ({ value: device.id, label: device.name || device.id }))];
const projectOptions = (projects, deviceIds) => [EVERY_PROJECT, ...projectChoices(projects, deviceIds)
  .map((project) => ({ value: project.key, label: projectNameText(project.name, project.shownDevice), name: project.name, deviceName: project.shownDevice }))];

/**
 * `button` opens the panel. `onChange(control, chosen)` reports a filter as the
 * list of what is chosen, empty for everything; `onReset()` clears them.
 * `onGrouping(view)` reports the separate grouping preference.
 */
export function createInboxFilterPanel({ button, onChange, onReset, onGrouping }) {
  const panel = createInboxPanel({
    button, label: "Filter inbox", className: "inbox-filter-panel",
    focusTarget: () => grouping, onClose: () => lists.forEach((list) => list.close()),
  });
  panel.element.innerHTML = FRAME;
  const control = (name) => panel.element.querySelector(`[data-inbox-filter="${name}"]`);
  const grouping = panel.element.querySelector("[data-inbox-group-by]");
  const kind = control("kind");
  const count = panel.element.querySelector("[data-inbox-filter-count]");
  const mountList = (name, label) => mountFilterMenu(control(name), {
    name, label, multi: true, summary: "more", pressClass: "select-face snug", onChange: (chosen) => onChange(name, chosen),
  });
  const projectList = mountList("project", "Projects");
  const deviceList = mountList("device", "Devices");
  const lists = [projectList, deviceList];

  grouping.addEventListener("change", () => onGrouping?.(grouping.value));
  kind.addEventListener("change", () => onChange("kind", kind.value ? [kind.value] : []));
  panel.element.querySelector("[data-inbox-filter-reset]").addEventListener("click", () => onReset());

  function paint({ devices, projects, filters, matchCount, face }) {
    grouping.value = face;
    kind.value = filters.kinds[0] || "";
    kind.classList.toggle("filtered", Boolean(kind.value));
    projectList.update(projectOptions(projects, filters.deviceIds), filters.projectKeys);
    deviceList.update(deviceOptions(devices), filters.deviceIds);
    const text = `${matchCount} conversation${matchCount === 1 ? "" : "s"}`;
    if (count.textContent !== text) count.textContent = text;
  }

  return { ...panel, paint };
}
