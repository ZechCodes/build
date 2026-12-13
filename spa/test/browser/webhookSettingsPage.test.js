import { expect, it } from "vitest";
import contract from "../../../fixtures/webhooks/settings-v1.json" with { type: "json" };
import { useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

const pageModules = {
  webhookCache: "src/core/webhookCache.js",
  projectSettingsPage: "src/views/projectSettingsPage.js",
  settingsRecords: "src/core/settingsRecords.js",
};
const session = await useLayoutSession([deviceShim, flowTerminalShim],
  [...chatOverviewModuleGroups({ ...projectFlowModules, ...pageModules }).map(Object.values)]);
const listed = contract.methods["webhooks.list"].result;
const accountId = "00000000-0000-0000-0000-000000000133";

// The device never greets: everything here is painted from the cache.
async function openSettings(page, basePath, { support, section = "" }) {
  await mountProjectFlow(page, basePath, { greeting: false, accountId, modules: pageModules });
  await page.evaluate(async ({ support, section, listed }) => {
    const { app, cache, webhookCache } = window.__layoutModules;
    const deviceId = "flow-device";
    await cache.writeCached({ deviceId, entityId: "p", kind: "project-settings" }, window.__flowDevices[deviceId].record);
    await webhookCache.rememberWebhookSupport(deviceId, { webhooks: { v1: support } });
    await webhookCache.writeInventoryPage(deviceId, "p",
      { hooks: listed.hooks, nextCursor: null, serverNowMs: listed.server_now_ms }, { cursor: null });
    document.body.insertAdjacentHTML("beforeend", '<div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>');
    history.replaceState(null, "", `#/device/flow-device/project/p/settings${section ? `/${section}` : ""}`);
    app.App.gated = false;
    app.initRouter();
    app.render();
  }, { support, section, listed });
}

const sections = page => page.getByRole("navigation", { name: "Settings sections" });

it("offers the Webhooks section only once the bridge has advertised webhooks", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openSettings(page, basePath, { support: false });
    await sections(page).getByRole("link", { name: "Secrets" }).waitFor();
    expect(await sections(page).getByRole("link", { name: "Webhooks" }).count()).toBe(0);
    await page.evaluate(() => window.__layoutModules.webhookCache.rememberWebhookSupport("flow-device", { webhooks: { v1: true } }));
    await sections(page).getByRole("link", { name: "Webhooks" }).click();
    const row = page.locator('[data-webhook-row="hook-synthetic-1"]');
    await row.getByText("Synthetic deploys").waitFor();
    expect(await row.innerText()).toContain("2 pending");
    expect(await page.getByRole("heading", { name: "Webhooks", level: 1 }).count()).toBe(1);
  });
}, 30_000);

it("says why an opened Webhooks section is empty on a bridge without webhooks", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openSettings(page, basePath, { support: false, section: "webhooks" });
    await page.getByText("This device's bridge does not offer webhooks yet.").waitFor();
    expect(await page.locator("[data-webhook-row]").count()).toBe(0);
  });
}, 30_000);
