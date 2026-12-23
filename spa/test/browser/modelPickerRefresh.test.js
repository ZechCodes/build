// The model picker and its catalog together, in Chromium (#220): it opens on
// what is held, checks behind it once a minute, and patches what changed under
// a reader without moving them. The bridge is the only thing stood in for.
import { describe, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession();
const modules = {
  settings: "src/core/composerSettings.js", catalogs: "src/core/modelCatalog.js",
  cache: "src/core/localCache.js", records: "src/core/settingsRecords.js",
};
const T0 = Date.UTC(2026, 11, 22, 12);
const DAY = 24 * 60 * 60 * 1000;
const POPOVER = ".composer-settings:not([inert])";
const markup = `<main style="position:fixed;inset:0"><div id="slot" style="position:absolute;left:90px;bottom:8px"></div></main>`;
const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => `model-${from + index}`);

/** A tab whose machine last listed `held`, with `model` chosen. `slow` holds
 *  the motion open long enough to look at. */
async function withPicker({ held = ids(1, 4), model = "model-1", motion = "no-preference", slow = false }, check) {
  await session.withPage(async ({ page, basePath }) => {
    await page.clock.setFixedTime(T0);
    await page.emulateMedia({ reducedMotion: motion });
    await mountLayout(page, markup, { basePath, styles: slow ? ":root { --motion-panel:1500ms !important; }" : "" });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(async ({ held, model }) => {
      const { settings, catalogs, cache, records } = window.__layoutModules;
      const listing = (models) => ({ default_provider: "claude_adk", providers: [{
        id: "claude_adk", label: "Claude Code", efforts: ["low", "high"],
        models: models.map((id) => ({ id, label: id.replace("m", "M"), supports_effort: true })),
      }] });
      await cache.wipeCache();
      await cache.writeCached(records.deviceModelsAddress("dev-a"), listing(held));
      window.asks = [];
      window.applied = [];
      const context = {
        deviceId: "dev-a", active: () => true,
        rpc: () => new Promise((resolve, reject) => window.asks.push({ resolve, reject })),
      };
      const catalog = catalogs.createModelCatalog(context);
      let opened = 0;
      const picker = settings.mountComposerSettings(document.querySelector("#slot"), {
        onChoose: (choice) => window.applied.push(choice.model), onOpen: () => { opened += 1; void catalog.modelPickerOpened(); },
      });
      const show = (held) => picker.set(held, "claude_adk", { provider: "claude_adk", model, effort: "low" }, model, "low");
      catalog.onModelCatalogChanged((held) => { if (held) show(held); });
      // What the rail does on mounting, answered before the reader gets there.
      show(await catalog.modelCatalog());
      window.answer = (models) => window.asks.at(-1).resolve(listing(models));
      window.refuse = () => window.asks.at(-1).reject(new Error("the bridge refused"));
      window.answer(held);
      window.opened = () => opened;
    }, { held, model });
    await settled(page);
    await check(page, page.locator(".composer-model-button"));
  }, { width: 390, height: 720 });
}

/** Long enough for an answer to go through the cache and onto the page. */
const settled = (page) => page.waitForTimeout(150);
const asks = (page) => page.evaluate(() => window.asks.length);
const answer = async (page, models) => {
  await page.evaluate((models) => window.answer(models), models);
  await settled(page);
};

const rows = (page) => page.evaluate((popover) => {
  const body = document.querySelector(`${popover} .composer-settings-body`);
  const all = [...body.querySelectorAll('[data-settings-field="model"] .composer-option')];
  const active = document.activeElement;
  return {
    offered: all.filter((row) => !row.hasAttribute("inert")).map((row) => row.dataset.key),
    leaving: all.filter((row) => row.hasAttribute("inert")).map((row) => row.dataset.key),
    moving: all.filter((row) => row.getAnimations().length).map((row) => row.dataset.key),
    fresh: all.filter((row) => row.querySelector(".composer-option-new")).map((row) => row.dataset.key),
    tops: Object.fromEntries(all.map((row) => [row.dataset.key, Math.round(row.getBoundingClientRect().top)])),
    focused: active.value || active.dataset.settings || active.tagName,
    checked: body.querySelector('[name="composer-model"]:checked')?.value,
    scrollTop: body.scrollTop,
  };
}, POPOVER);

