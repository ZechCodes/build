// The Tasks tab's chrome: the header and the filter bar, mounted ONCE.
//
// #43: "The inputs/selects really shouldn't be redrawing ever." They do
// not. Every control here is made when the tab mounts and is the same DOM node
// for the life of the pane — through a push, a feed move, a re-read, a view
// switch and a filter change. Nothing in a paint can take the reader's focus,
// their caret, or the menu they have open, because a paint never touches the
// control at all; it only ever says three things to one that is already there:
//
//   • which options it offers — a newly filed label or a newly-seen agent is an
//     inserted row inside the menu, and every other row is the row it was;
//   • what is chosen, which is written from the state and never read back out
//     of the control;
//   • whether the Clear press is worth offering — hidden rather than removed,
//     because removing a button is removing whatever focus was on it.
//
// The body below the bar is the caller's: this hands it back empty and never
// writes into it again (core/trackerTasksBody.js paints it, by key).
//
// #44 put custom dropdowns where the native selects were, and the contract did
// not move: made once, told what is on offer and what is chosen, never
// re-created. What a menu holds beyond that — whether it is open, the query
// half typed into it, the row the arrow keys have walked to — is the reader's,
// and `update` does not touch any of it (core/filterMenuControl.js).

import { ICON_PLUS } from "./icons.js";
import { chosenOf, DEFAULT_FILTERS, filtersAreSet, NO_FILTERS } from "./trackerFilters.js";
import { mountFilterMenu } from "./filterMenuControl.js";
import { scopeLinkHtml } from "./scopeLink.js";

export const LIST_VIEW = "list";
export const BOARD_VIEW = "board";
export const DASHBOARD_VIEW = "dashboard";
/** The project's Later list (#1228): offered only where the bridge has
 *  sub-tasks, and drawn without the filter bar, which it does not read. */
export const LATER_VIEW = "later";

const VIEWS = [
  { id: DASHBOARD_VIEW, label: "Dashboard" },
  { id: LIST_VIEW, label: "List" },
  { id: BOARD_VIEW, label: "Board" },
  { id: LATER_VIEW, label: "Later" },
];

/**
 * The four filters, in the order they are read.
 *
 * Each names the filter it writes, what it is called, which of
 * `filterOptions`' lists it offers, and whether it takes one answer or several.
 *
 * State and Column take one: they are questions with mutually exclusive
 * answers, and a board narrowed to two columns is not a board. They use the
 * same control in single-select mode all the same, so the bar reads as one
 * family rather than as two native selects beside two of ours.
 *
 * Labels and Assignee take several, any-of. A selection of several is said
 * differently for each (`summary`): label names are short and interchangeable,
 * so the filter names itself and counts them; an assignee is somebody, and the
 * first one is the most useful word on the bar.
 */
const FILTERS = [
  { name: "state", label: "State", offer: (options) => options.states },
  { name: "status", label: "Column", offer: (options) => options.statuses },
  { name: "assignee", label: "Assignee", multi: true, summary: "first", offer: (options) => options.assignees },
  { name: "label", label: "Labels", multi: true, summary: "count", offer: (options) => options.labels },
];

const viewButtonHtml = (view) =>
  `<button class="btn mini task-view" type="button" data-task-view="${view.id}"${view.id === LATER_VIEW ? " hidden" : ""}>${view.label}</button>`;

const chromeHtml = (scopeLink) => `<div class="task-head">
    <div class="task-views" role="group" aria-label="How to lay the tasks out">${VIEWS.map(viewButtonHtml).join("")}</div>
    ${scopeLink ? scopeLinkHtml({ ...scopeLink, className: "task-scope-out" }) : ""}
    <button class="btn mini primary task-new" type="button" data-task-new>${ICON_PLUS}<span>New task</span></button>
  </div>
  <div class="task-filters" role="group" aria-label="Filter tasks">
    <button class="btn mini" type="button" data-task-show-subtasks aria-pressed="false" hidden>Show sub-tasks</button>
    <button class="btn mini" type="button" data-task-filter-clear hidden>Clear</button>
  </div>
  <div class="task-compose-slot"></div>
  <div class="task-body"></div>`;

const showView = (button, view) => {
  const active = button.dataset.taskView === view;
  button.classList.toggle("active", active);
  button.setAttribute("aria-pressed", String(active));
};

/**
 * Mount the header and the filter bar into `host`, once.
 *
 * Hands back the body they sit above, the slot the inline composer opens into
 * (#57), and an `update` that makes them say what the state says. The
 * callbacks are the only way anything leaves here:
 * `onFilter` is given the filter's name and its new value, `onShowSubtasks`
 * whether sub-tasks are now shown, and the rest take nothing — a press is a
 * press. `scopeLink` (`{ label, href }`) is a narrowed
 * tab's way out to the project's whole list (#117); the project's own tab has
 * none.
 */
export function mountTasksChrome(host, {
  onView, onNew, onFilter, onClear, onShowSubtasks = () => {}, menuAddressOf = () => null, scopeLink = null,
}) {
  host.innerHTML = chromeHtml(scopeLink);
  const body = host.querySelector(".task-body");
  // Between the bar and the rows, and OUTSIDE the body: the body is repainted
  // whenever a push says a task moved, and a composer somebody is typing
  // into is not something a push gets to take away (#57).
  const composeSlot = host.querySelector(".task-compose-slot");
  const viewButtons = [...host.querySelectorAll("[data-task-view]")];
  const bar = host.querySelector(".task-filters");
  const clear = host.querySelector("[data-task-filter-clear]");
  const showSubtasks = host.querySelector("[data-task-show-subtasks]");
  const laterButton = host.querySelector(`[data-task-view="${LATER_VIEW}"]`);

  // The menus are mounted ahead of the Clear press, which the frame already
  // holds: a bar built once is a bar whose order is the markup's, not the
  // order the mounts happened to run in.
  const menus = FILTERS.map((filter) => ({
    ...filter,
    control: mountFilterMenu(bar, {
      ...filter,
      cacheAddress: menuAddressOf(filter.name),
      onChange: (chosen) => onFilter(filter.name, chosen),
    }),
  }));
  menus.forEach(({ control }) => bar.insertBefore(control.element, clear));

  viewButtons.forEach((button) => {
    button.onclick = () => onView(button.dataset.taskView);
  });
  host.querySelector("[data-task-new]").onclick = onNew;
  showSubtasks.onclick = () => onShowSubtasks(showSubtasks.getAttribute("aria-pressed") !== "true");
  clear.onclick = () => {
    menus.forEach(({ control }) => control.close());
    onClear();
  };

  return {
    body,
    composeSlot,
    update({ view, options, filters, subtasks = { offered: false, shown: false, later: false } }) {
      viewButtons.forEach((button) => showView(button, view));
      laterButton.hidden = subtasks.later !== true;
      bar.hidden = view === LATER_VIEW;
      // Offered once the cached greeting says the bridge lists sub-tasks
      // (#1224), and only where the Board and List draw top-level tasks.
      showSubtasks.hidden = !subtasks.offered || view === DASHBOARD_VIEW;
      showSubtasks.setAttribute("aria-pressed", String(subtasks.shown === true));
      menus.forEach(({ offer, name, control }) => control.update(offer(options), chosenOf(filters[name])));
      clear.hidden = !filtersAreSet(filters, view === DASHBOARD_VIEW ? NO_FILTERS : DEFAULT_FILTERS);
    },
    dispose() {
      menus.forEach(({ control }) => control.dispose());
    },
  };
}
