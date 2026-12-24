import { expect } from "vitest";

/** Open the page's Agents overview by its route: nothing on the page does. */
export async function openAgentsOverview(page) {
  expect(await page.locator("#status-tools #agents-open:visible").count()).toBe(0);
  await page.evaluate(() => {
    const { app, shell } = window.__layoutModules;
    shell.openChatRoute({ ...app.App.route, agent: undefined, agentView: "overview", newAgent: undefined });
  });
}
