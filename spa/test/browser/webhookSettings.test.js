import { expect, it } from "vitest";
import contract from "../../../fixtures/webhooks/settings-v1.json" with { type: "json" };
import { browserSinkContains } from "./secretBrowserSinks.mjs";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const { methods } = contract;
const listed = methods["webhooks.list"].result;
const lastListPage = methods["webhooks.list"].examples[0].result;
const calls = methods["webhooks.calls"].result;
const onDevice = methods["webhooks.calls"].examples.find(example => example.name === "on_device").result;
const rotated = methods["webhooks.rotate"].result;
const alreadyShown = methods["webhooks.rotate"].examples[0].result;
const unissued = methods["webhooks.list"].examples.find(example => example.name === "credential_not_issued").result;
const superseded = methods["webhooks.rotate"].examples.find(example => example.name === "superseded").result;
const handoffRefused = methods["webhooks.calls"].examples.find(example => example.name === "handoff_refused").result;
const CREDENTIAL = rotated.credential;
const PROJECT = "project-synthetic";
const hook = listed.hooks[0];
const projectScope = (result, projectId = PROJECT) => ({ ...result, scope: { project_id: projectId } });

// Every bridge call is held until the test answers it, so a call nobody
// answers is a device that never replies: the panel must still paint.
async function openPanel(page, basePath, { projectId = PROJECT, support = true, inventory } = {}) {
  await mountLayout(page, '<div id="panel"></div><div id="overlay"></div>', { basePath });
  await loadBrowserModules(page, {
    panel: "src/core/webhookPanel.js",
    cache: "src/core/webhookCache.js",
    events: "src/core/webhookEvents.js",
  }, basePath);
  await page.evaluate(async ({ projectId, support, inventory, rotated }) => {
    const { panel, cache } = window.__layoutModules;
    window.__calls = [];
    window.__rotated = rotated;
    const context = {
      deviceId: "laptop",
      active: () => true,
      rpc: (method, params) => new Promise((resolve, reject) => window.__calls.push({ method, params, resolve, reject })),
    };
    if (support !== null) await cache.rememberWebhookSupport("laptop", { webhooks: { v1: support } });
    if (inventory) await cache.writeInventoryPage("laptop", projectId, inventory, { cursor: null });
    window.__mount = (scope = projectId) => panel.mountWebhookSettings(document.querySelector("#panel"), {
      context, projectId: scope, overlay: document.querySelector("#overlay"),
    });
    window.__panel = window.__mount();
  }, { projectId, support, inventory, rotated });
}

const callCount = page => page.evaluate(() => window.__calls.length);
const waitForCall = (page, count) => page.waitForFunction(n => window.__calls.length >= n, count);
const callAt = (page, index) => page.evaluate(i => {
  const { method, params } = window.__calls[i];
  return { method, params };
}, index);
const answer = (page, index, result) => page.evaluate(({ i, result }) => window.__calls[i].resolve(result), { i: index, result });
const refuse = (page, index, code, message = code) => page.evaluate(({ i, code, message }) =>
  window.__calls[i].reject(Object.assign(new Error(message), { code })), { i: index, code, message });
const panelText = page => page.locator("#panel").innerText();
const hookRow = (page, id = hook.hook_id) => page.locator(`[data-webhook-row="${id}"]`);
const cachedInventory = (page, projectId = PROJECT) =>
  page.evaluate(id => window.__layoutModules.cache.readInventory("laptop", id), projectId);
const inventoryPage = result => ({ hooks: result.hooks, nextCursor: result.next_cursor, serverNowMs: result.server_now_ms });

it("stays hidden until the bridge advertises webhooks.v1, then pulls the scope", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath, { support: false });
    expect(await page.locator("#panel").innerHTML()).toBe("");
    expect(await callCount(page)).toBe(0);
    await page.evaluate(() => window.__layoutModules.cache.rememberWebhookSupport("laptop", { webhooks: { v1: true } }));
    await page.getByText("No saved list yet.").waitFor();
    await waitForCall(page, 1);
    expect(await callAt(page, 0)).toEqual({ method: "webhooks.list", params: { project_id: PROJECT, cursor: null, limit: 50 } });
    await answer(page, 0, { ...listed, next_cursor: null, hooks: [] });
    await page.getByText("No webhooks. Agents register them with their own tools.").waitFor();
  });
}, 30_000);

