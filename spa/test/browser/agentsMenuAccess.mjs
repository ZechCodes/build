// The Agents menu and an agent's chat, for fixtures that stand the shell
// without the app's router. agentsMenuChat.test.js covers choosing a row in
// the whole app; here a chat opens by its route, as a choice ends up doing.

/** Fixtures mount a static toolbar for their own triggers: stand the real one. */
export async function standToolbar(page) {
  await page.evaluate(async () => {
    const { toolbar } = window.__layoutModules;
    await toolbar.initToolbar();
    toolbar.toolbarRouteChanged();
  });
}

/** Show an agent's chat beside the page, which stays where it is. */
export async function openAgentChat(page, agentId) {
  await page.evaluate((agent) => {
    const { app, shell } = window.__layoutModules;
    shell.openChatRoute({ ...app.App.route, agent, agentView: undefined, newAgent: undefined });
  }, agentId);
}

const ROWS = ".tb-picker .tb-agent-row";

export const agentMenuRow = (page, agentId) => page.locator(`${ROWS}[href*="agent=${agentId}"]`);

export async function openAgentsMenu(page) {
  await page.locator('#toolbar [data-select="agents"]').click();
  await page.locator(ROWS).first().waitFor();
}

export async function closeAgentsMenu(page) {
  await page.keyboard.press("Escape");
  await page.locator(".tb-picker").waitFor({ state: "detached" });
}

/** The ids of the agents the open menu lists, in reading order. */
export const listedAgents = (page) => page.locator(ROWS).evaluateAll((rows) =>
  rows.map((row) => new URLSearchParams(row.getAttribute("href").split("?")[1]).get("agent")));
