import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";

const modules = {
  app: "src/appState.js",
  browser: "src/sheets/browser.js",
  cache: "src/core/localCache.js",
  contexts: "src/core/deviceContexts.js",
  deviceSettings: "src/views/deviceSettings.js",
  motion: "src/core/motion.js",
  newRepo: "src/sheets/newRepo.js",
  support: "src/core/environmentSupport.js",
  ui: "src/core/localUiState.js",
  wizard: "src/core/createWorkspaceWizard.js",
};

const settingsSessionShim = {
  name: "folder-picker-settings-session",
  enforce: "pre",
  resolveId(source, importer) {
    return source === "../../connection.js" && importer?.includes("/views/deviceSettings/")
      ? "\0folder-picker-settings-session" : null;
  },
  load(id) {
    if (id !== "\0folder-picker-settings-session") return null;
    return `export async function openDeviceSettingsSession() {
      return { call: window.folderFixtureRpc, close() {} };
    }
    export function retireDevice() {}`;
  },
};
const layout = await useLayoutSession([navigationAppShim, settingsSessionShim], [Object.values(modules)]);
const remote = "https://example.com/team/tools.git";
const sheetMarkup = '<div class="scrim" id="scrim"><div class="sheet" id="sheet"></div></div>';

async function mountEnvironment(page, basePath) {
  await mountLayout(page, sheetMarkup, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async () => {
    const { app, browser, cache, contexts, support, ui, wizard } = window.__layoutModules;
    const deviceId = "folder-picker-device";
    const listing = { path: "/projects", parent: "/", entries: [] };
    const subfolders = Array.from({ length: 40 }, (_, index) => ({
      name: `folder-${index}`, path: `/projects/folder-${index}`,
    }));
    app.App.devices = [{ id: deviceId, name: "Laptop" }];
    const call = async method => {
      if (method !== "fs.list") throw new Error(`Unexpected fixture RPC: ${method}`);
      return new Promise(resolve => {
        window.finishListing = () => resolve({
          ...listing, entries: [...subfolders, { name: "app", path: "/projects/app", is_git: true, is_hidden: true }],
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

const wizardGeometry = page => page.locator("[data-create-scroll]").evaluate(scroller => {
  const { x, y, width, height } = scroller.getBoundingClientRect();
  return { x, y, width, height, scrollHeight: scroller.scrollHeight };
});

it.each([
  { label: "phone touch", width: 390, height: 844, hasTouch: true },
  { label: "desktop mouse", width: 1280, height: 800, hasTouch: false },
])("floats the environment folder picker through cache updates with $label", async ({ width, height, hasTouch }) => {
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

    const chooseFolder = page.getByRole("button", { name: "Choose folder…" });
    // The wizard is usable while its opening reveal still grows the dialog's height.
    await page.evaluate(() => window.__layoutModules.motion.motionSettled());
    await chooseFolder.scrollIntoViewIfNeeded();
    const beforeOpen = await wizardGeometry(page);
    await press(chooseFolder);
    const listPath = page.locator(".browse-path");
    await listPath.waitFor({ timeout: 5000 });
    expect(await listPath.textContent()).toBe("/projects");
    await press(page.getByRole("checkbox", { name: "Show hidden" }));

    const beforeListing = await page.locator("#create-workspace-title").elementHandle();
    await page.evaluate(() => window.finishListing());
    expect(await listPath.isVisible()).toBe(true);
    const useApp = page.locator('.browse-list button.use[data-path="/projects/app"]');
    await useApp.waitFor({ timeout: 5000 });
    expect(await beforeListing.evaluate(title => title.isConnected)).toBe(true);
    const list = page.locator(".browse-list");
    await captureLayout(page, `folder-picker-${width}.png`);
    const picker = page.getByRole("dialog", { name: "Choose folder", exact: true });
    expect(await picker.count()).toBe(1);
    expect(await picker.getAttribute("aria-modal")).toBe("true");
    expect(await picker.evaluate(element => element.parentElement.classList.contains("modal-scrim"))).toBe(true);
    expect(await wizardGeometry(page)).toEqual(beforeOpen);
    const bounds = await picker.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(12);
    expect(width - bounds.x - bounds.width).toBeGreaterThanOrEqual(12);
    if (hasTouch) expect(bounds.width).toBeGreaterThan(width - 48);
    expect(bounds.y).toBeGreaterThanOrEqual(12);
    expect(height - bounds.y - bounds.height).toBeGreaterThanOrEqual(12);
    const toggle = await picker.locator(".browse-toggle").evaluate(label => {
      const checkbox = label.querySelector("input");
      const text = document.createRange();
      text.selectNode(label.lastChild);
      const box = checkbox.getBoundingClientRect();
      const words = text.getBoundingClientRect();
      return {
        offset: box.left - label.getBoundingClientRect().left,
        textLines: text.getClientRects().length,
        gap: words.left - box.right,
        centerDifference: Math.abs((box.top + box.bottom - words.top - words.bottom) / 2),
      };
    });
    expect(toggle.offset).toBeLessThan(6);
    expect(toggle.textLines).toBe(1);
    expect(toggle.gap).toBeGreaterThanOrEqual(0);
    expect(toggle.gap).toBeLessThan(16);
    expect(toggle.centerDifference).toBeLessThan(3);
    const scrollBeforePush = await list.evaluate(element => {
      element.scrollTop = 200;
      return element.scrollTop;
    });
    expect(scrollBeforePush).toBe(200);

    const beforePush = await page.locator("#create-workspace-title").elementHandle();
    await page.evaluate(() => {
      const { cache, app } = window.__layoutModules;
      return cache.writeCached({ deviceId: app.App.devices[0].id, kind: "environments", entityId: "" }, [
        { environment_id: "new", name: "From a push", sources: [] },
      ]);
    });
    await page.evaluate(async () => {
      const { app, ui } = window.__layoutModules;
      const address = ui.uiAddress({ deviceId: app.App.devices[0].id, view: "create-workspace", kind: "draft" });
      await ui.updateUiState(address, draft => ({
        ...draft, environmentDraft: { ...draft.environmentDraft, name: "Updated environment" },
      }));
    });
    const environmentName = page.getByRole("textbox", { name: "Environment name (optional)" });
    await expect.poll(() => environmentName.inputValue()).toBe("Updated environment");
    expect(await beforePush.evaluate(title => title.isConnected)).toBe(true);
    expect(await listPath.isVisible()).toBe(true);
    expect(await page.getByRole("checkbox", { name: "Show hidden" }).isChecked()).toBe(true);
    expect.soft(await list.evaluate(element => element.scrollTop), "folder list scroll offset").toBe(scrollBeforePush);

    await press(useApp);
    await listPath.waitFor({ state: "detached" });
    expect.soft(await chooseFolder.evaluate(element => element === document.activeElement), "focus on the chosen folder row").toBe(true);
    expect(await page.locator("[data-folder-drafts] fieldset").first().textContent()).toContain("/projects/app");
    expect(await page.locator("#create-folder-label-0").inputValue()).toBe("Application");
    expect(await page.locator("#create-folder-branch-0").inputValue()).toBe("release");
    expect(await environmentName.inputValue()).toBe("Updated environment");
    expect(await page.getByRole("combobox", { name: "Isolation" }).inputValue()).toBe("worktree");
    expect(await page.getByRole("textbox", { name: "Git remote URL" }).inputValue()).toBe(remote);

    for (const dismiss of [
      () => press(picker.getByRole("button", { name: "Cancel", exact: true })),
      () => page.keyboard.press("Escape"),
      () => hasTouch ? page.touchscreen.tap(4, 4) : page.mouse.click(4, 4),
    ]) {
      await press(chooseFolder);
      await picker.locator(".browse-loading").waitFor({ timeout: 5000 });
      await dismiss();
      await page.locator(".wizard-folder-browser").waitFor({ state: "detached", timeout: 5000 });
      expect(await chooseFolder.evaluate(element => element === document.activeElement)).toBe(true);
      expect(await page.locator("[data-folder-drafts] fieldset").first().textContent()).toContain("/projects/app");
    }

    await press(page.getByRole("button", { name: "Back", exact: true }));
    await page.getByRole("button", { name: /From a push/ }).waitFor();
    await press(page.getByRole("button", { name: "Edit new environment" }));
    expect(await page.locator("[data-folder-drafts] fieldset").first().textContent()).toContain("/projects/app");
    await press(page.getByRole("button", { name: "Cancel", exact: true }));
    await page.locator("#create-scrim").waitFor({ state: "detached", timeout: 5000 });
  }, { width, height, hasTouch });
}, 30_000);

it.each(["Add project", "Device settings"])("keeps the %s folder picker open through cache writes", async surface => {
  await layout.withPage(async ({ page, basePath }) => {
    await mountLayout(page, `<main id="root"></main>${sheetMarkup}`, { basePath });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(async surface => {
      const { app, deviceSettings, newRepo } = window.__layoutModules;
      const device = { id: "compare-folder-picker", name: "Laptop", status: "online" };
      app.App.devices = [device];
      let projectsDir = "/projects";
      window.folderFixtureRpc = async (method, params) => {
        if (method === "fs.list") {
          return { path: params.path, parent: "/", entries: [{ name: "app", path: "/projects/app" }] };
        }
        if (method === "settings.set") projectsDir = params.projects_dir;
        return { projects_dir: projectsDir };
      };
      if (surface === "Add project") {
        newRepo.openNewRepo(() => {}, { devices: [device], callRpcFor: () => window.folderFixtureRpc });
      } else {
        await deviceSettings.renderDeviceSettings({ deviceId: device.id });
      }
    }, surface);

    if (surface === "Add project") {
      await page.locator("#nraddfolder").tap();
      await page.locator("#nrbrowser #choosecur").waitFor({ timeout: 5000 });
      await page.locator("#nrback").tap();
    }
    await page.getByRole("button", { name: "Choose folder…" }).tap();
    const use = page.getByRole("button", { name: "Use", exact: true });
    await use.waitFor({ timeout: 5000 });
    await page.evaluate(() => {
      const { app, cache } = window.__layoutModules;
      return cache.writeCached({ deviceId: app.App.devices[0].id, entityId: "", kind: "settings" }, { projects_dir: "/refreshed" });
    });
    await use.tap();
    if (surface === "Add project") {
      expect(await page.locator("#nrform .browse-path").textContent()).toBe("/projects/app");
    } else {
      await expect.poll(() => page.locator("#device-projects-path").textContent()).toBe("/projects/app");
    }
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
