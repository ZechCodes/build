// What a scroll does to an open menu in the production chat (#261). The
// composer folds a while after ⋮ takes its focus, and the messages scroll to
// their end under a header that stays put. A menu whose own button is carried away still shuts.
import { expect, it } from "vitest";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { installClock, passCollapseDelay } from "./composerCollapse.mjs";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const splitButtonModule = { splitButton: "src/core/splitButton.js" };
const session = await useLayoutSession([...chatMenuModuleGroups, splitButtonModule].map(Object.values));
const extraItems = Array.from({ length: 24 }, (_, index) => ({ type: "message", data: {
  id: `x${index}`, sequence: index + 3, role: index % 2 ? "agent" : "user", body: `Note ${index + 1}.`,
  created_at: new Date(Date.UTC(2026, 8, 24, 1, index + 3)).toISOString(),
} }));

const countScrolls = (page) => page.locator("#rail-body").evaluate((body) => {
  window.__scrolls = 0;
  body.addEventListener("scroll", () => { window.__scrolls += 1; });
});
const top = (locator) => locator.evaluate((element) => element.getBoundingClientRect().top);

it("keeps the chat's ⋮ menu open while the composer folds under it", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await installClock(page);
    await mountChatMenu(page, basePath, "390", { theme: "dark", extraItems });
    const composer = page.locator("#rail-composer .composer");
    const caret = page.locator(".rail-head .rail-surface-menu .caret");
    await composer.locator("textarea").focus();
    await settled(page);
    expect(await composer.evaluate((box) => box.classList.contains("is-expanded"))).toBe(true);
    await page.locator("#rail-body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
    await settled(page);
    const stood = await top(caret);
    await countScrolls(page);

    await caret.click();
    await settled(page);
    expect(await composer.evaluate((box) => box.classList.contains("is-expanded"))).toBe(true);
    await passCollapseDelay(page);
    await page.waitForFunction(() => window.__scrolls > 0);
    await settled(page);

    expect(await composer.evaluate((box) => box.classList.contains("is-expanded"))).toBe(false);
    expect(await top(caret)).toBe(stood);
    expect(await page.locator(".rail-head .rail-surface-menu .splitmenu").isVisible()).toBe(true);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it("shuts a menu when a real scroll carries its button away", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountChatMenu(page, basePath, "1320", { theme: "dark", extraItems });
    await loadBrowserModules(page, splitButtonModule, basePath);
    await page.evaluate(() => {
      const { mountSplitButton } = window.__layoutModules.splitButton;
      const host = document.createElement("div");
      host.id = "scrolled-menu";
      document.querySelector("#rail-body").firstElementChild.append(host);
      mountSplitButton(host, { options: [{ id: "one", label: "One" }, { id: "two", label: "Two" }], run: async () => {} });
      host.scrollIntoView({ block: "center" });
    });
    await settled(page);
    const caret = page.locator("#scrolled-menu .caret");
    const menu = page.locator("#scrolled-menu .splitmenu");
    await caret.click();
    await menu.waitFor();
    const stood = await top(caret);

    const box = await page.locator("#rail-body").boundingBox();
    await page.mouse.move(box.x + 20, box.y + box.height / 3);
    await page.mouse.wheel(0, -120);
    await menu.waitFor({ state: "hidden" });

    expect(await top(caret)).not.toBe(stood);
  }, { width: 1320, height: 850 });
}, 30_000);
