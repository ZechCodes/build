import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { exactModel } from "../dynamicModelFixture.js";

const session = await useLayoutSession();
const deviceId = "catalog-fixture-device";
const modules = {
  app: "src/appState.js", cache: "src/core/localCache.js",
  records: "src/core/settingsRecords.js", fixture: "test/dynamicModelFixture.js",
};
const wizardModules = {
  ...modules, wizard: "src/core/createWorkspaceWizard.js",
  support: "src/core/environmentSupport.js", writes: "src/core/writeOperationRuntime.js",
};
const savedChoice = { provider: "claude_adk", model: "claude-demo", effort: "low" };

async function openProjectWizard(page, basePath, eligible = ["opencode", "pi_rpc"]) {
  await mountLayout(page, '<button id="wizard-opener">New project</button>', { basePath });
  await loadBrowserModules(page, wizardModules, basePath);
  await page.evaluate(async ({ deviceId, savedChoice, eligible }) => {
    const { app, cache, records, fixture, support, writes, wizard } = window.__layoutModules;
    const account = document.createElement("meta");
    account.name = "build-account-id";
    account.content = "00000000-0000-4000-8000-000000000206";
    document.head.append(account);
    app.App.devices = [{ id: deviceId, name: "Fixture laptop", status: "online" }];
    await support.rememberEnvironmentSupport(deviceId, { environments: { list: true, createProject: true, projectOnly: true } });
    const catalog = fixture.dynamicModelReply();
    catalog.dynamic_harnesses = catalog.dynamic_harnesses.filter(({ id }) => eligible.includes(id));
    catalog.providers[0].efforts = ["low"];
    catalog.providers[0].models[0].supports_effort = true;
    await cache.writeCached(records.deviceModelsAddress(deviceId), { ...catalog, dynamic_catalog_supported: true });
    await cache.writeCached(records.deviceSettingsAddress(deviceId), { default_harness: savedChoice.provider, project_agent: savedChoice });
    await cache.writeCached({ deviceId, entityId: "", kind: "environments" }, [
      { environment_id: "target", name: "Fixture environment", sources: [{ path: "/synthetic/project" }] },
    ]);
    window.projectRequests = [];
    await writes.deviceWriteOperations(deviceId).bind({
      session: {
        async callRaw(method, params, options) {
          if (method !== "environment.create_project") return { journal_incarnation: "fixture-journal", operations: [] };
          window.projectRequests.push(JSON.stringify(params));
          return { ok: true, bridge_epoch: "fixture-epoch", write: { phase: "ack", state: "accepted", revision: 1, operation_id: options.write.operation_id } };
        },
        onWriteFrame: () => () => {},
      },
      greeting: {
        bridge_epoch: "fixture-epoch", journal_incarnation: "fixture-journal",
        capabilities: ["bridge.epoch", "environments", "project_only_creation", "models.dynamicCatalog"],
        ack_confirm_methods: ["environment.create_project"],
      },
      active: () => true,
    });
    await wizard.openCreateWorkspaceWizard({ deviceId, environmentId: "target", projectOnly: true }).ready;
  }, { deviceId, savedChoice, eligible });
  await page.locator("#create-work-input").fill("Fixture project");
}

async function sentProjectAgent(page) {
  await page.locator("[data-create-go]").click();
  await page.waitForFunction(() => window.projectRequests.length === 1);
  return page.evaluate(() => JSON.parse(window.projectRequests[0]).project_agent);
}

async function expectVisibleText(container, text) {
  const label = container.getByText(text, { exact: true });
  await label.waitFor({ timeout: 4000 });
  const box = await label.boundingBox();
  expect(box.width).toBeGreaterThan(4);
  expect(box.height).toBeGreaterThan(8);
  expect(await label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
}

it("distinguishes Pi TUI and Pi by visible text before and after choosing their defaults on mobile", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openProjectWizard(page, basePath);
    const trigger = page.locator(".project-agent-picker-trigger");
    const legacy = page.getByRole("button", { name: "Pi TUI", exact: true });
    const pi = page.getByRole("button", { name: "Pi", exact: true });
    await trigger.tap();
    await expectVisibleText(legacy, "Pi TUI");
    await expectVisibleText(pi, "Pi");
    await captureLayout(page, "project-agent-pi-harness-names-mobile.png");

    await legacy.tap();
    await page.getByRole("button", { name: "Default", exact: true }).and(page.locator("[data-agent-picker-model]")).tap();
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
    await expectVisibleText(trigger, "Pi TUI · Default");
    await captureLayout(page, "project-agent-pi-tui-default-mobile.png");

    await trigger.press("Enter");
    await pi.press("Enter");
    await page.getByRole("button", { name: "Use harness default", exact: true }).press("Enter");
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
    await expectVisibleText(trigger, "Pi · Default");
    await captureLayout(page, "project-agent-pi-default-mobile.png");
    expect(await sentProjectAgent(page)).toStrictEqual({ provider: "pi_rpc" });
  }, { width: 390, height: 844, hasTouch: true });
}, 45_000);

