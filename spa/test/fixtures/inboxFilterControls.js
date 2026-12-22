// Drives the Inbox's filter panel the way a reader does.

const control = (name) => document.querySelector(`[data-inbox-filter="${name}"]`);
const press = (name) => control(name).querySelector(".fmenu-press");

/** What a project or device selector says is chosen. */
export const chosenLabel = (name) => press(name).textContent.trim();

const withList = (name, use) => {
  press(name).click();
  const answer = use([...control(name).querySelectorAll('[role="option"]')]);
  press(name).click();
  return answer;
};

/** What a project or device selector offers, in order. */
export const offered = (name) => withList(name, (rows) => rows.map((row) => row.textContent.trim()));

/** Ticks or unticks one project or device by its value. */
export const toggleFilter = (name, value) => withList(name, (rows) => rows.find((row) => row.dataset.value === value).click());

/** Picks a type, or every type for "". */
export function chooseKind(value) {
  const select = control("kind");
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