/** Mark every model's row, to tell a kept one from one made again. */
const markRows = (page) => page.evaluate((popover) => {
  for (const row of document.querySelectorAll(`${popover} .composer-option`)) row.marked = true;
}, POPOVER);
const markedRows = (page) => page.evaluate((popover) =>
  [...document.querySelectorAll(`${popover} [data-settings-field="model"] .composer-option`)]
    .filter((row) => row.marked).map((row) => row.dataset.key), POPOVER);

it("paints the held models in the press itself, before the machine is heard from", async () => {
  await withPicker({}, async (page) => {
    const painted = await page.evaluate((popover) => {
      document.querySelector(".composer-model-button").click();
      return [...document.querySelectorAll(`${popover} [name="composer-model"]`)].map((input) => input.value);
    }, POPOVER);
    expect(painted).toEqual(ids(1, 4));
    await settled(page);
    expect(await asks(page)).toBe(2); // the mount's, and this open's, still unanswered
    expect((await rows(page)).offered).toEqual(ids(1, 4));
  });
}, 30_000);

it("asks once for opens inside a minute, and again after it", async () => {
  await withPicker({}, async (page, button) => {
    const press = async () => { await button.click(); await settled(page); };
    await press();
    await answer(page, ids(1, 4));
    await press();
    await press();
    await page.clock.setFixedTime(T0 + 59_999);
    await press();
    await press();
    expect(await page.evaluate(() => window.opened())).toBe(3);
    expect(await asks(page)).toBe(2);

    await page.clock.setFixedTime(T0 + 60_000);
    await press();
    await press();
    expect(await asks(page)).toBe(3);
  });
}, 30_000);

it("changes nothing on an unchanged answer, or a refused one", async () => {
  await withPicker({}, async (page, button) => {
    await button.click();
    await settled(page);
    await markRows(page);
    const before = await rows(page);
    await answer(page, ids(1, 4));
    expect(await rows(page)).toEqual(before);
    expect(await markedRows(page)).toEqual(ids(1, 4));

    await button.click();
    await page.clock.setFixedTime(T0 + 60_000);
    await button.click();
    await settled(page);
    expect(await asks(page)).toBe(3);
    await page.evaluate(() => window.refuse());
    await settled(page);
    expect(await rows(page)).toEqual(before);
    await page.keyboard.press("ArrowDown");
    expect((await rows(page)).checked).toBe("model-2");
  });
}, 30_000);

it("closes up the rows that go and opens out the rows that come, and leaves the others", async () => {
  await withPicker({ slow: true }, async (page, button) => {
    await button.click();
    await page.waitForTimeout(1600);
    await markRows(page);
    await answer(page, ["model-1", "model-2", "model-4", "model-5"]);
    const during = await rows(page);
    expect(during.offered).toEqual(["model-1", "model-2", "model-4", "model-5"]);
    expect(during.leaving).toEqual(["model-3"]);
    expect(during.moving.toSorted()).toEqual(["model-3", "model-5"]);
    expect(during).toMatchObject({ focused: "model-1", checked: "model-1", fresh: ["model-5"] });
    await captureLayout(page, "model-picker-refresh-moving.png");

    await page.waitForTimeout(1800);
    const after = await rows(page);
    expect(after).toMatchObject({ leaving: [], moving: [], focused: "model-1", checked: "model-1", scrollTop: 0 });
    expect(await markedRows(page)).toEqual(["model-1", "model-2", "model-4"]);
    // It still stands on its button, whatever height it came to.
    const gap = await page.evaluate((popover) => document.querySelector(".composer-model-button").getBoundingClientRect().top
      - document.querySelector(popover).getBoundingClientRect().bottom, POPOVER);
    expect(Math.round(gap)).toBe(8);
    await captureLayout(page, "model-picker-refresh-new.png");
  });
}, 30_000);

