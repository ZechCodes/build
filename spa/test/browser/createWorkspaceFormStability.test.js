import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";

const modules = {
  app: "src/appState.js",
  cache: "src/core/localCache.js",
  support: "src/core/environmentSupport.js",
  targets: "src/core/createWorkspaceTargets.js",
  ui: "src/core/localUiState.js",
  wizard: "src/core/createWorkspaceWizard.js",
};
const layout = await useLayoutSession([navigationAppShim], [Object.values(modules)]);

async function openWizard(page, basePath, newEnvironment = false) {
  await mountLayout(page, '<main id="root"></main>', { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async newEnvironment => {
    const { app, cache, support, wizard } = window.__layoutModules;
    const deviceId = "laptop";
    app.App.devices = [{ id: deviceId, name: "Laptop" }, { id: "desktop", name: "Desktop" }, { id: "server", name: "Server" }];
    window.wizardProjects = Array.from({ length: 32 }, (_, index) => ({
      project_id: `project-${index}`, name: `Release plan ${index}`, total_tasks: 3,
    }));
    window.wizardProjectsAddress = { deviceId, entityId: "", kind: "projects" };
    await cache.writeCached(window.wizardProjectsAddress, window.wizardProjects);
    window.enableWizardDevice = id => support.rememberEnvironmentSupport(id, {
      environments: { list: true, create: true, createProject: true },
    });
    await window.enableWizardDevice(deviceId);
    await window.enableWizardDevice("desktop");
    window.wizardScreen = wizard.openCreateWorkspaceWizard(newEnvironment ? { deviceId, newEnvironment } : {});
    await window.wizardScreen.ready;
  }, newEnvironment);
}

async function cacheTraffic(page) {
  await page.evaluate(async () => {
    const { cache, targets } = window.__layoutModules;
    for (let tick = 0; tick < 3; tick++) {
      await cache.writeCached({ deviceId: "laptop", entityId: "project-0", kind: "thread", sub: "conversation-1" },
        { messages: [{ role: "agent", text: `Working (${tick})` }] });
      await cache.writeCached(window.wizardProjectsAddress, window.wizardProjects);
      await targets.readCreateWorkspaceTargets();
    }
  });
}

async function selectText(field, value, direction = "backward", withoutId = false) {
  await field.fill(value);
  const handle = await field.elementHandle();
  await handle.evaluate((element, { direction, withoutId }) => {
    if (withoutId) element.removeAttribute("id");
    element.setSelectionRange(0, 4, direction);
  }, { direction, withoutId });
  return handle;
}

async function expectSelection(field, value, direction = "backward") {
  expect(await field.evaluate(element => ({
    focused: element === document.activeElement,
    value: element.value,
    selection: [element.selectionStart, element.selectionEnd, element.selectionDirection],
  }))).toEqual({ focused: true, value, selection: [0, 4, direction] });
}

async function observeWizard(page) {
  await page.evaluate(() => {
    window.wizardMutationCount = 0;
    window.wizardMutations = new MutationObserver(records => { window.wizardMutationCount += records.length; });
    window.wizardMutations.observe(document.querySelector(".create-workspace-page"), {
      subtree: true, childList: true, attributes: true, characterData: true,
    });
    window.wizardBody = document.querySelector(".create-workspace-page");
  });
}

async function expectQuietWizard(page) {
  expect(await page.evaluate(() => ({
    mounted: window.wizardBody.isConnected, mutations: window.wizardMutationCount,
  }))).toEqual({ mounted: true, mutations: 0 });
}

it("filters during search and preserves selected search and Name through repeated cache writes and new targets", async () => {
  await layout.withPage(async ({ page, basePath }) => {
    await openWizard(page, basePath);
    const search = page.getByRole("searchbox");
    const mountedSearch = await search.elementHandle();
    await search.pressSequentially("Release plan");
    expect(await mountedSearch.evaluate(element => element === document.activeElement)).toBe(true);
    expect(await search.inputValue()).toBe("Release plan");

    const selectedSearch = await selectText(search, "Release plan");
    await observeWizard(page);
    await cacheTraffic(page);
    await expectSelection(selectedSearch, "Release plan");
    await expectQuietWizard(page);
    await page.keyboard.type("rele");
    expect(await search.inputValue()).toBe("release plan");
    expect(await page.getByRole("button", { name: /Release plan 20/ }).count()).toBe(1);

    const name = page.getByRole("textbox", { name: "Name (optional)", exact: true });
    const selectedName = await selectText(name, "Draft workspace", "forward");
    await page.evaluate(() => window.wizardScreen.flushDraft());
    const scroller = page.locator("[data-create-scroll]");
    await scroller.evaluate(element => { element.scrollTop = 160; });
    await observeWizard(page);
    await cacheTraffic(page);
    await expectSelection(selectedName, "Draft workspace", "forward");
    await expectQuietWizard(page);

    await page.evaluate(() => {
      const { cache } = window.__layoutModules;
      return cache.writeCached(window.wizardProjectsAddress, [
        ...window.wizardProjects, { project_id: "added", name: "Release plan added" },
      ]);
    });
    await page.getByRole("button", { name: /Release plan added/ }).waitFor();
    await expectSelection(selectedName, "Draft workspace", "forward");
    expect(await scroller.evaluate(element => element.scrollTop)).toBe(160);
    await captureLayout(page, "creation-workspace-selection.png");
    await page.keyboard.type("New");
    expect(await name.inputValue()).toBe("Newt workspace");
    await page.evaluate(() => window.wizardScreen.flushDraft());
  });
}, 30_000);

it("preserves environment name, source fields and device selection while the environment draft and devices update", async () => {
  await layout.withPage(async ({ page, basePath }) => {
    await openWizard(page, basePath, true);
    const title = page.getByRole("heading", { name: "New environment" });
    const originalTitle = await title.elementHandle();
    await page.getByRole("button", { name: "Use environment" }).click();
    expect(await page.getByRole("alert").textContent()).toBe("Add a folder or Git remote.");
    await page.getByRole("button", { name: "Add Git remote" }).click();
    const remote = page.locator("[data-folder-value]");
    await remote.fill("https://example.com/release.git");
    const name = page.getByRole("textbox", { name: "Environment name (optional)" });
    const selectedName = await selectText(name, "Draft platform");
    await page.evaluate(() => window.wizardScreen.flushDraft());
    await observeWizard(page);
    await cacheTraffic(page);
    await expectSelection(selectedName, "Draft platform");
    await expectQuietWizard(page);
    await page.keyboard.type("New");
    expect(await name.inputValue()).toBe("Newt platform");

    const selectedRemote = await selectText(remote, "https://example.com/release.git", "backward", true);
    const branch = page.locator("[data-folder-branch]");
    const selectedBranch = await selectText(branch, "release", "forward", true);
    await page.evaluate(() => window.wizardScreen.flushDraft());
    await cacheTraffic(page);
    await expectSelection(selectedBranch, "release", "forward");
    await page.keyboard.type("pre");
    expect(await branch.inputValue()).toBe("prease");
    await selectedRemote.focus();
    await selectedRemote.evaluate(element => element.setSelectionRange(0, 4, "backward"));
    await page.evaluate(async () => {
      const { ui } = window.__layoutModules;
      await window.wizardScreen.flushDraft();
      await ui.updateUiState(ui.uiAddress({ deviceId: "laptop", view: "create-workspace", kind: "draft" }),
        draft => ({ ...draft, environmentDraft: { ...draft.environmentDraft, name: "Updated platform" } }));
    });
    await expect.poll(() => name.inputValue()).toBe("Updated platform");
    await expectSelection(selectedRemote, "https://example.com/release.git");
    await captureLayout(page, "creation-environment-selection.png");
    await page.keyboard.type("Http");
    expect(await remote.inputValue()).toBe("Https://example.com/release.git");

    const device = page.getByRole("combobox", { name: "Device" });
    const mountedDevice = await device.elementHandle();
    await device.click();
    expect(await device.evaluate(element => element.matches(":open"))).toBe(true);
    await cacheTraffic(page);
    expect(await device.evaluate(element => element.matches(":open"))).toBe(true);
    await page.evaluate(() => window.enableWizardDevice("server"));
    await device.locator('option[value="server"]').waitFor({ state: "attached" });
    expect(await mountedDevice.evaluate(element => element.contains(document.activeElement) && element.value)).toBe("laptop");
    expect(await device.evaluate(element => element.matches(":open"))).toBe(true);
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    expect(await device.inputValue()).toBe("server");
    await page.getByRole("button", { name: "Use environment" }).click();
    await page.getByRole("heading", { name: "New workspace" }).waitFor();
    expect(await originalTitle.evaluate(element => element.isConnected)).toBe(false);
    await page.getByRole("button", { name: "Edit new environment" }).click();
    expect(await name.inputValue()).toBe("Updated platform");
    expect(await branch.inputValue()).toBe("prease");
  });
}, 30_000);
