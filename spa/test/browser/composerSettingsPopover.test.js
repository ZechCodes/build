// The model settings under a real pointer and keyboard in Chromium (#288).
// Pressing the button moves the focus before it clicks, and a redraw replaces
// the list a reader has scrolled; neither shows up in a synthetic event.
import { describe, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession();
const modules = { settings: "src/core/composerSettings.js" };
const MODEL_COUNT = 40;
const modelId = (number) => `model-${number}`;
const LAST = modelId(MODEL_COUNT);
const POPOVER = ".composer-settings:not([inert])";
const ACTIONS = `${POPOVER} [data-settings]`;

const markup = `<main style="position:fixed;inset:0">
  <button id="before" style="position:absolute;left:8px;bottom:8px">Before</button>
  <div id="slot" style="position:absolute;left:90px;bottom:8px"></div>
</main>`;

async function withSettings(reducedMotion, check) {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion });
    await mountLayout(page, markup, { basePath });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(({ count }) => {
      const catalog = () => ({ default_provider: "claude_adk", providers: [{
        id: "claude_adk", label: "Claude Code", efforts: ["low", "high"],
        models: Array.from({ length: count }, (_, index) => ({
          id: `model-${index + 1}`, label: `Model ${index + 1}`, supports_effort: true,
        })),
      }] });
      window.applied = [];
      window.closes = 0;
      const settings = window.__layoutModules.settings.mountComposerSettings(document.querySelector("#slot"), {
        onChoose: (choice) => window.applied.push(choice.model),
        hold: () => () => { window.closes += 1; },
      });
      window.refreshCatalog = (model = "model-1") =>
        settings.set(catalog(), "claude_adk", { provider: "claude_adk", model, effort: "low" }, "model-1", "low");
      window.refreshCatalog();
    }, { count: MODEL_COUNT });
    await check(page, page.locator(".composer-model-button"));
  }, { width: 390, height: 720 });
}

const option = (page, model) => page.locator(`${POPOVER} .composer-option`, { has: page.locator(`input[value="${model}"]`) });

/** Where the list stands, and whether its focused option can be seen in it. */
const listState = (page) => page.evaluate((popover) => {
  const body = document.querySelector(`${popover} .composer-settings-body`);
  const row = document.activeElement.closest(".composer-option")?.getBoundingClientRect();
  const frame = body.getBoundingClientRect();
  return {
    scrollTop: body.scrollTop,
    focused: document.activeElement.value,
    checked: body.querySelector('[name="composer-model"]:checked').value,
    visible: !!row && row.top >= frame.top - 1 && row.bottom <= frame.bottom + 1,
  };
}, POPOVER);

const outcome = (page) => page.evaluate((popover) => ({
  open: !!document.querySelector(popover),
  expanded: document.querySelector(".composer-model-button").getAttribute("aria-expanded"),
  closes: window.closes,
  applied: window.applied,
}), POPOVER);
const CLOSED_ONCE = { open: false, expanded: "false", closes: 1, applied: [] };

describe.each(["no-preference", "reduce"])("the model settings with prefers-reduced-motion: %s", (motion) => {
  it(`closes once on a second press of its button and drops the draft (${motion})`, async () => {
    await withSettings(motion, async (page, button) => {
      await button.click();
      await option(page, modelId(3)).click();
      await button.click();
      expect(await outcome(page)).toEqual(CLOSED_ONCE);
      expect(await button.evaluate((element) => element === document.activeElement)).toBe(true);

      await button.click();
      expect((await listState(page)).checked).toBe(modelId(1));
    });
  }, 30_000);

  it(`keeps the list where it was when its last model is picked, and applies it (${motion})`, async () => {
    await withSettings(motion, async (page, button) => {
      await button.click();
      await option(page, LAST).scrollIntoViewIfNeeded();
      const before = await listState(page);
      expect(before.scrollTop).toBeGreaterThan(0);

      await option(page, LAST).click();
      const picked = await listState(page);
      expect(picked).toEqual({ scrollTop: before.scrollTop, focused: LAST, checked: LAST, visible: true });
      await captureLayout(page, `model-settings-last-${motion}.png`);

      await page.locator(ACTIONS, { hasText: "Apply" }).click();
      expect(await outcome(page)).toEqual({ ...CLOSED_ONCE, applied: [LAST] });
    });
  }, 30_000);

  it(`keeps the option in view as the arrow keys walk past the list's edges (${motion})`, async () => {
    await withSettings(motion, async (page, button) => {
      await button.click();
      for (let number = 2; number <= MODEL_COUNT; number += 1) {
        await page.keyboard.press("ArrowDown");
        expect(await listState(page)).toMatchObject({ focused: modelId(number), checked: modelId(number), visible: true });
      }
      await page.keyboard.press("ArrowDown");
      expect(await listState(page)).toMatchObject({ focused: modelId(1), visible: true });
      await page.keyboard.press("ArrowUp");
      expect(await listState(page)).toMatchObject({ focused: LAST, visible: true });
    });
  }, 30_000);
});

it("leaves a list the reader has scrolled alone when the catalog refreshes", async () => {
  await withSettings("reduce", async (page, button) => {
    await button.click();
    await page.locator(`${POPOVER} .composer-settings-body`).evaluate((body) => { body.scrollTop = 500; });
    await page.evaluate(() => window.refreshCatalog());
    expect((await listState(page)).scrollTop).toBe(500);
  });
}, 30_000);

it("opens with the chosen model in view", async () => {
  await withSettings("reduce", async (page, button) => {
    await page.evaluate((model) => window.refreshCatalog(model), LAST);
    await button.click();
    expect(await listState(page)).toMatchObject({ focused: LAST, visible: true });
  });
}, 30_000);

it("closes once on Escape, and once when Shift+Tab goes back to its button", async () => {
  await withSettings("reduce", async (page, button) => {
    const onButton = () => button.evaluate((element) => element === document.activeElement);
    await button.click();
    await option(page, modelId(2)).click();
    await page.keyboard.press("Escape");
    expect(await outcome(page)).toEqual(CLOSED_ONCE);
    expect(await onButton()).toBe(true);

    await button.click();
    await page.keyboard.press("Shift+Tab");
    expect(await onButton()).toBe(true);
    expect(await outcome(page)).toEqual({ ...CLOSED_ONCE, closes: 2 });
  });
}, 30_000);

it("closes on a press elsewhere, and stays usable when a press on its button is let go elsewhere", async () => {
  await withSettings("reduce", async (page, button) => {
    await button.click();
    await page.mouse.click(200, 5);
    expect(await outcome(page)).toEqual(CLOSED_ONCE);

    await button.click();
    const box = await button.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(200, 5);
    await page.mouse.up();
    expect((await outcome(page)).open).toBe(true);
    await page.keyboard.press("Escape");
    expect(await outcome(page)).toEqual({ ...CLOSED_ONCE, closes: 2 });
  });
}, 30_000);
