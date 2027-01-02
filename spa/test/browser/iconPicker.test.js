import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

// Only replace the picker’s storage boundary. The real project page retains
// the mounted control and its draft across unrelated cache writes.
const fakeStore = {
  name: "picker-store", enforce: "pre",
  resolveId(source, importer) {
    return source === "./identityIcons.js" && importer?.endsWith("/iconPicker.js") ? "\0picker-store" : null;
  },
  load(id) {
    if (id !== "\0picker-store") return null;
    return `
      export const iconsSupported = () => window.supported;
      export const iconChoice = () => window.savedChoice || {kind:'default'};
      export const iconImageUrl = () => '';
      export const watchIcons = (_, fn) => { window.refreshPicker = fn; return () => delete window.refreshPicker; };
      export async function saveIcon(...args) {
        if(window.failSave) throw Error('Save failed');
        window.savedChoice = args.at(-1);
        window.writes.push(args);
        window.refreshPicker();
      }
    `;
  },
};
const modules = { body: "src/views/projectSettingsBody.js", picker: "src/core/iconPicker.js",
  cache: "src/core/localCache.js", theme: "src/core/theme.js" };
const session = await useLayoutSession([fakeStore], [Object.values(modules)]);

async function mount(page, basePath, agent = false, appearance = agent ? "dark" : "light") {
  page.setDefaultTimeout(4000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<div id="holder" style="padding:16px;overflow:auto;max-width:580px;margin-inline:auto"></div>', { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ agent, appearance }) => {
    const { body, cache, picker, theme } = window.__layoutModules;
    theme.applyTheme(appearance);
    const deviceId = "machine", projectId = "p";
    const project = { project_id: projectId, name: "Build", environment_id: "env" };
    const host = document.querySelector("#holder");
    window.writes = [];
    window.supported = true;
    if (agent) {
      window.editor = picker.mountIconPicker(host, {
        deviceId, project, isProjectAgent: true, agent: { agent_id: "scout", provider: "claude" },
      });
      return;
    }
    window.address = { deviceId, entityId: projectId, kind: "project-settings" };
    await cache.writeCached(window.address, project);
    await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Workstation" }]);
    await cache.writeCached({ deviceId, entityId: "", kind: "environments" }, [{ environment_id: "env", name: "Local" }]);
    await cache.writeCached({ deviceId, entityId: "", kind: "environment-support" }, { projectRename: true });
    window.editor = body.mountProjectSettingsBody({
      host, overlay: document.createElement("div"), route: { deviceId, projectId }, section: "general",
      context: { active: () => true, rpc: () => new Promise(() => {}), deviceId },
      layout: ({ content }) => content, isShown: () => true,
    });
  }, { agent, appearance });
}

const button = (page, name) => page.getByRole("button", { name, exact: true });

const opener = page => page.locator("[data-icon-menu] button[aria-haspopup=menu]");
const option = (page, name) => page.getByRole("menuitemradio", { name, exact: true });
async function pick(page, name) {
  await page.locator(".icon-picker").waitFor();
  expect(await opener(page).count()).toBe(1);
  await opener(page).click();
  await option(page, name).click();
}

const layouts = [320, 390, 1280].flatMap(width => ["light", "dark"].map(theme => ({ width, theme })));

it.each(layouts)("offers just the project icon menu at $width px in $theme", async ({ width, theme }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, false, theme);
    const picker = page.locator(".icon-picker");
    await picker.waitFor();
    expect(await picker.locator("[aria-haspopup=menu]").count()).toBe(1);
    expect(await picker.getByRole("button").count()).toBe(1);
    await button(page, "Project icon, Default").press("ArrowDown");
    const menu = picker.getByRole("menu", { name: "Project icon" });
    await menu.waitFor();
    expect((await menu.getByRole("menuitemradio").allTextContents()).map(text => text.trim())).toEqual(["Default", "Upload", "Emoji"]);
    expect(await picker.getByRole("searchbox").count()).toBe(0);
    const item = option(page, "Default");
    expect(await item.getAttribute("aria-checked")).toBe("true");
    expect(await item.evaluate(el => getComputedStyle(el).borderLeftWidth)).toBe("0px");
    const bounds = await menu.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(844);
    await captureLayout(page, `project-icon-menu-${width}-${theme}.png`);
    await page.keyboard.press("End");
    expect(await option(page, "Emoji").evaluate(el => el === document.activeElement)).toBe(true);
    await page.keyboard.press("Escape");
    expect(await opener(page).getAttribute("aria-expanded")).toBe("false");
    expect(await opener(page).evaluate(el => el === document.activeElement)).toBe(true);
    await opener(page).press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.getByRole("searchbox", { name: "Search emoji" }).waitFor();
    await page.keyboard.press("Escape");
    expect(await opener(page).evaluate(el => el === document.activeElement)).toBe(true);
    expect(await page.evaluate(() => window.writes)).toEqual([]);
  }, { width, height: 844 });
}, 30_000);