it("gives a model that comes back while leaving its place again", async () => {
  await withPicker({ slow: true }, async (page, button) => {
    await button.click();
    await settled(page);
    await markRows(page);
    await answer(page, ["model-1", "model-2", "model-4"]);
    expect((await rows(page)).leaving).toEqual(["model-3"]);
    await page.clock.setFixedTime(T0 + 60_000);
    await page.evaluate(() => { document.querySelector(".composer-model-button").click(); document.querySelector(".composer-model-button").click(); });
    await settled(page);
    await answer(page, ids(1, 4));
    expect(await rows(page)).toMatchObject({ offered: ids(1, 4), leaving: [] });
  });
}, 30_000);

it("changes the rows at once under reduced motion", async () => {
  await withPicker({ motion: "reduce", slow: true }, async (page, button) => {
    await button.click();
    await settled(page);
    await answer(page, ["model-1", "model-2", "model-4", "model-5"]);
    expect(await rows(page)).toMatchObject({
      offered: ["model-1", "model-2", "model-4", "model-5"], leaving: [], moving: [], focused: "model-1",
    });
  });
}, 30_000);

describe.each(["no-preference", "reduce"])("a list the reader has scrolled, with prefers-reduced-motion: %s", (motion) => {
  it(`stays where they are reading when models change above and below (${motion})`, async () => {
    await withPicker({ held: ids(1, 40), motion }, async (page, button) => {
      await button.click();
      await settled(page);
      await page.locator(`${POPOVER} .composer-settings-body`).evaluate((body) => { body.scrollTop = 500; });
      const before = await rows(page);
      const inView = ids(16, 22);
      await answer(page, ["model-0", ...ids(1, 2), ...ids(5, 23), ...ids(25, 40)]);
      await page.waitForTimeout(400);
      const after = await rows(page);
      expect(after.offered.slice(0, 4)).toEqual(["model-0", "model-1", "model-2", "model-5"]);
      expect(inView.map((id) => after.tops[id])).toEqual(inView.map((id) => before.tops[id]));
      expect(after.focused).toBe("model-1");
      expect(after.scrollTop).toBeLessThan(500);
    });
  }, 30_000);
});

it("keeps the chosen model when its catalog drops it", async () => {
  await withPicker({ model: "model-2" }, async (page, button) => {
    await button.click();
    await settled(page);
    await answer(page, ["model-1", "model-3"]);
    await page.waitForTimeout(400);
    expect(await rows(page)).toMatchObject({ offered: ["model-1", "model-2", "model-3"], checked: "model-2", focused: "model-2" });
  });
}, 30_000);

it("keeps the chosen model, and the focus on it, when the last model goes", async () => {
  await withPicker({ held: ["model-2"], model: "model-2" }, async (page, button) => {
    await button.click();
    await settled(page);
    await markRows(page);
    await answer(page, []);
    await page.waitForTimeout(400);
    expect(await rows(page)).toMatchObject({ offered: ["model-2"], leaving: [], checked: "model-2", focused: "model-2" });
    expect(await markedRows(page)).toEqual(["model-2"]);
    await page.locator(`${POPOVER} [data-settings="apply"]`).click();
    expect(await page.evaluate(() => window.applied)).toEqual(["model-2"]);
  });
}, 30_000);

it("wears the New badge for seven days, whatever refreshes in between", async () => {
  await withPicker({ motion: "reduce" }, async (page, button) => {
    const reopenAt = async (at, models) => {
      await page.keyboard.press("Escape");
      await page.clock.setFixedTime(at);
      await button.click();
      await settled(page);
      if (models) await answer(page, models);
      return (await rows(page)).fresh;
    };
    expect(await reopenAt(T0, ids(1, 5))).toEqual(["model-5"]);
    expect(await reopenAt(T0 + 3 * DAY, ids(1, 5))).toEqual(["model-5"]);
    expect(await reopenAt(T0 + 7 * DAY - 1, ids(1, 5))).toEqual(["model-5"]);
    expect(await reopenAt(T0 + 7 * DAY)).toEqual([]);
  });
}, 30_000);
