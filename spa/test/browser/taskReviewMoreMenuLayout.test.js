// The Details menu belongs to the review page, so it must fit the page's column
// rather than the whole viewport.
import { expect, it } from "vitest";
import fixture from "../../../fixtures/api/v1/tasks.review.get.json";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { mountVerdictReviewTask } from "./taskReviewVerdictsFixture.mjs";

const session = await useLayoutSession([deviceShim]);
const mergeableBindings = fixture.examples[1].result.review.bindings.slice(0, 1);
const DESKTOP_MENU_WIDTH = 540;

async function openMoreMenu(page, basePath) {
  await mountVerdictReviewTask(page, basePath, {
    directoryRail: true, reviewSupport: { close: true, refresh: true, merge: true },
    bindings: mergeableBindings,
  });
  page.setDefaultTimeout(5_000);
  const menu = page.locator("[data-review-more] > summary");
  expect(await menu.innerText()).toBe(page.viewportSize().width === 1440 ? "Review actions" : "Details");
  await menu.click();
  await page.locator("[data-review-close-sheet]").waitFor();
  expect(await page.locator("[data-review-more] [data-pr-merge-sheet]").count()).toBe(0);
  expect(await page.locator("[data-review-decision] [data-pr-merge-sheet]").count()).toBe(1);
}

const measureMenu = () => {
  const box = (selector) => {
    const { left, right, top, bottom, width } = document.querySelector(selector).getBoundingClientRect();
    return { left, right, top, bottom, width };
  };
  const menuElement = document.querySelector(".task-review-more-body");
  const menu = box(".task-review-more-body");
  const middle = (menu.top + menu.bottom) / 2;
  const paints = (x) => menuElement.contains(document.elementFromPoint(x, middle));
  return {
    menu, header: box(".task-review-header"), rail: box("#dir-rail"), button: box("[data-review-more] > summary"),
    leftEdgePaints: paints(menu.left + 1), rightEdgePaints: paints(menu.right - 2),
    contentOverflow: menuElement.scrollWidth - menuElement.clientWidth,
  };
};

function expectMenuInsidePage(layout) {
  const details = JSON.stringify(layout);
  expect(layout.rail.width, details).toBeGreaterThan(0);
  expect(layout.menu.left, details).toBeGreaterThanOrEqual(layout.header.left - 0.5);
  expect(layout.menu.right, details).toBeLessThanOrEqual(layout.header.right + 0.5);
  expect(layout.leftEdgePaints, details).toBe(true);
  expect(layout.rightEdgePaints, details).toBe(true);
  expect(layout.contentOverflow, details).toBeLessThanOrEqual(0);
}

for (const width of [320, 390, 440]) {
  it(`keeps the open Details menu and its actions inside the review page at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openMoreMenu(page, basePath);
      await captureLayout(page, `review-more-menu-${width}.png`);
      expectMenuInsidePage(await page.evaluate(measureMenu));

      for (const sheet of ["[data-review-close-sheet]", "[data-review-advanced]"]) {
        const summary = page.locator(`${sheet} > summary`);
        await summary.click();
        expectMenuInsidePage(await page.evaluate(measureMenu));
        await summary.click();
      }

      await page.locator("[data-review-more] > summary").click();
      const merge = page.locator("[data-review-decision] [data-pr-merge-sheet] > summary");
      await merge.click();
      await page.locator("[data-pr-merge-form]").waitFor();
      const dimensions = await page.locator("[data-review-decision]").evaluate(el => ({
        content: el.scrollWidth, available: el.clientWidth,
      }));
      expect(dimensions.content).toBeLessThanOrEqual(dimensions.available + 1);
      await merge.click();
      await page.locator("[data-review-more] > summary").click();

      await page.evaluate(() => {
        window.__reviewFixtureRpc = (method, params) => {
          if (method !== "tasks.review.close") return undefined;
          window.__reviewClosed = params;
          return new Promise(() => {});
        };
      });
      await page.locator("[data-review-close-sheet] > summary").click();
      await page.locator("[data-review-close-description]").fill("Superseded by another review.");
      await captureLayout(page, `review-more-menu-close-${width}.png`);
      await page.locator('[data-review-close] [type="submit"]').click();
      await page.waitForFunction(() => window.__reviewClosed);
      expect(await page.evaluate(() => window.__reviewClosed.description)).toBe("Superseded by another review.");
    }, { width, height: 844 });
  }, 60_000);
}

it("keeps the desktop Review actions menu at its full width under its button", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openMoreMenu(page, basePath);
    await captureLayout(page, "review-more-menu-1440.png");
    const layout = await page.evaluate(measureMenu);
    expectMenuInsidePage(layout);
    expect(layout.menu.width).toBe(DESKTOP_MENU_WIDTH);
    expect(layout.menu.right).toBeCloseTo(layout.button.right, 0);
    expect(layout.menu.top).toBeCloseTo(layout.button.bottom, 0);
  }, { width: 1440, height: 900 });
}, 60_000);
