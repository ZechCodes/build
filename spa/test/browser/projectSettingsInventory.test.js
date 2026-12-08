import { expect, it } from "vitest";
import { browserSinkContains } from "./secretBrowserSinks.mjs";
import { useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

const inventoryModules = {
  api: "src/core/bridgeApi/index.js",
  inventory: "src/core/secretInventoryRecords.js",
  projectSettingsPage: "src/views/projectSettingsPage.js",
  environmentSettings: "src/sheets/environmentSettings.js",
  settingsRecords: "src/core/settingsRecords.js",
};
const session = await useLayoutSession([deviceShim, flowTerminalShim],
  [...chatOverviewModuleGroups({ ...projectFlowModules, ...inventoryModules }).map(Object.values)]);
const namespace = { deviceId: "flow-device", accountId: "00000000-0000-0000-0000-000000000133" };
const projectScope = { mode: "project", project_id: "p", include_task_attachments: true };
const environmentScope = { mode: "environment", environment_id: "env" };
const cachedRow = (id, name, attributes = {}) => ({
  secret_id: id, name, grant: "project", status: "available", revision: 1, expires_at: null,
  origin: { kind: "thread" }, source: { kind: "project", project_id: "p" }, ...attributes,
});
const userGrant = cachedRow("sec_user", "USER_BUILD_CONFIG", {
  source: { kind: "task", project_id: "p" },
  origin: { kind: "task_body", task_id: "task-user" },
});
const agentGrant = cachedRow("sec_agent", "AGENT_BUILD_CONFIG", {
  source: { kind: "task", project_id: "p" }, attaching_agent_id: "project-sibling",
  origin: { kind: "task_comment", task_id: "task-agent", comment_id: "comment-1" },
  value: "inventory-value-sentinel",
});
const staged = cachedRow("sec_draft", "DRAFT_CONFIG", {
  status: "staged", grant: "agent", source: { kind: "agent", project_id: "p" },
  recipient: { agent_id: "former-agent", owner_id: "project-owner", conversation_id: "retired-thread", generation: "old" },
});
const shared = cachedRow("sec_shared", "SHARED_CONFIG", {
  grant: "environment", source: { kind: "environment", environment_id: "env" },
  origin: { kind: "scope_move" }, overridden: true,
});
const filler = Array.from({ length: 10 }, (_, index) => cachedRow(`sec_filler_${index}`, `CONFIG_${index}`));

async function openInventory(page, basePath, secrets, archived = true) {
  await mountProjectFlow(page, basePath, { greeting: false, accountId: namespace.accountId, modules: inventoryModules });
  await page.evaluate(async ({ namespace, projectScope, environmentScope, secrets, shared, archived }) => {
    const { app, cache, inventory } = window.__layoutModules;
    const { deviceId, accountId } = namespace;
    const inventoryAddress = scope => inventory.managementInventoryAddress(deviceId, accountId, scope);
    window.writeInventory = (scope, rows, time = 1800000000) => cache.writeCached(inventoryAddress(scope), {
      coverage: scope, secrets: rows, server_now: time, clock_now: time, observed_at_ms: Date.now(),
    });
    await cache.writeCached(inventory.inventoryAddress(namespace, "secret-management-support"), {
      management: true, environment: true, taskAttachments: true,
    });
    const project = { ...window.__flowDevices[deviceId].record, environment_id: "env", archived_at: archived ? "2026-11-30" : null };
    await cache.writeCached({ deviceId, entityId: "p", kind: "project-settings" }, project);
    await cache.writeCached({ deviceId, entityId: "", kind: "environments" },
      [{ environment_id: "env", name: "Build environment", home_path: "/fixture/code" }]);
    if (secrets) await window.writeInventory(projectScope, secrets);
    await window.writeInventory(environmentScope, [shared]);
    document.body.insertAdjacentHTML("beforeend", '<div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>');
    history.replaceState(null, "", "#/device/flow-device/project/p/settings/secrets");
    app.App.gated = false;
    app.initRouter();
    app.render();
  }, { namespace, projectScope, environmentScope, secrets, shared, archived });
}

async function greetForActions(page, entries) {
  await page.evaluate(async entries => {
    const call = window.__flowCall;
    window.inventoryCalls = [];
    window.__flowCall = async (deviceId, method, params) => {
      if (method === "session.hello") {
        const greeting = await call(deviceId, method, params);
        return { ...greeting, api_version: "3.43.0", events: ["secrets.changed"], capabilities: [
          ...greeting.capabilities, "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents",
          "secrets.create", "secrets.list", "secrets.revoke", "secrets.audit", "secrets.management",
          "secrets.inventory", "secrets.edit", "secrets.environmentScope", "tasks.secretAttachments", "tasks.secretDetail",
        ].filter(feature => !window.omitEditCapability || feature !== "secrets.edit") };
      }
      if (method === "project.list" || method === "secrets.inventory") return new Promise(() => {});
      if (method === "secrets.edit" && window.inventoryEdit) {
        try { return await window.inventoryEdit(params); }
        catch (error) { throw window.__layoutModules.api.normalizeError(error); }
      }
      if (method === "secrets.revoke") {
        window.inventoryCalls.push({ deviceId, method, params });
        const entry = entries.find(row => row.secret_id === params.secret_id);
        return { secret: { ...entry, status: "revoked", revision: 2 }, revoked_at: 1800000000 };
      }
      if (method === "secrets.audit") {
        if (window.holdAuditRefresh) return new Promise(() => {});
        window.inventoryCalls.push({ deviceId, method, params });
        const later = params.after === "audit_cursor";
        return { events: [{ sequence: later ? 8 : 3, secret_id: params.secret_id, occurred_at: 1800000000,
          actor_kind: "device_user", outcome: later ? "revoked" : "attached", value: "audit-value-sentinel",
        }], next: later ? null : "audit_cursor", server_now: 1800000000 };
      }
      return call(deviceId, method, params);
    };
    await window.__flowGreet();
  }, entries);
}

const row = (page, id) => page.locator(`[data-secret-row][data-patch-key="${id}"]`);

it("distinguishes missing and empty project inventory snapshots before a greeting", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openInventory(page, basePath, null);
    await expect.poll(() => page.getByText("No saved list yet.").count()).toBe(1);
    await page.evaluate(({ scope, staged }) => window.writeInventory({ ...scope, include_task_attachments: false }, [staged]),
      { scope: projectScope, staged });
    await page.getByText("This saved list covers project and agent grants only.").waitFor();
    await row(page, staged.secret_id).getByText(staged.name).waitFor();
    await page.evaluate(scope => window.writeInventory(scope, []), projectScope);
    await page.getByText("No secrets.", { exact: true }).waitFor();
    expect(await page.getByText("No saved list yet.").count()).toBe(0);
  });
}, 30_000);

