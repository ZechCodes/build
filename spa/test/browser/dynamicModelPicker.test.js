import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { absentModel, exactModel, signedOutModel } from "../dynamicModelFixture.js";

const session = await useLayoutSession();
const modules = {
  settings: "src/core/composerSettings.js", catalogs: "src/core/modelCatalog.js",
  cache: "src/core/localCache.js", records: "src/core/settingsRecords.js",
  fixture: "test/dynamicModelFixture.js",
};
const markup = '<main style="position:fixed;inset:0"><div id="slot" style="position:absolute;left:12px;bottom:12px"></div></main>';

async function mountPicker(page, basePath, model) {
  await mountLayout(page, markup, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async (model) => {
    const { settings, catalogs, cache, records, fixture } = window.__layoutModules;
    const address = records.deviceModelsAddress("demo-device");
    const seed = (data) => cache.writeCached(address, { ...data, dynamic_catalog_supported: true });
    await cache.wipeCache();
    await seed(fixture.dynamicModelReply());
    window.applied = [];
    window.replaceOffer = (options) => seed(fixture.dynamicModelReply(options));
    const catalog = catalogs.createModelCatalog({ deviceId: "demo-device", active: () => true }, { canAsk: () => false });
    const control = settings.mountComposerSettings(document.querySelector("#slot"), { onChoose: (choice) => window.applied.push(choice) });
    const show = (held) => held && control.set(held, "opencode", { provider: "opencode", model, effort: "" });
    show(await catalog.modelCatalog());
    catalog.onModelCatalogChanged(show);
  }, model);
  await page.locator(".composer-model-button").click();
  return page.getByRole("dialog", { name: "Model settings" }).and(page.locator(".composer-settings:not([inert])"));
}

it("searches grouped cached models and applies model-specific effort by keyboard on mobile", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const dialog = await mountPicker(page, basePath, absentModel);
    await dialog.getByText("Model could not be confirmed in this list.").waitFor();
    const search = dialog.getByRole("searchbox", { name: "Search models or enter an exact ID" });
    await search.fill("fixture cloud");
    await search.press("ArrowDown");
    const model = dialog.getByRole("combobox", { name: "Model" });
    expect(await model.evaluate((element) => document.activeElement === element)).toBe(true);
    await model.selectOption(exactModel);
    await dialog.getByRole("combobox", { name: "Reasoning effort" }).selectOption("big");
    await captureLayout(page, "dynamic-model-picker-mobile.png");
    await dialog.getByRole("button", { name: "Apply" }).press("Enter");
    expect(await page.evaluate(() => window.applied)).toEqual([{ provider: "opencode", model: exactModel, effort: "big" }]);
    await page.locator(".composer-model-button").click();
    await dialog.locator('optgroup[label="Recent on this device"] option').waitFor({ state: "attached" });
    expect(await dialog.locator('optgroup[label="Recent on this device"] option').getAttribute("value")).toBe(exactModel);
    expect(await dialog.locator('optgroup[label="Local Runner · Free or local"] option').count()).toBe(1);
  }, { width: 390, height: 750 });
}, 30_000);

it("preserves a manual ID and uses the current observation's remedy on desktop", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const dialog = await mountPicker(page, basePath, signedOutModel);
    await dialog.getByText("Sign in on this device with opencode auth login gated.").first().waitFor();
    const search = dialog.getByRole("searchbox");
    await search.fill(absentModel);
    await dialog.getByRole("button", { name: "Use exact ID" }).click();
    expect(await dialog.getByRole("combobox", { name: "Model" }).inputValue()).toBe(absentModel);
    await page.evaluate(() => window.replaceOffer({ dropped: 0 }));
    await dialog.getByText("Model is missing from the device catalog.").waitFor();
    await captureLayout(page, "dynamic-model-picker-desktop.png");
    await page.evaluate(() => window.replaceOffer({ dropped: 0, discovery: { state: "error", code: "catalog_too_large" } }));
    await dialog.getByText("The catalog is too large to load.", { exact: true }).first().waitFor();
    await dialog.getByRole("button", { name: "Apply" }).click();
    expect((await page.evaluate(() => window.applied))[0].model).toBe(absentModel);
  }, { width: 1200, height: 800 });
}, 30_000);