it("paints the cached inventory while the device never answers", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath, { inventory: inventoryPage(listed) });
    const row = hookRow(page);
    await row.getByText("Synthetic deploys").waitFor();
    const text = await row.innerText();
    expect(text).toContain("Synthetic agent");
    expect(text).toContain("2 pending");
    expect(text).toContain("oldest 3m");
    expect(text).toContain("Script failed");
    expect(text).toContain("The script ran out of time");
    expect(text).toContain("2027-01-15 08:08 UTC");
    expect(text).toContain("Credential version 2");
    expect(await page.getByText("No saved list yet.").count()).toBe(0);
    await waitForCall(page, 1);
    await refuse(page, 0, "unavailable", "This device is offline.");
    await page.waitForTimeout(50);
    expect(await hookRow(page).count()).toBe(1);
  });
}, 30_000);

it("pages with the cursor and restarts from the first page when the cursor is stale", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath);
    await waitForCall(page, 1);
    await answer(page, 0, listed);
    await hookRow(page).waitFor();
    await page.getByRole("button", { name: "Load more webhooks" }).click();
    await waitForCall(page, 2);
    expect((await callAt(page, 1)).params).toEqual({ project_id: PROJECT, cursor: listed.next_cursor, limit: 50 });
    await answer(page, 1, projectScope(lastListPage));
    await hookRow(page, "hook-synthetic-2").getByText("Removed agent").waitFor();
    expect(await hookRow(page).count()).toBe(1);
    expect(await page.getByRole("button", { name: "Load more webhooks" }).count()).toBe(0);
    await page.evaluate(() => window.__layoutModules.cache.writeInventoryPage("laptop", "project-synthetic",
      { hooks: [], nextCursor: "cursor-stale", serverNowMs: 1 }, { cursor: null }));
    await page.getByRole("button", { name: "Load more webhooks" }).click();
    await waitForCall(page, 3);
    await refuse(page, 2, "conflict", "The cursor is stale.");
    await waitForCall(page, 4);
    expect((await callAt(page, 3)).params).toEqual({ project_id: PROJECT, cursor: null, limit: 50 });
  });
}, 30_000);

it("refuses a reply for another scope and a first page from an older pull", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath);
    await waitForCall(page, 1);
    await answer(page, 0, projectScope(listed, "project-other"));
    await page.getByText("No saved list yet.").waitFor();
    expect(await cachedInventory(page)).toBeNull();
    expect(await cachedInventory(page, "project-other")).toBeNull();
    await page.evaluate(() => window.__layoutModules.events.webhooksChangedOn("laptop", {
      type: "webhooks.changed", project_id: "project-synthetic", hook_ids: [], revision: 2, truncated: false,
    }));
    await waitForCall(page, 2);
    await page.evaluate(() => window.__layoutModules.events.webhooksChangedOn("laptop", {
      type: "webhooks.changed", project_id: "project-synthetic", hook_ids: [], revision: 3, truncated: false,
    }));
    await waitForCall(page, 3);
    await answer(page, 2, { ...listed, hooks: [], next_cursor: null });
    await page.getByText("No webhooks. Agents register them with their own tools.").waitFor();
    await answer(page, 1, listed);
    await page.waitForTimeout(50);
    expect((await cachedInventory(page)).hooks).toEqual([]);
    expect(await hookRow(page).count()).toBe(0);
  });
}, 30_000);

it("re-pulls on webhooks.changed for its scope only, and refreshes open calls", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath);
    await waitForCall(page, 1);
    await answer(page, 0, listed);
    await hookRow(page).getByRole("button", { name: "Recent calls" }).click();
    await waitForCall(page, 2);
    expect(await callAt(page, 1)).toEqual({ method: "webhooks.calls", params: { hook_id: hook.hook_id, cursor: null, limit: 20 } });
    await answer(page, 1, onDevice);
    const recent = page.locator(`[data-webhook-calls="${hook.hook_id}"]`);
    await recent.getByText("Script running").waitFor();
    const text = await recent.innerText();
    for (const label of ["Received by this device", "Refused", "The hook's target changed", "Processing interrupted after three attempts"]) {
      expect(text).toContain(label);
    }
    const fire = event => page.evaluate(event => window.__layoutModules.events.webhooksChangedOn("laptop", event), event);
    await fire({ type: "webhooks.changed", project_id: "project-other", hook_ids: ["hook-other"], revision: 2, truncated: false });
    await page.waitForTimeout(50);
    expect(await callCount(page)).toBe(2);
    await fire({ type: "webhooks.changed", project_id: PROJECT, hook_ids: [hook.hook_id], revision: 3, truncated: false });
    await waitForCall(page, 4);
    const methodsCalled = [await callAt(page, 2), await callAt(page, 3)].map(call => call.method).sort();
    expect(methodsCalled).toEqual(["webhooks.calls", "webhooks.list"]);
  });
}, 30_000);