it("keeps archived project task grants keyed and scoped through cache reorder, expiry and revoke", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const rows = [agentGrant, staged, ...filler, userGrant];
    await openInventory(page, basePath, rows);
    const agent = row(page, agentGrant.secret_id);
    const user = row(page, userGrant.secret_id);
    await agent.getByText(agentGrant.name).waitFor();
    expect(await agent.count()).toBe(1);
    expect(await user.count()).toBe(1);
    expect(await user.getByRole("link", { name: "Task body" }).getAttribute("href"))
      .toBe("#/device/flow-device/project/p/tasks/task-user");
    expect(await agent.getByRole("link", { name: "Task comment" }).getAttribute("href"))
      .toBe("#/device/flow-device/project/p/tasks/task-agent/c/comment-1");
    expect(await agent.getByText("Attached by Docs worker").count()).toBe(1);
    expect(await user.getByText("Attached by you").count()).toBe(1);
    expect(await row(page, staged.secret_id).getByText("former-agent").count()).toBe(1);
    expect(await row(page, staged.secret_id).getByText("Staged").count()).toBe(1);
    expect(await agent.getByRole("button", { name: "Edit" }).count()).toBe(0);
    expect(await agent.evaluate(node => node.outerHTML)).not.toContain("inventory-value-sentinel");
    const scopeFilter = page.getByLabel("Scope", { exact: true });
    await scopeFilter.selectOption("agent");
    expect(await agent.count()).toBe(0);
    expect(await row(page, staged.secret_id).count()).toBe(1);
    await scopeFilter.selectOption("");
    await agent.getByRole("button", { name: "Audit" }).evaluate(button => {
      const scroller = document.querySelector("[data-settings-detail]");
      Object.assign(scroller.style, { height: "300px", overflow: "auto" });
      scroller.scrollTop = 100;
      button.focus({ preventScroll: true });
      window.heldGrant = { button, scroller, scroll: scroller.scrollTop, row: button.closest("[data-secret-row]"),
        previous: button.closest("[data-secret-row]").previousElementSibling };
    });
    await page.evaluate(({ scope, rows }) => window.writeInventory(scope, rows), {
      scope: projectScope, rows: [{ ...agentGrant, name: "ZZ_AGENT_BUILD_CONFIG" },
        ...filler.slice(1), { ...userGrant, expires_at: 1799999999 }, staged],
    });
    await user.getByText("Expired", { exact: true }).waitFor();
    expect(await agent.getByRole("button", { name: "Audit" }).evaluate(button => {
      const held = window.heldGrant;
      return button === held.button && document.activeElement === button && held.scroll > 0
        && held.scroll === held.scroller.scrollTop && held.row.previousElementSibling !== held.previous;
    })).toBe(true);
    expect(await user.getByRole("button", { name: "Revoke" }).count()).toBe(0);
    await greetForActions(page, [{ ...agentGrant, name: "ZZ_AGENT_BUILD_CONFIG" }]);
    await agent.getByRole("button", { name: "Revoke" }).click();
    const confirm = page.locator("[data-settings-overlay]").getByRole("dialog");
    await confirm.getByRole("button", { name: "Revoke" }).click();
    await agent.getByText("Revoked", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.inventoryCalls)).toEqual([{
      deviceId: namespace.deviceId, method: "secrets.revoke",
      params: { scope: agentGrant.source, secret_id: agentGrant.secret_id, operation_id: expect.any(String) },
    }]);
    expect(await user.getByText("Expired", { exact: true }).count()).toBe(1);
  }, { width: 390, height: 700 });
}, 30_000);