it("keeps a project emoji draft and an unsaved name independent, with search on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    const name = page.getByLabel("Project name");
    await pick(page, "Emoji");
    const search = page.getByRole("searchbox", { name: "Search emoji" });
    await search.fill("fox");
    const fox = page.locator('[data-emoji="🦊"]');
    await fox.waitFor();
    await search.press("ArrowDown");
    expect(await fox.evaluate(node => document.activeElement === node)).toBe(true);
    await fox.press("Enter");
    await search.fill("animal");
    await search.blur();
    await captureLayout(page, "icon-project-emoji.png");
    await name.fill("My draft");
    await page.evaluate(() => window.__layoutModules.cache.writeCached(window.address,
      { project_id: "p", name: "Saved elsewhere" }));
    await page.getByText("The saved name changed while you were editing.").waitFor();
    expect(await fox.getAttribute("aria-pressed")).toBe("true");
    expect(await fox.evaluate(node => node.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
    expect(await page.locator("#holder").evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
    await button(page, "Save icon").click();
    expect(await page.evaluate(() => window.writes)).toEqual([["machine", "p", "", { kind: "emoji", emoji: "🦊" }]]);
    expect(await name.inputValue()).toBe("My draft");
    await pick(page, "Default");
    await button(page, "Cancel").click();
    expect(await opener(page).getAttribute("aria-label")).toBe("Project icon, Emoji");
    await pick(page, "Default");
    await button(page, "Save icon").click();
    expect(await page.evaluate(() => window.savedChoice)).toEqual({ kind: "default" });
    await page.evaluate(() => { window.supported = false; window.refreshPicker(); });
    expect(await opener(page).count()).toBe(0);
    await page.evaluate(() => window.editor.dispose());
    expect(await page.evaluate(() => Boolean(window.refreshPicker))).toBe(false);
  }, { width: 390, height: 844 });
}, 30_000);

it.each([320, 1280])("crops locally, reports bad files, retries a failed save and sends only 128px PNG pixels at %i px", async width => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await pick(page, "Upload");
    const input = page.locator('input[type=file]');
    await input.setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("<svg/>") });
    await page.getByText(/Choose a valid PNG, JPEG or WebP/).waitFor();
    expect(await button(page, "Save icon").isDisabled()).toBe(true);
    const png = await page.evaluate(() => {
      const canvas = Object.assign(document.createElement("canvas"), { width: 300, height: 150 });
      const ctx = canvas.getContext("2d");
      const gradient = ctx.createLinearGradient(0, 0, 300, 0);
      gradient.addColorStop(0, "blue");
      gradient.addColorStop(1, "green");
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 300, 150);
      return canvas.toDataURL().split(",")[1];
    });
    await input.setInputFiles({ name: "project.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    const crop = page.locator(".icon-crop-frame canvas");
    await crop.waitFor();
    const initial = await crop.evaluate(node => node.toDataURL());
    await crop.press("ArrowRight");
    expect(await crop.evaluate(node => node.toDataURL())).not.toBe(initial);
    const zoom = page.getByRole("slider");
    await zoom.press("ArrowRight");
    const bounds = await zoom.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    const preview = await crop.evaluate(node => node.toDataURL().split(",")[1]);
    await captureLayout(page, width === 320 ? "icon-project-upload-320.png" : "icon-project-upload.png");
    await page.evaluate(() => { window.failSave = true; });
    await button(page, "Save icon").click();
    await page.getByText("Save failed").waitFor();
    await page.evaluate(() => { window.failSave = false; });
    await button(page, "Save icon").click();
    expect(await page.evaluate(() => window.savedChoice)).toEqual({ kind: "image", png_base64: preview });
    expect(Buffer.from(preview, "base64").subarray(16, 24).toString("hex")).toBe("0000008000000080");
  }, { width, height: 844 });
}, 30_000);

it("keeps agent changes local until the shared Save, including joined emoji", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, true);
    expect(await opener(page).count()).toBe(1);
    expect(await opener(page).getAttribute("aria-label")).toBe("Agent icon, Project icon");
    await opener(page).click();
    expect((await page.getByRole("menuitemradio").allTextContents()).map(text => text.trim())).toEqual(["Harness icon", "Project icon", "Upload", "Emoji"]);
    expect(await option(page, "Project icon").getAttribute("aria-checked")).toBe("true");
    await option(page, "Harness icon").click();
    expect(await page.evaluate(() => window.editor.dirty())).toBe(true);
    await pick(page, "Emoji");
    const search = page.getByRole("searchbox");
    await search.fill("👩🏽‍💻");
    await page.locator('[data-emoji="👩🏽‍💻"]').click();
    await search.fill("technologist");
    await search.blur();
    expect(await page.evaluate(() => window.writes)).toEqual([]);
    expect(await button(page, "Save icon").count()).toBe(0);
    await captureLayout(page, "icon-agent-emoji.png");
    await page.evaluate(() => window.editor.save());
    expect(await page.evaluate(() => window.writes)).toEqual([["machine", "p", "scout", { kind: "emoji", emoji: "👩🏽‍💻" }]]);
  }, { width: 390, height: 844 });
}, 30_000);

it("drops stale decoded pixels after switching editors, and respects a project archive", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath);
    await page.evaluate(() => {
      window.createImageBitmap = () => new Promise(resolve => {
        window.finishDecode = () => resolve({ width: 1, height: 1, close: () => { window.closedBitmap = true; } });
      });
    });
    await pick(page, "Upload");
    await page.locator('input[type=file]').setInputFiles({
      name: "late.png", mimeType: "image/png", buffer: Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex"),
    });
    await page.waitForFunction(() => Boolean(window.finishDecode));
    await pick(page, "Emoji");
    await page.evaluate(() => window.finishDecode());
    await page.waitForFunction(() => window.closedBitmap);
    await page.getByRole("searchbox").press("Escape");
    expect(await opener(page).getAttribute("aria-label")).toBe("Project icon, Default");
    expect(await page.evaluate(() => window.writes)).toEqual([]);
    await page.evaluate(() => window.__layoutModules.cache.writeCached(window.address,
      { project_id: "p", name: "Build", archived_at: "2027-01-01" }));
    await page.getByText("Archived", { exact: true }).waitFor();
    expect(await opener(page).count()).toBe(0);
  });
}, 30_000);