it("pages recent calls and labels expiry", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath, { inventory: inventoryPage(listed) });
    await waitForCall(page, 1);
    await hookRow(page).getByRole("button", { name: "Recent calls" }).click();
    await waitForCall(page, 2);
    await answer(page, 1, calls);
    const recent = page.locator(`[data-webhook-calls="${hook.hook_id}"]`);
    await recent.getByText("Not received within seven days").waitFor();
    await recent.getByRole("button", { name: "More calls" }).click();
    await waitForCall(page, 3);
    expect((await callAt(page, 2)).params).toEqual({ hook_id: hook.hook_id, cursor: calls.next_cursor, limit: 20 });
    await answer(page, 2, methods["webhooks.calls"].examples[0].result);
    await recent.getByText("Delivered to the agent's queue").waitFor();
    expect(await recent.getByText("Expired").count()).toBe(1);
    expect(await recent.getByRole("button", { name: "More calls" }).count()).toBe(0);
  });
}, 30_000);

it("states the pending count before deleting and asks again when it changed", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath);
    await waitForCall(page, 1);
    await answer(page, 0, listed);
    await hookRow(page).getByRole("button", { name: "Delete…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("2 pending calls will be cancelled and never reach the agent.").waitFor();
    await dialog.getByRole("button", { name: "Delete webhook" }).click();
    await waitForCall(page, 2);
    const first = await callAt(page, 1);
    expect(first.method).toBe("webhooks.delete");
    expect(first.params).toMatchObject({ hook_id: hook.hook_id, expected_pending: 2 });
    await refuse(page, 1, "conflict", "The pending count changed.");
    await waitForCall(page, 3);
    expect((await callAt(page, 2)).method).toBe("webhooks.list");
    const grown = { ...hook, pending: { ...hook.pending, count: 3 } };
    await answer(page, 2, { ...listed, hooks: [grown] });
    await dialog.getByText("3 pending calls will be cancelled and never reach the agent.").waitFor();
    await dialog.getByText("The pending count changed since you opened this.").waitFor();
    await dialog.getByRole("button", { name: "Delete webhook" }).click();
    await waitForCall(page, 4);
    const second = await callAt(page, 3);
    expect(second.params).toMatchObject({ hook_id: hook.hook_id, expected_pending: 3 });
    expect(second.params.operation_id).not.toBe(first.params.operation_id);
    await answer(page, 3, methods["webhooks.delete"].result);
    await waitForCall(page, 5);
    expect((await callAt(page, 4)).method).toBe("webhooks.list");
  });
}, 30_000);

it("cancelling the delete confirmation sends nothing", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath, { inventory: inventoryPage(listed) });
    await waitForCall(page, 1);
    await hookRow(page).getByRole("button", { name: "Delete…" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    expect(await callCount(page)).toBe(1);
  });
}, 30_000);

it("offers no destructive action on a deleted hook", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const revoked = { ...hook, state: "revoked" };
    await openPanel(page, basePath, { inventory: { ...inventoryPage(listed), hooks: [revoked] } });
    await hookRow(page).getByText("Deleted").waitFor();
    expect(await hookRow(page).getByRole("button", { name: "Delete…" }).isDisabled()).toBe(true);
    expect(await hookRow(page).getByRole("button", { name: "Rotate credential…" }).isDisabled()).toBe(true);
  });
}, 30_000);

it("keeps a hook whose pairing was replaced readable but offers no rotation", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const replaced = methods["webhooks.list"].examples.find(example => example.name === "pairing_replaced").result;
    const cancelled = methods["webhooks.calls"].examples.find(example => example.name === "pairing_replaced").result;
    const stale = replaced.hooks[0];
    await openPanel(page, basePath, { inventory: inventoryPage(replaced) });
    const row = hookRow(page, stale.hook_id);
    await row.getByText("Device pairing replaced", { exact: true }).waitFor();
    expect(await row.getByRole("button", { name: "Rotate credential…" }).count()).toBe(0);
    expect(await row.getByRole("button", { name: "Get credential" }).count()).toBe(0);
    expect(await row.getByRole("button", { name: "Delete…" }).count()).toBe(0);
    await row.getByRole("button", { name: "Recent calls" }).click();
    await waitForCall(page, 2);
    expect(await callAt(page, 1)).toEqual({ method: "webhooks.calls", params: { hook_id: stale.hook_id, cursor: null, limit: 20 } });
    await answer(page, 1, cancelled);
    const recent = page.locator(`[data-webhook-calls="${stale.hook_id}"]`);
    await recent.getByText("whether it ran is unknown").first().waitFor();
    expect(await recent.getByText("Cancelled").count()).toBe(2);
  });
}, 30_000);