it("keeps the selected harness on Escape and commits loading Pi's default with Enter", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openProjectWizard(page, basePath);
    const trigger = page.locator(".project-agent-picker-trigger");
    const pi = page.getByRole("button", { name: "Pi", exact: true });
    const original = await trigger.getAttribute("title");
    expect(original).toContain("Claude demo · low");
    await trigger.press("Enter");
    await pi.press("Enter");
    expect(await page.locator("dynamic-model-picker option").count()).toBe(1);
    await page.keyboard.press("Escape");
    expect(await trigger.getAttribute("title")).toBe("Pi · Default");
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");

    await trigger.press("Enter");
    await pi.press("Enter");
    await captureLayout(page, "project-agent-pi-harness-default.png");
    await page.getByRole("button", { name: "Use harness default", exact: true }).press("Enter", { timeout: 4000 });
    expect(await sentProjectAgent(page)).toStrictEqual({ provider: "pi_rpc" });
  }, { width: 390, height: 844 });
}, 45_000);

it("commits OpenCode's default by pointer and submits only its harness ID", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openProjectWizard(page, basePath);
    await page.locator(".project-agent-picker-trigger").click();
    await page.getByRole("button", { name: "OpenCode", exact: true }).click();
    await page.getByRole("button", { name: "Use harness default", exact: true }).click({ timeout: 4000 });
    expect(await sentProjectAgent(page)).toStrictEqual({ provider: "opencode" });
  }, { width: 1100, height: 800 });
}, 45_000);

it("loads workspace defaults from cache, saves exact values and withdraws dynamic offers on downgrade", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>', { basePath });
    await loadBrowserModules(page, {
      ...modules, settings: "src/sheets/workspaceSettings.js", defaults: "src/core/workspaceDefaults.js",
    }, basePath);
    await page.evaluate(async (deviceId) => {
      const { cache, records, fixture, settings } = window.__layoutModules;
      const address = records.deviceModelsAddress(deviceId);
      const { dynamic_harnesses, ...legacy } = fixture.dynamicModelReply();
      await cache.writeCached(address, { ...legacy, dynamic_harnesses, dynamic_catalog_supported: true });
      settings.openWorkspaceSettings({ id: "work", name: "Fixture work", workspaceKey: `${deviceId}/work` }, {
        deviceId, callRpc: () => new Promise(() => {}),
      });
      window.downgradeCatalog = () => cache.writeCached(address, legacy);
    }, deviceId);
    const model = page.getByRole("combobox", { name: "OpenCode model", exact: true });
    await model.waitFor({ timeout: 5000 });
    await page.getByRole("combobox", { name: "Pi model", exact: true }).waitFor();
    await model.selectOption(exactModel);
    const effort = page.getByLabel("OpenCode reasoning effort", { exact: true });
    await effort.selectOption("big");
    await effort.scrollIntoViewIfNeeded();
    await captureLayout(page, "workspace-dynamic-model-defaults.png");
    const workspaceDefault = () => page.evaluate((deviceId) => window.__layoutModules.defaults
      .agentDefaultsForWorkspace(`${deviceId}/work`, "opencode"), deviceId);
    const expected = { provider: "opencode", model: exactModel, effort: "big" };
    expect(await workspaceDefault()).toEqual(expected);
    await page.evaluate(() => window.downgradeCatalog());
    await model.waitFor({ state: "detached" });
    expect(await page.getByRole("combobox", { name: "Pi model", exact: true }).count()).toBe(0);
    expect(await page.getByLabel("Pi TUI model", { exact: true }).isVisible()).toBe(true);
    expect(await workspaceDefault()).toEqual(expected);
  }, { width: 1100, height: 800 });
}, 45_000);


it.each([
  [["pi_rpc"], ["Pi"]],
  [["opencode"], ["OpenCode"]],
  [["pi_rpc", "opencode"], ["Pi", "OpenCode"]],
  [[], []],
])("shows only the opted-in harnesses in the project picker (%j)", async (eligible, labels) => {
  await session.withPage(async ({ page, basePath }) => {
    await openProjectWizard(page, basePath, eligible);
    await page.locator(".project-agent-picker-trigger").click();
    await expectVisibleText(page.getByRole("button", { name: "Pi TUI", exact: true }), "Pi TUI");
    for (const label of ["Pi", "OpenCode"]) {
      const option = page.getByRole("button", { name: label, exact: true });
      if (labels.includes(label)) await option.waitFor({ timeout: 4000 });
      else expect(await option.count()).toBe(0);
    }
  }, { width: 1100, height: 800 });
}, 45_000);