it("keeps environment grant and audit nodes while appending scoped audit pages", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openInventory(page, basePath, []);
    await page.getByRole("button", { name: "Build environment" }).click();
    const grant = row(page, shared.secret_id);
    await grant.getByText(shared.name).waitFor();
    expect(await grant.getByText("Environment", { exact: true }).count()).toBe(1);
    expect(await grant.getByText("Overridden in a project").count()).toBe(1);
    await greetForActions(page, [shared]);
    await grant.getByRole("button", { name: "Audit" }).click();
    const audit = page.locator("[data-secret-audit-results]");
    const first = audit.locator('li[data-patch-key="3"]');
    await first.waitFor();
    await first.evaluate(node => {
      const body = node.closest(".settings-sheet-body");
      body.style.maxHeight = "230px";
      body.scrollTop = 52;
      const button = document.querySelector('[data-secret-row] [data-secret-audit]');
      button.focus({ preventScroll: true });
      window.heldAudit = { node, button, body, scroll: body.scrollTop };
    });
    await audit.getByRole("button", { name: "More audit events" }).evaluate(button => button.click());
    await audit.locator('li[data-patch-key="8"]').waitFor();
    expect(await first.evaluate(node => {
      const held = window.heldAudit;
      return node === held.node && document.activeElement === held.button
        && held.scroll > 0 && held.body.scrollTop === held.scroll;
    })).toBe(true);
    expect(await audit.evaluate(node => node.outerHTML)).not.toContain("audit-value-sentinel");
    expect(await page.evaluate(() => window.inventoryCalls.map(call => call.params))).toEqual(
      [null, "audit_cursor"].map(after => ({ scope: shared.source, secret_id: shared.secret_id, after, limit: 100 })));

    const cached = await page.evaluate(async ({ namespace, shared }) => {
      const { cache, inventory } = window.__layoutModules;
      const address = inventory.inventoryAddress(namespace, "secret-management-audit", [shared.source, shared.secret_id]);
      return (await cache.readCached(address)).value;
    }, { namespace, shared });
    expect(cached.events.map(event => event.sequence)).toEqual([3, 8]);
    expect(JSON.stringify(cached)).not.toContain("audit-value-sentinel");

    await page.evaluate(() => { window.holdAuditRefresh = true; });
    await grant.getByRole("button", { name: "Audit" }).evaluate(button => button.click());
    expect(await audit.count()).toBe(0);
    await grant.getByRole("button", { name: "Audit" }).evaluate(button => button.click());
    await audit.locator('li[data-patch-key="8"]').waitFor();

    await grant.getByRole("button", { name: "Revoke" }).click();
    const confirm = page.locator("[data-environment-settings-overlay]").getByRole("dialog");
    await confirm.getByText("Revoke this grant for every project in the environment.").waitFor();
    await confirm.getByRole("button", { name: "Revoke" }).click();
    await grant.getByText("Revoked", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.inventoryCalls.at(-1))).toEqual({
      deviceId: namespace.deviceId, method: "secrets.revoke",
      params: { scope: shared.source, secret_id: shared.secret_id, operation_id: expect.any(String) },
    });
  }, { width: 390, height: 700 });
}, 30_000);


