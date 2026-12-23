import { expect } from "vitest";

export async function openAgentsOverview(page) {
  expect(await page.locator("#status-tools #agents-open:visible").count()).toBe(0);
  await page.locator('[data-select="agents"]').click({ timeout: 3000 });
  await page.locator('.tb-picker [data-agents-overview]').click({ timeout: 3000 });
}
