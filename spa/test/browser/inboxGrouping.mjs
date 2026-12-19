/** Select a grouping through the production filter dialog. */
export async function groupInboxBy(page, grouping) {
  const filter = page.locator("[data-inbox-filter-open]");
  await filter.click();
  const groupBy = page.locator("[data-inbox-group-by]");
  await groupBy.selectOption(grouping);
  await page.locator("[data-inbox-filter-done]").click();
}

export const projectGroup = (page, projectKey) => page.locator(`[data-inbox-group="project:${projectKey}"]`);

export async function expandInboxGroup(group) {
  const heading = group.locator(".conversation-heading");
  if (await heading.getAttribute("aria-expanded") === "false") await heading.click();
}

/** Scope to the list or project first when a fixture reuses task IDs. */
export const inboxTaskSelector = id => `.conversation-row[data-kind="task"][data-key$=',"${id}"]']`;