async function expectEditHandoff(page, grant, overlaySelector) {
  const edit = row(page, grant.secret_id).getByRole("button", { name: "Edit", exact: true });
  await expect.poll(() => edit.count()).toBe(1);
  await edit.evaluate(button => { window.expectedEditTrigger = button; });
  await edit.click();
  expect(await page.evaluate(selector => {
    const [{ row, trigger, overlay }] = window.editHandoffs;
    return {
      row, calls: window.editHandoffs.length,
      exactTrigger: trigger === window.expectedEditTrigger,
      exactOverlay: overlay === document.querySelector(selector),
      outsideInventory: !trigger.closest('[aria-label="Secret inventory"]').contains(overlay),
    };
  }, overlaySelector)).toEqual({
    row: grant, calls: 1, exactTrigger: true, exactOverlay: true, outsideInventory: true,
  });
}

it("passes the editable project grant and its trigger to the routed overlay", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openInventory(page, basePath, [userGrant, staged]);
    await row(page, userGrant.secret_id).getByText(userGrant.name).waitFor();
    await page.evaluate(() => {
      const { app, contexts, projectSettingsPage } = window.__layoutModules;
      const route = app.App.route;
      window.editHandoffs = [];
      app.App.viewDispose();
      projectSettingsPage.renderProjectSettings(document.querySelector("#root"), route, contexts.contextFor(route.deviceId), {
        onEdit: request => window.editHandoffs.push(request),
      });
    });
    await row(page, userGrant.secret_id).getByText(userGrant.name).waitFor();
    await page.getByText("Archived project", { exact: true }).waitFor();
    expect(await row(page, userGrant.secret_id).getByRole("button", { name: "Edit", exact: true }).count()).toBe(0);

    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const address = { deviceId: "flow-device", entityId: "p", kind: "project-settings" };
      const { value: project } = await cache.readCached(address);
      await cache.writeCached(address, { ...project, archived_at: null });
    });
    await page.getByRole("button", { name: "Add secret in chat" }).waitFor();
    expect(await row(page, staged.secret_id).getByRole("button", { name: "Edit", exact: true }).count()).toBe(0);
    await expectEditHandoff(page, userGrant, "[data-settings-overlay]");
  });
}, 30_000);

