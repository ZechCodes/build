import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";

const modules = {
  app: "src/appState.js",
  browser: "src/sheets/browser.js",
  cache: "src/core/localCache.js",
  contexts: "src/core/deviceContexts.js",
  support: "src/core/environmentSupport.js",
  ui: "src/core/localUiState.js",
  wizard: "src/core/createWorkspaceWizard.js",
};
const layout = await useLayoutSession([navigationAppShim], [Object.values(modules)]);
const remote = "https://example.com/team/tools.git";

async function mountEnvironment(page, basePath) {
  await mountLayout(page, '<div id="scrim"><div id="sheet"></div></div>', { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async () => {
    const { app, browser, cache, contexts, support, ui, wizard } = window.__layoutModules;
    const deviceId = "folder-picker-device";
    const listing = { path: "/projects", parent: "/", entries: [] };
    app.App.devices = [{ id: deviceId, name: "Laptop" }];
    const call = async method => {
      if (method !== "fs.list") throw new Error(`Unexpected fixture RPC: ${method}`);
      return new Promise(resolve => {
        window.finishListing = () => resolve({
          ...listing, entries: [{ name: "app", path: "/projects/app", is_git: true, is_hidden: true }],
        });
      });
    };
    contexts.adoptDeviceSession({ deviceId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
    await cache.writeCached(browser.browserListingAddress(deviceId), listing);
    await support.rememberEnvironmentSupport(deviceId, { environments: { list: true, create: true, createProject: true } });
    await ui.updateUiState(ui.uiAddress({ deviceId, view: "create-workspace", kind: "draft" }), () => ({
      page: 2,
      environmentDraft: {
        deviceId, name: "", nameAutomatic: true, isolation: "",
        sources: [{ kind: "path", path: "", name: "", base_branch: "", automaticName: true }],
      },
    }));
    window.folderWizard = wizard.openCreateWorkspaceWizard({ deviceId, newEnvironment: true });
    await window.folderWizard.ready;
  });
}

it.each([
  { label: "phone touch", width: 390, height: 844, hasTouch: true },
  { label: "desktop mouse", width: 1280, height: 800, hasTouch: false },
])("keeps the environment folder picker through cache redraws with $label", async ({ width, height, hasTouch }) => {
  await layout.withPage(async ({ page, basePath }) => {
    await mountEnvironment(page, basePath);
    const press = locator => hasTouch ? locator.tap() : locator.click();
    await press(page.getByRole("button", { name: "Add Git remote" }));
    await page.getByRole("textbox", { name: "Git remote URL" }).fill(remote);
    await page.locator("#create-folder-label-0").fill("Application");
    await page.locator("#create-folder-branch-0").fill("release");
    await page.getByRole("textbox", { name: "Environment name (optional)" }).fill("Release environment");
    await page.getByRole("combobox", { name: "Isolation" }).selectOption("worktree");
    await page.evaluate(() => window.folderWizard.flushDraft());

    await press(page.getByRole("button", { name: "Choose folder…" }));
    const listPath = page.locator(".browse-path");
    await listPath.waitFor({ timeout: 5000 });
    expect(await listPath.textContent()).toBe("/projects");
    await press(page.getByRole("checkbox", { name: "Show hidden" }));

    // The listing's own write redraws the wizard as soon as the device replies.
    const beforeListing = await page.locator("#create-workspace-title").elementHandle();
    await page.evaluate(() => window.finishListing());
    await page.waitForFunction(title => !title.isConnected, beforeListing, { timeout: 5000 });
    expect(await listPath.isVisible()).toBe(true);

    const beforePush = await page.locator("#create-workspace-title").elementHandle();
    await page.evaluate(() => {
      const { cache, app } = window.__layoutModules;
      return cache.writeCached({ deviceId: app.App.devices[0].id, kind: "environments", entityId: "" }, [
        { environment_id: "new", name: "From a push", sources: [] },
      ]);
    });
    await page.waitForFunction(title => !title.isConnected, beforePush, { timeout: 5000 });
    expect(await listPath.isVisible()).toBe(true);
    expect(await page.getByRole("checkbox", { name: "Show hidden" }).isChecked()).toBe(true);

    await press(page.getByRole("button", { name: "Use", exact: true }));
    expect(await listPath.count()).toBe(0);
    expect(await page.locator("[data-folder-drafts] fieldset").first().textContent()).toContain("/projects/app");
    expect(await page.locator("#create-folder-label-0").inputValue()).toBe("Application");
    expect(await page.locator("#create-folder-branch-0").inputValue()).toBe("release");
    expect(await page.getByRole("textbox", { name: "Environment name (optional)" }).inputValue()).toBe("Release environment");
    expect(await page.getByRole("combobox", { name: "Isolation" }).inputValue()).toBe("worktree");
    expect(await page.getByRole("textbox", { name: "Git remote URL" }).inputValue()).toBe(remote);
    await page.evaluate(() => window.folderWizard.close());
  }, { width, height, hasTouch });
}, 30_000);
