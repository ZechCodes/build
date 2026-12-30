// Keyboard focus in the grouped Inbox (#1666).
//
// A paint may move the focused control to another stack, replace the focused
// row in another group, or hide the action that was just used. Focus follows
// in the same task, so the next key lands where the reader expects.

const STOPS = ".conversation-heading, .conversation-row [data-conversation-key]";
const STEPS = Object.freeze({
  ArrowDown: (stops, at) => stops[at + 1],
  ArrowUp: (stops, at) => stops[at - 1],
  Home: (stops) => stops[0],
  End: (stops) => stops.at(-1),
});

const headingOf = (scroll, group) => [...scroll.querySelectorAll("[data-inbox-group]")]
  .find(section => section.dataset.inboxGroup === group)?.querySelector(".conversation-heading");
const rowNamed = (scroll, key) => [...scroll.querySelectorAll(".conversation-row")].find((row) => row.dataset.key === key);
/** The same action of the row, wherever the paint put it, else the row itself. */
const rowControl = (row, action) => (action && row?.querySelector(`[data-row-action="${action}"]`)) || row?.querySelector("button");
const visibleControl = (control) => control.isConnected && !control.closest("[hidden], [inert]") && control;
const groupHolding = (groups, key) => Object.keys(groups).find((id) => groups[id].some((row) => row.key === key));

/** Call before a paint; call what it returns after it. */
export function holdInboxFocus(scroll, groups) {
  const page = scroll.ownerDocument;
  const focused = page.activeElement;
  if (!focused || !scroll.contains(focused)) return () => {};
  const key = focused.closest(".conversation-row")?.dataset.key;
  const group = focused.closest("[data-inbox-group]")?.dataset.inboxGroup;
  const action = focused.dataset.rowAction;
  return () => {
    if (page.activeElement === focused && !focused.closest("[hidden], [inert]")) return;
    const row = key ? rowControl(rowNamed(scroll, key), action) : visibleControl(focused);
    const target = row || headingOf(scroll, (key && groupHolding(groups, key)) || group);
    const visible = target?.closest("[hidden], [inert]") ? headingOf(scroll, "done") : target;
    visible?.focus({ preventScroll: true });
  };
}

/** Up, Down, Home and End walk the headings and the rows in reading order. */
export function walkInboxWithArrows(scroll) {
  scroll.addEventListener("keydown", (event) => {
    const step = STEPS[event.key];
    const from = event.target.closest?.(STOPS);
    if (!step || !from || event.altKey || event.ctrlKey || event.metaKey) return;
    const stops = [...scroll.querySelectorAll(STOPS)].filter((stop) => !stop.closest("[hidden], [inert]"));
    const next = step(stops, stops.indexOf(from));
    event.preventDefault();
    next?.focus();
  });
}