it("passes the editable environment grant and its trigger to the sheet overlay", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openInventory(page, basePath, []);
    const unavailable = { ...shared, secret_id: "sec_unavailable", name: "UNAVAILABLE_CONFIG", status: "unavailable" };
    await page.evaluate(async ({ scope, rows }) => {
      const { contexts, environmentSettings } = window.__layoutModules;
      window.editHandoffs = [];
      await window.writeInventory(scope, rows);
      const { deviceId, rpc } = contexts.contextFor("flow-device");
      environmentSettings.openEnvironmentSettings(scope.environment_id, {
        deviceId, callRpc: rpc, onEdit: request => window.editHandoffs.push(request),
      });
    }, { scope: environmentScope, rows: [shared, unavailable] });
    await row(page, unavailable.secret_id).getByText("Unavailable", { exact: true }).waitFor();
    expect(await row(page, unavailable.secret_id).getByRole("button", { name: "Edit", exact: true }).count()).toBe(0);
    await expectEditHandoff(page, shared, "[data-environment-settings-overlay]");
  });
}, 30_000);

it("keeps the environment sheet open across a cache write missing the environment", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openInventory(page, basePath, []);
    await page.getByRole("button", { name: "Build environment" }).click();
    const name = page.getByLabel("Environment name");
    await name.waitFor();
    await page.evaluate(async () => {
      const { cache, settingsRecords } = window.__layoutModules;
      const address = { deviceId: "flow-device", entityId: "", kind: "environments" };
      const { value: [environment] } = await cache.readCached(address);
      let sawOmission;
      const omitted = new Promise(resolve => { sawOmission = resolve; });
      const watch = settingsRecords.watchSettingsRecord(address, rows => {
        if (rows?.length === 0) sawOmission();
      });
      await cache.writeCached(address, []);
      await omitted;
      watch.dispose();
      await cache.writeCached(address, [{ ...environment, name: "Updated environment" }]);
    });
    await expect.poll(() => name.inputValue({ timeout: 1000 })).toBe("Updated environment");
    expect(await name.isVisible()).toBe(true);
  });
}, 30_000);

it("keeps the revealed edit input and selection outside the retained inventory and wipes it on navigation", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openInventory(page, basePath, [agentGrant, userGrant], false);
    await greetForActions(page, []);
    const edit = row(page, agentGrant.secret_id).getByRole("button", { name: "Edit", exact: true });
    await expect.poll(() => edit.count()).toBe(1);
    await edit.click();
    const dialog = page.locator("[data-settings-overlay]").getByRole("dialog");
    await dialog.getByLabel("Value", { exact: true }).selectOption("replace");
    const input = dialog.getByLabel("New value", { exact: true });
    await input.fill("synthetic-edit-input");
    await dialog.getByRole("button", { name: "Show new value" }).click();
    await input.evaluate(node => {
      node.setSelectionRange(1, 6, "backward");
      window.editInput = node;
    });
    await page.evaluate(({ scope, rows }) => window.writeInventory(scope, rows), {
      scope: projectScope, rows: [agentGrant, { ...userGrant, name: "AAA_REORDERED" }],
    });
    await page.getByText("AAA_REORDERED").waitFor();
    expect(await input.evaluate(node => ({
      held: node === window.editInput, focused: node === document.activeElement,
      outside: !node.closest("[data-settings-frame]"), type: node.type, value: node.value,
      selection: [node.selectionStart, node.selectionEnd, node.selectionDirection],
    }))).toEqual({ held: true, focused: true, outside: true, type: "text", value: "synthetic-edit-input",
      selection: [1, 6, "backward"] });
    await page.evaluate(() => { window.location.hash = "#/device/flow-device/project/p/settings/general"; });
    await dialog.waitFor({ state: "detached" });
    expect(await page.evaluate(() => [window.editInput.value, window.editInput.type])).toEqual(["", "password"]);
  });
}, 30_000);

