/** Select a grouping through the shared Inbox header. */
export async function groupInboxBy(page, grouping) {
  if (await page.locator("#inbox-list").getAttribute("data-view") === grouping) return;
  const name = grouping === "projects" ? "Switch to Projects" : "Switch to Inbox";
  await page.getByRole("button", { name, exact: true }).click();
  // The choice is saved first and painted from the cache after that.
  await page.locator(`#inbox-list[data-view="${grouping}"]`).waitFor({ state: "attached" });
}

export const projectGroup = (page, projectKey) => page.locator(`[data-inbox-group="project:${projectKey}"]`);

export async function expandInboxGroup(group) {
  const heading = group.locator(".conversation-heading");
  if (await heading.getAttribute("aria-expanded") === "false") await heading.click();
}

/** Scope to the list or project first when a fixture reuses task IDs. */
export const inboxTaskSelector = id => `.conversation-row[data-kind="task"][data-key$=',"${id}"]']`;

const filterPanel = (page) => page.locator(".inbox-filter-panel");

export async function openInboxFilters(page) {
  if (!await filterPanel(page).isVisible()) await page.locator("[data-inbox-filter-open]").click();
  await filterPanel(page).waitFor();
  return filterPanel(page);
}

export async function closeInboxFilters(page) {
  await page.locator("[data-inbox-filter-open]").click();
  await filterPanel(page).waitFor({ state: "hidden" });
}

/** The press of a selector that takes several choices: "project" or "device". */
export const inboxFilterPress = (page, name) => page.locator(`[data-inbox-filter="${name}"] .fmenu-press`);

/** Tick or untick projects or devices by value, in an open filter panel. */
export async function toggleInboxFilter(page, name, ...values) {
  const press = inboxFilterPress(page, name);
  await press.click();
  for (const value of values) await page.locator(`[data-inbox-filter="${name}"] [data-value="${value}"]`).click();
  await press.click();
}

/** Drop every choice of projects or devices, in an open filter panel. */
export async function clearInboxFilter(page, name) {
  await inboxFilterPress(page, name).click();
  await page.locator(`[data-inbox-filter="${name}"] .fmenu-clear`).click();
}
