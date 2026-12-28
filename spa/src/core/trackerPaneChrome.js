// Mount search and its menus once. Cache updates patch choices in place
// and leave the reader's caret, focus and open menu alone.
import { fieldTraits } from "./fieldTraits.js";
import { ICON_SEARCH, ICON_TASK } from "./icons.js";
import { newIcon } from "./newIcon.js";
import { chosenOf } from "./trackerFilters.js";
import { mountFilterMenu } from "./filterMenuControl.js";
import { scopeLinkHtml } from "./scopeLink.js";

/**
 * The three filters, in the order they are read.
 *
 * Each names the filter it writes, what it is called, which of
 * `filterOptions`' lists it offers, and whether it takes one answer or several.
 *
 * Status takes one.
 * Labels and Assignee take several, any-of. A selection of several is said
 * differently for each (`summary`): label names are short and interchangeable,
 * so the filter names itself and counts them; an assignee is somebody, and the
 * first one is the most useful word on the bar.
 */
const FILTERS = [
  { name: "status", label: "Status", offer: (options) => options.statuses },
  { name: "assignee", label: "Assignee", multi: true, summary: "first", offer: (options) => options.assignees },
  { name: "label", label: "Labels", multi: true, summary: "count", offer: (options) => options.labels },
];

const chromeHtml = (scopeLink) => `<div class="task-head">
    <label class="task-search">
      <span aria-hidden="true">${ICON_SEARCH}</span>
      <input type="search" data-task-search aria-label="Search tasks" placeholder="Search tasks" ${fieldTraits("search")}>
    </label>
    ${scopeLink ? scopeLinkHtml({ ...scopeLink, className: "task-scope-out" }) : ""}
    <button class="btn mini primary task-new" type="button" data-task-new>${newIcon(ICON_TASK)}<span>New task</span></button>
  </div>
  <div class="task-filters" role="group" aria-label="Filter tasks">
    <button class="btn mini" type="button" data-task-filter-clear hidden>Clear</button>
  </div>
  <div class="task-compose-slot"></div>
  <div class="task-body"></div>`;

export function mountTasksChrome(host, {
  onSearch, onNew, onFilter, onClear, menuAddressOf = () => null, scopeLink = null,
}) {
  host.innerHTML = chromeHtml(scopeLink);
  const body = host.querySelector(".task-body");
  // Between the bar and the rows, and OUTSIDE the body: the body is repainted
  // whenever a push says a task moved, and a composer somebody is typing
  // into is not something a push gets to take away (#57).
  const composeSlot = host.querySelector(".task-compose-slot");
  const search = host.querySelector("[data-task-search]");
  const bar = host.querySelector(".task-filters");
  const clear = host.querySelector("[data-task-filter-clear]");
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

  search.oninput = () => onSearch(search.value);
  host.querySelector("[data-task-new]").onclick = onNew;
  clear.onclick = () => {
    menus.forEach(({ control }) => control.close());
    onClear();
  };

  return {
    body,
    composeSlot,
    update({ term, searching, options, filters }) {
      if (search.value !== term) search.value = term;
      menus.forEach(({ offer, name, control }) => {
        const selected = name === "status" ? filters.status || filters.state : filters[name];
        control.update(offer(options), chosenOf(selected));
      });
      clear.hidden = !searching;
    },
    dispose() {
      menus.forEach(({ control }) => control.dispose());
    },
  };
}