it("confirms a task grant move and wipes a replacement when management support is downgraded", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openInventory(page, basePath, [agentGrant], false);
    await greetForActions(page, []);
    await page.evaluate(() => {
      window.inventoryEdit = async params => {
        window.savedEdit = params;
        return { status: "accepted", revision: 2, expires_at: null,
          successor: { secret_id: "sec_00000000-0000-4000-8000-000000000129", revision: 1, expires_at: null } };
      };
    });
    const edit = row(page, agentGrant.secret_id).getByRole("button", { name: "Edit", exact: true });
    const dialog = page.locator("[data-settings-overlay]").getByRole("dialog");
    await edit.click();
    await dialog.getByLabel("Audience").selectOption({ label: "Environment · Build environment" });
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await dialog.getByText("Confirm audience change").waitFor();
    await dialog.getByText(/Environment · Build environment gains access/).waitFor();
    await dialog.getByText(/The task keeps the revoked attachment/).waitFor();
    expect(await page.evaluate(() => window.savedEdit)).toBeUndefined();
    await dialog.getByRole("button", { name: "Back" }).click();
    await dialog.getByLabel("Value", { exact: true }).selectOption("replace");
    const input = dialog.getByLabel("New value", { exact: true });
    await input.fill("synthetic-downgrade-edit-input");
    await dialog.getByRole("button", { name: "Show new value" }).click();
    await input.evaluate(node => { window.downgradeInput = node; });
    await page.evaluate(async () => { window.omitEditCapability = true; await window.__flowGreet(); });
    await dialog.waitFor({ state: "detached" });
    expect(await page.evaluate(() => [window.downgradeInput.value, window.downgradeInput.type, window.savedEdit]))
      .toEqual(["", "password", undefined]);

    await page.evaluate(async () => { window.omitEditCapability = false; await window.__flowGreet(); });
    await edit.click();
    await dialog.getByLabel("Audience").selectOption({ label: "Environment · Build environment" });
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await dialog.getByRole("button", { name: "Confirm move" }).click();
    await row(page, agentGrant.secret_id).getByText("Revoked", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.savedEdit)).toEqual({
      mode: "apply", device_id: namespace.deviceId, actor: "device_user", source: { scope: "task_attachments", project_id: "p" },
      secret_id: agentGrant.secret_id, operation_id: expect.any(String), expected_revision: 1,
      value_mode: "keep", expiry: { mode: "keep" }, destination: { mode: "set", grant: { scope: "environment", environment_id: "env" } },
    });
  });
}, 30_000);

it("blocks a duplicate submit in another browser tab and recovers the reloaded marker through archive", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const available = { ...userGrant, expires_at: 1800007200 };
    await openInventory(page, basePath, [available], false);
    await greetForActions(page, []);
    const other = await page.context().newPage();
    await other.goto(new URL(`${basePath}src/styles.css`, page.url()).href);
    await openInventory(other, basePath, [available], false);
    await greetForActions(other, []);
    const grant = tab => row(tab, available.secret_id);
    const dialog = tab => tab.locator("[data-settings-overlay]").getByRole("dialog");
    await Promise.all([page, other].map(tab => grant(tab).getByRole("button", { name: "Edit", exact: true }).click()));
    await Promise.all([page, other].map(tab => dialog(tab).getByLabel("Expiry", { exact: true }).selectOption("none")));
    await page.evaluate(() => {
      window.inventoryEdit = params => {
        window.beginEdit = params;
        return new Promise((_resolve, reject) => { window.loseEdit = reject; });
      };
    });
    await dialog(page).getByRole("button", { name: "Save changes" }).click();
    await page.waitForFunction(() => window.beginEdit);
    await expect.poll(() => dialog(other).getByRole("button", { name: "Save changes" }).isDisabled()).toBe(true);
    await page.evaluate(() => window.loseEdit(Object.assign(new Error("synthetic reply loss"), { uncertain: true })));
    await dialog(page).waitFor({ state: "detached" });

    await other.reload();
    await openInventory(other, basePath, [available], true);
    await greetForActions(other, []);
    await grant(other).getByText("Edit pending", { exact: true }).waitFor();
    expect(await grant(other).getByRole("button", { name: "Edit", exact: true }).count()).toBe(0);
    await other.evaluate(() => {
      window.inventoryEdit = async params => {
        window.recoveredEdit = params;
        return { status: "abandoned", revision: 2 };
      };
    });
    await grant(other).getByRole("button", { name: "Check edit result" }).click();
    await grant(other).getByText("Edit pending", { exact: true }).waitFor({ state: "detached" });
    const application = await page.evaluate(() => window.beginEdit);
    expect(await other.evaluate(() => window.recoveredEdit)).toEqual({
      mode: "edit_receipt", source: application.source, secret_id: available.secret_id,
      operation_id: application.operation_id, expected_revision: 1,
    });
    await expect.poll(() => grant(page).getByText("Edit pending", { exact: true }).count()).toBe(0);
    await other.close();
  });
}, 50_000);

