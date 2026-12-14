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
async function openSettings(page, basePath, { support, section = "", hooks = listed.hooks, calls = null, failWebhooks = false }) {
  await mountProjectFlow(page, basePath, { greeting: false, accountId, modules: pageModules });
  if (failWebhooks) await greetRefusingWebhookReads(page);
  await page.evaluate(async ({ support, section, listed, hooks, calls }) => {
    const { app, cache, webhookCache } = window.__layoutModules;
    const deviceId = "flow-device";
    await cache.writeCached({ deviceId, entityId: "p", kind: "project-settings" }, window.__flowDevices[deviceId].record);
    await webhookCache.rememberWebhookSupport(deviceId, { webhooks: { v1: support } });
    await webhookCache.writeInventoryPage(deviceId, "p",
      { hooks, nextCursor: null, serverNowMs: listed.server_now_ms }, { cursor: null });
    if (calls) await webhookCache.writeCallsPage(deviceId, hooks[0].hook_id, calls, { cursor: null });
    document.body.insertAdjacentHTML("beforeend", '<div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>');
    history.replaceState(null, "", `#/device/flow-device/project/p/settings${section ? `/${section}` : ""}`);
    app.App.gated = false;
    app.initRouter();
    app.render();
  }, { support, section, listed, hooks, calls });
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

const handedOff = code => ({ ...listed.hooks[0], hook_id: `hook-${code}`, label: `Hook ${code}`,
  last_call: { ...listed.hooks[0].last_call, delivery_id: `delivery-${code}`, state: "refused", failure_code: code } });

it("explains each hand-off refusal plainly in project settings", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openSettings(page, basePath, { support: true, section: "webhooks",
      hooks: [handedOff("target_closed"), handedOff("delivery_failed")] });
    const closed = page.locator('[data-webhook-row="hook-target_closed"]');
    const failed = page.locator('[data-webhook-row="hook-delivery_failed"]');
    await closed.getByText("The target agent or conversation was closed, so Build didn't hand the call to it").waitFor();
    await failed.getByText("Build couldn't confirm delivery to the agent after 10 attempts").waitFor();
    for (const row of [closed, failed]) expect(await row.innerText()).not.toMatch(/not recognised|script/i);
  });
}, 30_000);

// The device greets with webhooks.v1, then refuses every webhook read.
const greetRefusingWebhookReads = page => page.evaluate(async () => {
  const original = window.__flowCall;
  window.__webhookReads = [];
  window.__flowCall = async (deviceId, method, params) => {
    if (method === "session.hello") {
      const hello = await original(deviceId, method, params);
      return { ...hello, capabilities: [...hello.capabilities, "webhooks.v1"], events: ["webhooks.changed"] };
    }
    if (method.startsWith("webhooks.")) {
      window.__webhookReads.push(method);
      throw Object.assign(new Error("The device failed."), { code: "internal" });
    }
    return original(deviceId, method, params);
  };
  await window.__flowGreet("flow-device", true);
});

it("keeps the cached list and calls painted when webhooks.list and webhooks.calls fail", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const callsResult = contract.methods["webhooks.calls"].result;
    const cachedCalls = { calls: callsResult.calls, nextCursor: null, serverNowMs: callsResult.server_now_ms };
    await openSettings(page, basePath, { support: true, section: "webhooks", calls: cachedCalls, failWebhooks: true });
    const row = page.locator('[data-webhook-row="hook-synthetic-1"]');
    await row.getByText("Synthetic deploys").waitFor();
    const held = () => page.evaluate(async () => {
      const { webhookCache } = window.__layoutModules;
      return { list: await webhookCache.readInventory("flow-device", "p"), calls: await webhookCache.readCalls("flow-device", "hook-synthetic-1") };
    });
    const before = await held();
    await page.waitForFunction(() => window.__webhookReads.includes("webhooks.list"));
    await row.getByRole("button", { name: "Recent calls" }).click();
    await page.waitForFunction(() => window.__webhookReads.includes("webhooks.calls"));
    const recent = page.locator('[data-webhook-calls="hook-synthetic-1"]');
    await recent.getByText("Not received within seven days").waitFor();
    await page.waitForTimeout(50);
    expect(await row.getByText("Synthetic deploys").count()).toBe(1);
    expect(await recent.getByText("The script ran out of time").count()).toBe(1);
    expect(await page.locator("[data-settings-webhooks] [role=alert]").innerText()).toBe("");
    expect(await held()).toEqual(before);
    expect(before.list.hooks.map(hook => hook.hook_id)).toEqual(["hook-synthetic-1"]);
    expect(before.calls.calls).toHaveLength(3);
  });
}, 30_000);
