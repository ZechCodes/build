// The global search as the browser checks find it.

export const searchInputSelector = ".global-search-input";
export const searchListSelector = ".global-search-results";

const SECTIONS = { agent: "agents", task: "tasks", project: "projects", workspace: "workspaces" };

/** One result by its kind and its device-qualified key, as in "nav-device/build". */
export const searchRowSelector = (kind, key) =>
  `${searchListSelector} [data-key="${SECTIONS[kind]}/${["project", "workspace"].includes(kind) ? `${kind}:` : ""}${key}"]`;

export const searchDialog = (page) => page.locator(".global-search-dialog");
export const searchPanel = (page) => page.locator(".inbox-search-panel");
export const searchInput = (page) => page.locator(searchInputSelector);
export const searchTab = (page, name) => page.getByRole("tab", { name, exact: true });

export const isFocused = (locator) => locator.evaluate((element) => document.activeElement === element);

/** Name of the result Enter would open. */
export const activeResult = (page) => page.evaluate((field) => {
  const id = document.querySelector(field).getAttribute("aria-activedescendant");
  return id && document.getElementById(id).dataset.key;
}, searchInputSelector);

/** The search opened from the keyboard, in the middle of the window. */
export async function openCenteredSearch(page, shortcut = "Control+k") {
  await page.keyboard.press(shortcut);
  await searchDialog(page).waitFor();
  return searchInput(page);
}
