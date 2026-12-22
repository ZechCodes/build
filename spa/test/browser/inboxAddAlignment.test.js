import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import {
  disposeInboxLayout, inboxLayoutModules, mountInboxLayout, showInboxLayoutFace,
} from "./inboxLayoutSeed.mjs";

const session = await useLayoutSession([], [Object.values(inboxLayoutModules)]);

function measurePlus(button) {
  return button.evaluate((element) => {
    const target = element.getBoundingClientRect();
    const icon = element.querySelector("svg").getBoundingClientRect();
    return {
      target: [target.width, target.height],
      icon: [icon.width, icon.height],
      offset: [
        icon.x + icon.width / 2 - (target.x + target.width / 2),
        icon.y + icon.height / 2 - (target.y + target.height / 2),
      ],
    };
  });
}

it.each([
  { width: 1280, hasTouch: false, targetSize: 30 },
  { width: 390, hasTouch: true, targetSize: 40 },
])("centers the Inbox plus at $width px in normal, focused and expanded states", async ({
  width, hasTouch, targetSize,
}) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountInboxLayout(page, basePath, { theme: "dark" });
    await showInboxLayoutFace(page, "inbox");
    const button = page.locator("#inbox-header #inbox-add .caret");
    const menu = page.locator("#inbox-add .splitmenu");
    expect(await button.getAttribute("aria-expanded")).toBe("false");
    const normal = await measurePlus(button);

    await page.locator("#inbox-header [data-inbox-search]").focus();
    await page.keyboard.press("Tab");
    expect(await button.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
    const focused = await measurePlus(button);

    await page.keyboard.press("Enter");
    await menu.waitFor({ state: "visible" });
    expect(await button.getAttribute("aria-expanded")).toBe("true");
    const expanded = await measurePlus(button);
    const targetBox = await button.boundingBox();
    const menuBox = await menu.boundingBox();
    expect(menuBox.y - (targetBox.y + targetBox.height)).toBeCloseTo(6, 0);
    expect(menuBox.x + menuBox.width).toBeCloseTo(targetBox.x + targetBox.width, 0);
    await captureLayout(page, `inbox-plus-expanded-${width}.png`);

    for (const [state, geometry] of Object.entries({ normal, focused, expanded })) {
      expect(geometry, state).toEqual({
        target: [targetSize, targetSize],
        icon: [18, 18],
        offset: [expect.closeTo(0, 0), expect.closeTo(0, 0)],
      });
    }
    await disposeInboxLayout(page);
  }, { width, height: 840, hasTouch });
}, 30_000);
