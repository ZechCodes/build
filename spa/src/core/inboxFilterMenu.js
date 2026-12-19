// The Inbox's filter popover (#1666): grouping, device, project and type in one place,
// with the number of conversations they leave and a way back to none.
//
// The popover lives beside its button, inside the Inbox, so a press in it is
// a press in the Inbox wherever the Inbox is shown. It keeps its selects
// mounted across paints: an open native picker is never rebuilt under the
// reader.

import { projectChoices } from "./inboxFilters.js";
import { inboxMotion } from "./inboxMotion.js";

const EDGE = 8;
const KINDS = [["", "All types"], ["chat", "Chats"], ["task", "Tasks"]];

const FRAME = `<label>Group by<select data-inbox-group-by>
    <option value="inbox">Status</option>
    <option value="projects">Project</option>
  </select></label>
  <label>Device<select data-inbox-filter="device"></select></label>
  <label>Project<select data-inbox-filter="project"></select></label>
  <label>Type<select data-inbox-filter="kind"></select></label>
  <div class="inbox-filter-foot">
    <span data-inbox-filter-count role="status"></span>
    <button type="button" data-inbox-filter-reset>Reset</button>
    <button type="button" data-inbox-filter-done>Done</button>
  </div>`;

function offer(select, choices, value) {
  const same = choices.length === select.length && choices.every(([id, label], index) =>
    select[index].value === id && select[index].text === label);
  if (!same) select.replaceChildren(...choices.map(([id, label]) => new Option(label, id)));
  select.value = value || "";
  select.classList.toggle("filtered", Boolean(select.value));
}

const deviceChoices = (devices) => [["", "All devices"], ...devices.map((device) => [device.id, device.name || device.id])];
const projectLabel = (project) => project.clash ? `${project.name} · ${project.deviceName || project.deviceId}` : project.name;

/** Keep the popover inside the Inbox, or the window when it stands alone. */
function keepWithin(menu) {
  menu.style.translate = "";
  const bounds = menu.closest("#inbox-rail")?.getBoundingClientRect()
    || { left: 0, right: menu.ownerDocument.documentElement.clientWidth };
  menu.style.maxWidth = `${bounds.right - bounds.left - 2 * EDGE}px`;
  const box = menu.getBoundingClientRect();
  const shift = Math.max(bounds.left + EDGE - box.left, 0) || Math.min(bounds.right - EDGE - box.right, 0);
  if (shift) menu.style.translate = `${shift}px 0`;
}

/**
 * `button` opens and closes the popover. `onChange(control, value | null)`
 * reports a filter; `onReset()` clears those filters. `onGrouping(view)`
 * reports the separate grouping preference.
 */
export function createInboxFilterMenu({ button, onChange, onReset, onGrouping }) {
  const page = button.ownerDocument;
  const view = page.defaultView;
  const menu = page.createElement("div");
  menu.className = "inbox-filter-menu";
  menu.setAttribute("role", "dialog");
  menu.setAttribute("aria-label", "Filter inbox");
  menu.hidden = true;
  menu.innerHTML = FRAME;
  const select = (control) => menu.querySelector(`[data-inbox-filter="${control}"]`);
  const grouping = menu.querySelector("[data-inbox-group-by]");
  const isOpen = () => !menu.hidden;
  const place = () => keepWithin(menu);

  function onOutsidePress(event) {
    if (!menu.contains(event.target) && !button.contains(event.target)) close({ returnFocus: false });
  }

  function close({ returnFocus = true } = {}) {
    if (!isOpen()) return;
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
    page.removeEventListener("pointerdown", onOutsidePress, true);
    view.removeEventListener("resize", place);
    if (returnFocus) button.focus({ preventScroll: true });
  }

  function open() {
    if (isOpen()) return;
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    place();
    page.addEventListener("pointerdown", onOutsidePress, true);
    view.addEventListener("resize", place);
    inboxMotion.appear(menu, { transform: "translateY(-4px)" });
    grouping.focus({ preventScroll: true });
  }

  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", () => (isOpen() ? close() : open()));
  for (const chosen of menu.querySelectorAll("[data-inbox-filter]")) {
    chosen.addEventListener("change", () => onChange(chosen.dataset.inboxFilter, chosen.value || null));
  }
  grouping.addEventListener("change", () => onGrouping?.(grouping.value));
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close();
  });
  menu.querySelector("[data-inbox-filter-reset]").addEventListener("click", () => onReset());
  menu.querySelector("[data-inbox-filter-done]").addEventListener("click", () => close());

  function paint({ devices, projects, filters, matchCount, face }) {
    grouping.value = face;
    offer(select("device"), deviceChoices(devices), filters.deviceId);
    offer(select("project"), [["", "All projects"], ...projectChoices(projects, filters.deviceId)
      .map((project) => [project.key, projectLabel(project)])], filters.projectKey);
    offer(select("kind"), KINDS, filters.kind);
    const count = menu.querySelector("[data-inbox-filter-count]");
    const text = `${matchCount} conversation${matchCount === 1 ? "" : "s"}`;
    if (count.textContent !== text) count.textContent = text;
  }

  return { element: menu, paint, open, close, isOpen };
}