it("shows a rotated credential once and keeps it out of storage, the page and the console", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const logged = [];
    page.on("console", message => logged.push(message.text()));
    await openPanel(page, basePath, { inventory: inventoryPage(listed) });
    await waitForCall(page, 1);
    await hookRow(page).getByRole("button", { name: "Rotate credential…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Keep the old credential for up to 15 minutes").waitFor();
    await dialog.getByLabel("Keep the old credential for up to 15 minutes").check();
    await dialog.getByRole("button", { name: "Rotate" }).click();
    await waitForCall(page, 2);
    const sent = await callAt(page, 1);
    expect(sent.method).toBe("webhooks.rotate");
    expect(sent.params).toMatchObject({ hook_id: hook.hook_id, mode: "overlap" });
    expect(sent.params.operation_id).toMatch(/^[0-9a-f-]{36}$/);
    await answer(page, 1, rotated);
    const field = dialog.getByLabel(`${rotated.header_name} value`);
    await field.waitFor();
    expect(await field.inputValue()).toBe(CREDENTIAL);
    await dialog.getByText("This is the only time Build shows this credential.").waitFor();
    await dialog.getByText("The old credential keeps working until 2027-01-15 08:25 UTC.").waitFor();
    expect(await browserSinkContains(page, CREDENTIAL)).toBe(false);
    const heldAnywhere = () => page.evaluate(credential => document.body.innerHTML.includes(credential)
      || [...document.querySelectorAll("input")].some(input => input.value === credential), CREDENTIAL);
    await dialog.getByRole("button", { name: "Done" }).click();
    // Wiped as the dialog starts to close, not when its animation ends.
    expect(await heldAnywhere()).toBe(false);
    await dialog.waitFor({ state: "detached" });
    expect(await page.evaluate(credential => document.body.innerHTML.includes(credential)
      || [...document.querySelectorAll("input")].some(input => input.value === credential), CREDENTIAL)).toBe(false);
    expect(await browserSinkContains(page, CREDENTIAL)).toBe(false);
    expect(logged.join("\n")).not.toContain(CREDENTIAL);
    await waitForCall(page, 3);
    expect((await callAt(page, 2)).method).toBe("webhooks.list");
  });
}, 30_000);

it("ignores a rotation reply that arrives after the panel was disposed", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath, { inventory: inventoryPage(listed) });
    await waitForCall(page, 1);
    await hookRow(page).getByRole("button", { name: "Rotate credential…" }).click();
    const dialog = page.locator(".webhook-rotate");
    await dialog.getByRole("button", { name: "Rotate" }).click();
    await waitForCall(page, 2);
    expect((await callAt(page, 1)).method).toBe("webhooks.rotate");
    // The reply lands while the closing modal is still attached and animating.
    const held = await page.evaluate(async credential => {
      window.__panel.dispose();
      const attached = document.querySelector(".webhook-rotate")?.isConnected === true;
      window.__calls[1].resolve({ ...window.__rotated, credential });
      await Promise.resolve(); await Promise.resolve(); await new Promise(requestAnimationFrame);
      return { attached, painted: document.body.innerHTML.includes(credential)
        || [...document.querySelectorAll("input")].some(input => input.value === credential) };
    }, CREDENTIAL);
    expect(held).toEqual({ attached: true, painted: false });
    await dialog.waitFor({ state: "detached" });
    expect(await browserSinkContains(page, CREDENTIAL)).toBe(false);
  });
}, 30_000);