it.each(["WebRTC", "HTTP"])("keeps the refusal alert after the pending snapshot settles on %s", async transport => {
  await session.withPage(async ({ page, basePath }) => {
    const available = { ...userGrant, expires_at: 1800007200 };
    await openInventory(page, basePath, [available], false);
    await greetForActions(page, []);
    await page.evaluate(transport => {
      window.inventoryEdit = () => new Promise((_resolve, reject) => {
        window.refuseEdit = () => reject(Object.assign(new Error("secret_conflict"), {
          bridgeRefusal: true, error_code: "conflict", retryable: false, details: {},
          ...(transport === "HTTP" ? { uncertain: false } : {}),
        }));
      });
    }, transport);
    const grant = row(page, available.secret_id);
    const edit = page.locator("[data-settings-overlay]").getByRole("dialog");
    await grant.getByRole("button", { name: "Edit", exact: true }).click();
    await edit.getByLabel("Expiry", { exact: true }).selectOption("none");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await grant.getByText("Edit pending", { exact: true }).waitFor({ state: "attached" });
    await page.evaluate(() => window.refuseEdit());
    await expect.poll(() => grant.getByText("Edit pending", { exact: true }).count()).toBe(0);
    await expect.poll(() => edit.getByRole("button", { name: "Save changes" }).isEnabled()).toBe(true);
    expect(await edit.getByRole("alert").textContent()).toBe("The device refused the edit. Check the current grant and try again.");
  });
}, 30_000);

it.each(["cancel", "navigate"])("settles an accepted edit after the editor is closed by %s", async action => {
  await session.withPage(async ({ page, basePath }) => {
    const available = { ...userGrant, expires_at: 1800007200 };
    await openInventory(page, basePath, [available], false);
    await greetForActions(page, []);
    await page.evaluate(() => {
      window.inventoryEdit = () => new Promise(resolve => {
        window.acceptEdit = () => resolve({ status: "accepted", revision: 2, expires_at: null });
      });
    });
    const grant = row(page, available.secret_id);
    const edit = page.locator("[data-settings-overlay]").getByRole("dialog");
    await grant.getByRole("button", { name: "Edit", exact: true }).click();
    await edit.getByLabel("Expiry", { exact: true }).selectOption("none");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await page.waitForFunction(() => window.acceptEdit);
    if (action === "cancel") await edit.getByRole("button", { name: "Cancel" }).click();
    else await page.evaluate(() => { window.location.hash = "#/device/flow-device/project/p/settings/general"; });
    await edit.waitFor({ state: "detached" });
    await page.evaluate(() => window.acceptEdit());
    if (action === "navigate") await page.evaluate(() => { window.location.hash = "#/device/flow-device/project/p/settings/secrets"; });
    await expect.poll(() => grant.getByText("No expiry", { exact: true }).count()).toBe(1);
    expect(await grant.getByText("Edit pending", { exact: true }).count()).toBe(0);
  });
}, 30_000);

it("shows the unavailable alert when a claimed edit was never sent", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const available = { ...userGrant, expires_at: 1800007200 };
    await openInventory(page, basePath, [available], false);
    await greetForActions(page, []);
    await page.evaluate(() => {
      window.inventoryEdit = async () => {
        throw Object.assign(new Error("synthetic pre-send failure"), { error_code: "unsupported", uncertain: false });
      };
    });
    const dialog = page.locator("[data-settings-overlay]").getByRole("dialog");
    const grant = row(page, available.secret_id);
    await grant.getByRole("button", { name: "Edit", exact: true }).click();
    await dialog.getByLabel("Expiry", { exact: true }).selectOption("none");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect.poll(() => dialog.getByRole("alert").textContent()).toBe("The device cannot accept this edit right now.");
    expect(await grant.getByText("Edit pending", { exact: true }).count()).toBe(0);
  });
}, 30_000);

