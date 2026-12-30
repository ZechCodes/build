// The production page on one cached project with two watched chats (#1667):
// the real app, router, inbox, layout controller and conversation host, fed
// only from local records. Nothing answers a transport; the chats paint from
// the cache as every view does.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { mountLayout } from "./layoutHarness.mjs";

const body = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];

export const SIDE_PANEL_DEVICE = "panel-device";
export const SIDE_PANEL_PROJECT = "panel-project";
export const SIDE_PANEL_AGENTS = ["coordinator", "reviewer"];
export const sidePanelModules = {
  contexts: "src/core/deviceContexts.js", shell: "src/core/inboxShell.js", layout: "src/core/layoutController.js",
  ui: "src/core/localUiStore.js",
};
export const sidePanelModuleGroups = (extra = {}) => chatOverviewModuleGroups({ ...sidePanelModules, ...extra }).map(Object.values);

/** Runs in the page. `preferred` is written as the saved choice before the
 *  shell starts, so it is restored the way a reload restores it. */
async function startSidePanel({ deviceId, projectId, agentIds, preferred, hash }) {
  const { app, cache, contexts, feed, layout, shell, ui } = window.__layoutModules;
  const entityId = "panel-project-run";
  const now = new Date().toISOString();
  const agents = agentIds.map((id, index) => ({ id, name: id, topic: `Chat with the ${id}`, ordinal: index + 1,
    provider: "codex", watched: true, unread_count: 1, read_through_sequence: 2 }));
  const row = { kind: "project", entity_id: entityId, project_id: projectId, pinned_agent_id: agents[0].id,
    anchor: now, last_activity: now, agents, deviceId, projectKey: `${deviceId}/${projectId}` };
  const message = (sequence) => ({ type: "message", data: { sequence, role: "agent", body: `Message ${sequence}` } });
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Cached computer" }]);
  const projects = [{ id: projectId, project_id: projectId, deviceId, projectKey: `${deviceId}/${projectId}`,
    name: "Build", entity_id: entityId }];
  await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, projects);
  await cache.writeCached({ deviceId, entityId: "", kind: "workspaces" }, []);
  await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [row], runs: [row], projects, workspaces: [] });
  await cache.writeCached({ deviceId, entityId, kind: "row" }, row);
  for (const agent of agents) {
    await cache.writeCached({ deviceId, entityId, kind: "thread", sub: agent.id },
      { items: [1, 2, 3].map(message), deliveredSequence: 3 });
  }
  if (preferred) await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: preferred });
  app.App.devices = (await cache.readCached(cache.DEVICES_ADDRESS)).value;
  app.App.selectedDeviceId = deviceId;
  contexts.knownDeviceContext(deviceId);
  app.App.gated = false;
  history.replaceState(null, "", hash);
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  app.render();
}

/**
 * Mount the page and wait for the inbox's chat rows. `motion` is the reader's
 * motion preference; `preferred` the saved layout (none: the default).
 */
export async function mountSidePanel(page, basePath, { motion = "no-preference", preferred = null, hash = "#/inbox", modules = {}, agentIds = SIDE_PANEL_AGENTS } = {}) {
  await page.emulateMedia({ reducedMotion: motion });
  await mountLayout(page, body, { basePath });
  await loadChatOverviewModules(page, basePath, { ...sidePanelModules, ...modules });
  await page.evaluate(startSidePanel, { deviceId: SIDE_PANEL_DEVICE, projectId: SIDE_PANEL_PROJECT,
    agentIds, preferred, hash });
  await page.locator("body[data-layout]").waitFor({ state: "attached" });
}

/** The inbox's key for a seeded chat (core/inboxConversations.js `chatRowKey`). */
export const sidePanelChatKey = (agentId = SIDE_PANEL_AGENTS[0]) =>
  `chat:${JSON.stringify([`${SIDE_PANEL_DEVICE}/${SIDE_PANEL_PROJECT}`, agentId])}`;

/** Open a seeded chat from the Inbox, which a phone keeps closed until asked. */
export async function openInboxChat(page, agentId) {
  if (page.viewportSize().width <= 520) await page.locator("#inbox-open").click();
  await clickInboxChatTitle(page, agentId);
}

/** A row's midpoint can land on an action when the mouse enters it. */
export async function clickInboxChatTitle(page, agentId) {
  const row = await inboxChatRow(page, agentId);
  await row.locator(".conversation-name").click();
}

/** The inbox's row for one of the seeded chats, its group opened if folded. */
export async function inboxChatRow(page, agentId = SIDE_PANEL_AGENTS[0]) {
  const row = page.locator(`#inbox-list .conversation-row[data-key=${JSON.stringify(sidePanelChatKey(agentId))}] button[data-conversation-key]`);
  await page.locator("#inbox-list [data-inbox-group] > button").first().waitFor({ state: "attached" });
  const folded = page.locator('#inbox-list [data-inbox-group] > button[aria-expanded="false"]');
  while (!(await row.count()) && await folded.count()) await folded.first().click();
  return row;
}