it("explains a lost rotation and rotates again with a new operation id", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath, { inventory: inventoryPage(listed) });
    await waitForCall(page, 1);
    await hookRow(page).getByRole("button", { name: "Rotate credential…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Revoke the old credential now").check();
    await dialog.getByRole("button", { name: "Rotate" }).click();
    await waitForCall(page, 2);
    const first = await callAt(page, 1);
    expect(first.params.mode).toBe("immediate");
    await refuse(page, 1, "unavailable", "The device stopped answering.");
    await dialog.getByText("Build cannot show the new credential, and it cannot be recovered.").waitFor();
    await dialog.getByRole("button", { name: "Rotate again" }).click();
    await waitForCall(page, 3);
    const second = await callAt(page, 2);
    expect(second.params.operation_id).not.toBe(first.params.operation_id);
    await answer(page, 2, alreadyShown);
    await dialog.getByText("Build cannot show the new credential, and it cannot be recovered.").waitFor();
    expect(await dialog.locator("input[readonly]").count()).toBe(0);
  });
}, 30_000);

it("keeps device and project scopes apart", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath, { projectId: null });
    await waitForCall(page, 1);
    expect((await callAt(page, 0)).params).toEqual({ cursor: null, limit: 50 });
    await answer(page, 0, { ...listed, scope: { project_id: null } });
    await hookRow(page).waitFor();
    expect(await hookRow(page).getByText(PROJECT).count()).toBe(1);
    expect((await cachedInventory(page, null)).hooks).toHaveLength(1);
    expect(await cachedInventory(page)).toBeNull();
  });
}, 30_000);

it("gets a first credential through an immediate rotation and shows it once", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const logged = [];
    page.on("console", message => logged.push(message.text()));
    const fresh = unissued.hooks[0];
    await openPanel(page, basePath, { inventory: inventoryPage(unissued) });
    await waitForCall(page, 1);
    const row = hookRow(page, fresh.hook_id);
    expect(await row.getByRole("button", { name: "Rotate credential…" }).count()).toBe(0);
    await row.getByRole("button", { name: "Get credential" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Build shows this credential once and does not save it.").waitFor();
    await dialog.getByText("If you lose it, getting a new one replaces it.").waitFor();
    expect(await dialog.getByRole("radio").count()).toBe(0);
    await dialog.getByRole("button", { name: "Get credential" }).click();
    await waitForCall(page, 2);
    const sent = await callAt(page, 1);
    expect(sent.method).toBe("webhooks.rotate");
    expect(sent.params).toMatchObject({ hook_id: fresh.hook_id, mode: "immediate" });
    expect(sent.params.operation_id).toMatch(/^[0-9a-f-]{36}$/);
    await answer(page, 1, { ...rotated, hook_id: fresh.hook_id, key_version: 1, previous_valid_until_ms: null });
    const field = dialog.getByLabel(`${rotated.header_name} value`);
    await field.waitFor();
    expect(await field.inputValue()).toBe(CREDENTIAL);
    await dialog.getByText("This is the only time Build shows this credential.").waitFor();
    await dialog.getByText("If you lose it, getting a new one replaces it.").waitFor();
    const words = await dialog.innerText();
    expect(words).not.toMatch(/recover|old credential/i);
    await dialog.getByRole("button", { name: "Done" }).click();
    await dialog.waitFor({ state: "detached" });
    expect(await page.evaluate(credential => document.body.innerHTML.includes(credential)
      || [...document.querySelectorAll("input")].some(input => input.value === credential), CREDENTIAL)).toBe(false);
    expect(await browserSinkContains(page, CREDENTIAL)).toBe(false);
    expect(logged.join("\n")).not.toContain(CREDENTIAL);
    await waitForCall(page, 3);
    expect((await callAt(page, 2)).method).toBe("webhooks.list");
  });
}, 30_000);

it("offers a new credential, never a recovered one, when the first reply is lost", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const fresh = unissued.hooks[0];
    await openPanel(page, basePath, { inventory: inventoryPage(unissued) });
    await waitForCall(page, 1);
    await hookRow(page, fresh.hook_id).getByRole("button", { name: "Get credential" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Get credential" }).click();
    await waitForCall(page, 2);
    await refuse(page, 1, "unavailable", "The device stopped answering.");
    await dialog.getByText("Build cannot show the credential, and it cannot be recovered.").waitFor();
    await dialog.getByRole("button", { name: "Get a new credential" }).click();
    await waitForCall(page, 3);
    const [first, second] = [await callAt(page, 1), await callAt(page, 2)];
    expect(second.params).toMatchObject({ hook_id: fresh.hook_id, mode: "immediate" });
    expect(second.params.operation_id).not.toBe(first.params.operation_id);
  });
}, 30_000);