it.each(["accepted", "refused", "uncertain", "cancelled"])(
  "keeps replacement bytes out of browser state after an edit is %s", async outcome => {
    await session.withPage(async ({ page, basePath }) => {
      const sensitive = `synthetic-browser-edit-${crypto.randomUUID()}`;
      const grant = { ...userGrant, secret_id: "sec_00000000-0000-4000-8000-000000000133" };
      const diagnostics = [];
      page.on("console", message => diagnostics.push(message.text()));
      page.on("request", request => diagnostics.push(request.postData() ?? ""));
      await openInventory(page, basePath, [grant], false);
      await greetForActions(page, []);
      await configureReplacement(page, outcome);
      const dialog = page.locator("[data-settings-overlay]").getByRole("dialog");
      await row(page, grant.secret_id).getByRole("button", { name: "Edit", exact: true }).click();
      await dialog.getByLabel("Value", { exact: true }).selectOption("replace");
      const field = dialog.getByLabel("New value", { exact: true });
      await field.fill(sensitive);
      await field.evaluate(node => { window.qualificationInput = node; });

      if (outcome !== "cancelled") {
        await dialog.getByRole("button", { name: "Save changes" }).click();
        await page.waitForFunction(() => window.qualificationSealed);
      }
      if (outcome === "refused") await dialog.getByRole("alert").waitFor();
      if (outcome === "cancelled" || outcome === "refused") {
        await dialog.getByRole("button", { name: "Cancel" }).click();
      }
      await dialog.waitFor({ state: "detached" });
      expect(await page.evaluate(() => [window.qualificationInput.value, window.qualificationInput.type]))
        .toEqual(["", "password"]);
      const envelope = await page.evaluate(() => window.qualificationSealed);
      if (outcome === "cancelled") expect(envelope).toBeUndefined();
      else expect(envelope?.length).toBeGreaterThan(32_768);

      const markers = [sensitive, envelope].filter(Boolean);
      await assertBrowserMarkersAbsent(page, markers, diagnostics);
      for (const marker of markers) await assertContaminationDetected(page, marker);
      await page.reload();
      await openInventory(page, basePath, [grant], false);
      await assertBrowserMarkersAbsent(page, markers, diagnostics);
    });
  }, 30_000,
);

async function configureReplacement(page, outcome) {
  await page.evaluate(result => {
    // This is the synthetic X25519 base point used by secretEditCodec.test.js.
    window.__layoutModules.app.App.devices.find(device => device.id === "flow-device")
      .transport_public_key_b64 = "CQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const post = BroadcastChannel.prototype.postMessage;
    window.qualificationBroadcast = [];
    BroadcastChannel.prototype.postMessage = function (message) {
      window.qualificationBroadcast.push(message);
      return post.call(this, message);
    };
    window.inventoryEdit = async params => {
      window.qualificationSealed = params.sealed_payload;
      if (result === "accepted") return { status: "accepted", revision: 2, expires_at: null };
      throw Object.assign(new Error("synthetic qualification refusal"), result === "uncertain"
        ? { uncertain: true }
        : { bridgeRefusal: true, error_code: "conflict", uncertain: false });
    };
  }, outcome);
}

async function assertBrowserMarkersAbsent(page, markers, diagnostics) {
  for (const marker of markers) {
    expect(await browserSinkContains(page, marker)).toBe(false);
    expect(diagnostics.some(entry => entry.includes(marker))).toBe(false);
  }
}

async function assertContaminationDetected(page, marker) {
  await page.evaluate(probe => sessionStorage.setItem("qualification-control", probe), marker);
  expect(await browserSinkContains(page, marker)).toBe(true);
  await page.evaluate(() => sessionStorage.removeItem("qualification-control"));
  expect(await browserSinkContains(page, marker)).toBe(false);
}
