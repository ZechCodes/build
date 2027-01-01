import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { clickInboxChatTitle, mountSidePanel, SIDE_PANEL_AGENTS, SIDE_PANEL_DEVICE, SIDE_PANEL_PROJECT,
  sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const modules = { alertCache: "src/core/alertCache.js", alertStore: "src/core/alertStore.js" };
const owner = "panel-project-run";
const agent = SIDE_PANEL_AGENTS[1];
const back = "#conversation-host #rail-panel [data-chat-back]";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups(modules) }); }, 30_000);
afterAll(async () => { await session?.close(); });

function alert(kind) {
  return alertOf({ kind, source: { kind: "agent", entity_id: owner, agent_id: agent, message_id: "message-3" },
    place: { project_id: SIDE_PANEL_PROJECT, agent_id: agent } });
}

async function setAttention(page, unread, alerts, revision) {
  await page.evaluate(async ({ deviceId, owner, agent, unread, alerts, revision }) => {
    const { alertCache, alertStore, cache } = window.__layoutModules;
    const address = { kind: "row", deviceId, entityId: owner };
    const { value } = await cache.readCached(address);
    await cache.writeCached(address, { ...value, agents: value.agents.map(row => ({
      ...row, unread_count: row.id === agent ? unread : 0,
      read_through_sequence: row.id === agent && unread ? 2 : 3,
    })) });
    await alertCache.rememberAlertSupport(deviceId, { alerts: { v1: true } });
    await alertCache.writeOpenAlerts(deviceId, { alerts, revision });
    await alertStore.loadAlerts([deviceId]);
  }, { deviceId: SIDE_PANEL_DEVICE, owner, agent, unread, alerts, revision });
}

function badges(page) {
  return page.evaluate((back) => {
    const opener = document.querySelector("#inbox-open .inbox-open-count");
    const button = document.querySelector(back);
    return {
      opener: [opener.textContent, getComputedStyle(opener).backgroundColor],
      back: [button.querySelector(".back-badge-number").textContent,
        getComputedStyle(button.querySelector(".back-badge-arm")).backgroundColor],
    };
  }, back);
}

it.each([
  ["desktop", { width: 1180, height: 840, deviceScaleFactor: 3 }],
  ["phone", { width: 390, height: 844, hasTouch: true }],
])("shows the Back count and colour on the %s Inbox button", async (size, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, { preferred: "workspace", motion: "reduce", modules });
    const opener = page.locator("#inbox-open");
    await opener.click();
    await clickInboxChatTitle(page);
    await page.locator(back).waitFor();
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

    const scenarios = [
      ["ask", 0, "rgb(255, 159, 28)", ", 1 question"],
      ["update", 0, "rgb(85, 143, 255)", ", 1 update"],
      ["messages", 7, "rgb(90, 255, 194)", ""],
    ];
    let revision = 0;
    for (const [kind, unread, color, suffix] of scenarios) {
      const open = unread ? [] : [alert(kind)];
      revision = open[0]?.revision ?? revision + 1;
      await setAttention(page, unread, open, revision);
      await expect.poll(() => badges(page)).toEqual({ opener: ["1", color], back: ["1", color] });
      const label = `1 unread conversation${suffix}`;
      expect(await opener.getAttribute("aria-label")).toContain(label);
      expect(await page.locator(back).getAttribute("aria-label")).toBe(`Back to Inbox, ${label}`);
      if (size === "desktop") {
        await opener.click();
        await page.locator(back).waitFor({ state: "hidden" });
        await page.mouse.move(100, 80);
        await captureLayout(page, `inbox-count-${kind}.png`);
        await opener.click();
        await page.locator(back).waitFor();
      }
    }

    await setAttention(page, 0, [], revision + 1);
    await expect.poll(() => opener.locator(".inbox-open-count").getAttribute("hidden")).not.toBeNull();
    expect(await page.locator(`${back} .back-badge`).getAttribute("data-digits")).toBe("0");
  }, viewport);
}, 45_000);