it("explains hand-off refusals in recent calls without blaming the script", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPanel(page, basePath, { inventory: inventoryPage(listed) });
    await waitForCall(page, 1);
    await hookRow(page).getByRole("button", { name: "Recent calls" }).click();
    await waitForCall(page, 2);
    await answer(page, 1, handoffRefused);
    const recent = page.locator(`[data-webhook-calls="${hook.hook_id}"]`);
    await recent.getByText("Build couldn't confirm delivery to the agent after 10 attempts").waitFor();
    await recent.getByText("The target agent or conversation was closed, so Build didn't hand the call to it").waitFor();
    const text = await recent.innerText();
    expect(text).not.toContain("not recognised");
    expect(text).not.toContain("Script failed");
  });
}, 30_000);

for (const [scope, projectId] of [["project", PROJECT], ["device", null]]) {
  it(`keeps the cached ${scope} list and calls painted when webhooks.list and webhooks.calls fail`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      const scoped = projectScope(listed, projectId);
      await openPanel(page, basePath, { projectId, inventory: inventoryPage(scoped) });
      await page.evaluate(async ({ hookId, page }) => window.__layoutModules.cache.writeCallsPage("laptop", hookId, page, { cursor: null }),
        { hookId: hook.hook_id, page: { calls: calls.calls, nextCursor: null, serverNowMs: calls.server_now_ms } });
      const heldList = await cachedInventory(page, projectId);
      const heldCalls = () => page.evaluate(id => window.__layoutModules.cache.readCalls("laptop", id), hook.hook_id);
      const callsBefore = await heldCalls();
      await waitForCall(page, 1);
      await refuse(page, 0, "unavailable", "This device is offline.");
      await hookRow(page).getByRole("button", { name: "Recent calls" }).click();
      const recent = page.locator(`[data-webhook-calls="${hook.hook_id}"]`);
      await recent.getByText("Not received within seven days").waitFor();
      await waitForCall(page, 2);
      expect((await callAt(page, 1)).method).toBe("webhooks.calls");
      await refuse(page, 1, "internal", "The device failed.");
      await page.waitForTimeout(50);
      expect(await hookRow(page).getByText("Synthetic deploys").count()).toBe(1);
      expect(await recent.getByText("The script ran out of time").count()).toBe(1);
      expect(await cachedInventory(page, projectId)).toEqual(heldList);
      expect(await heldCalls()).toEqual(callsBefore);
      expect(await page.locator("#panel [role=alert]").innerText()).toBe("");
    });
  }, 30_000);
}

for (const [name, reply] of [["as sent", superseded], ["even with a stray value", { ...superseded, credential: CREDENTIAL }]]) {
  it(`reveals nothing when a newer rotation superseded the reply (${name}) and refreshes the row from it`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await openPanel(page, basePath, { inventory: inventoryPage(listed) });
      await waitForCall(page, 1);
      await hookRow(page).getByText("Credential version 2").waitFor();
      await hookRow(page).getByRole("button", { name: "Rotate credential…" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Rotate" }).click();
      await waitForCall(page, 2);
      // The dialog is still open, waiting on this operation, when the late reply lands.
      await dialog.getByText("Waiting for the device.").waitFor();
      await answer(page, 1, reply);
      await dialog.getByText("A newer rotation replaced this one.").waitFor();
      await dialog.getByText("This credential cannot be recovered. Rotate again to see a new one.").waitFor();
      expect(await dialog.locator("input").count()).toBe(0);
      expect(await dialog.getByRole("button", { name: "Copy" }).count()).toBe(0);
      expect(await page.evaluate(credential => document.body.innerHTML.includes(credential), CREDENTIAL)).toBe(false);
      await hookRow(page).getByText("Credential version 3").waitFor();
      // The row shows the returned key_version, rotated_at_ms and overlap end.
      expect(await hookRow(page).innerText()).toContain(
        "Credential version 3, rotated 2027-01-15 08:10 UTC; the old one works until 2027-01-15 08:25 UTC");
      const held = await cachedInventory(page);
      expect(held.hooks[0].credential).toEqual({ key_version: 3, rotated_at_ms: superseded.rotated_at_ms,
        previous_valid_until_ms: superseded.previous_valid_until_ms, issued: true });
      expect(JSON.stringify(held)).not.toContain(CREDENTIAL);
      expect(await browserSinkContains(page, CREDENTIAL)).toBe(false);
      await dialog.getByRole("button", { name: "Rotate again" }).click();
      await waitForCall(page, 3);
      const [first, second] = [await callAt(page, 1), await callAt(page, 2)];
      expect(second.method).toBe("webhooks.rotate");
      expect(second.params.operation_id).not.toBe(first.params.operation_id);
    });
  }, 30_000);
}
