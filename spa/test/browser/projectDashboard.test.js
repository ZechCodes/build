// A project's page on its device's dashboard, in the app: the way in, the open
// day in the address, and the page at each width.
import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { openProjectDashboard, TODAY } from "./projectActivitySeed.mjs";

const session = await useLayoutSession();
const OVERVIEW = "#/device/device/overview";
const PROJECT = "#/device/device/projects/project";
const YESTERDAY = "2026-10-13";
const LAST_WINTER = "2026-01-05"; // on another page of a phone's calendar

/** The address, the pressed cell and the list below all name `day`, on one page. */
const shows = (page, day) => page.waitForFunction(({ hash, day }) => {
  const pressed = document.querySelector('.pa-cell[aria-selected="true"] button')?.dataset.day ?? null;
  return location.hash === hash && document.querySelectorAll(".project-activity").length === 1
    && pressed === day && Boolean(document.querySelector("[data-day-title]")) === Boolean(day);
}, { hash: day ? `${PROJECT}?day=${day}` : PROJECT, day });

it.each([390, 1280])("keeps the open day in the address through Back, Forward and a pasted link at %s px", (width) => session.withPage(async ({ page, basePath }) => {
  const press = (day) => page.locator(`.pa-cell button[data-day="${day}"]`).click();
  await openProjectDashboard(page, basePath, { hash: OVERVIEW });
  await page.locator('[data-dashboard-project="project"]').click();
  await shows(page, null);
  expect(await page.locator("[data-dashboard-title]").textContent()).toBe("Bookshop");

  await press(TODAY);
  await shows(page, TODAY);
  await page.locator(".pa-commit").first().waitFor();
  await press(YESTERDAY);
  await shows(page, YESTERDAY);
  await page.goBack();
  await shows(page, TODAY);
  await page.goBack();
  await shows(page, null);
  await page.goForward();
  await shows(page, TODAY);

  await page.evaluate((hash) => { location.hash = hash; }, `${PROJECT}?day=${LAST_WINTER}`);
  await shows(page, LAST_WINTER);
  await page.locator("[data-close-day]").click();
  await shows(page, null);
  await page.goBack();
  await shows(page, LAST_WINTER);
  await page.goBack();
  await shows(page, TODAY);
  await page.goBack();
  await shows(page, null);
  await page.goBack();
  await page.waitForFunction((hash) => location.hash === hash, OVERVIEW);
  await page.locator('[data-dashboard-project="project"]').waitFor();

  await page.locator('[data-dashboard-project="project"]').click();
  await shows(page, null);
  await press(TODAY);
  await shows(page, TODAY);
  await page.locator("[data-device-dialog-close]").click();
  await page.locator(".device-dialog").waitFor({ state: "detached" });
  expect(await page.evaluate(() => location.hash)).not.toContain("#/device/");
}, { width, height: 900, hasTouch: width === 390 }), 45_000);

const LOOKS = [320, 390, 760, 1280].flatMap((width) => ["light", "dark"].map((theme) => ({ width, theme })));

it.each(LOOKS)("opens a linked day from the cache and fits at $width px in $theme", ({ width, theme }) => session.withPage(async ({ page, basePath }) => {
  await openProjectDashboard(page, basePath, { theme, hash: `${PROJECT}?day=${TODAY}` });
  await shows(page, TODAY);
  await page.locator(".pa-commit").first().waitFor();
  const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll("#view, .device-dialog, .device-dialog-page, .device-dashboard, [data-dashboard-body], .project-activity, .project-activity > *")]
    .filter((element) => element.clientWidth && element.scrollWidth > element.clientWidth + 1)
    .map((element) => `${element.className || element.tagName} ${element.scrollWidth} > ${element.clientWidth}`));
  expect(wide).toEqual([]);
  const closeLines = await page.locator("[data-close-day]").evaluate((button) => {
    const text = document.createRange();
    text.selectNodeContents(button);
    return new Set([...text.getClientRects()].map((line) => Math.round(line.top))).size;
  });
  expect(closeLines).toBe(1);
  await captureLayout(page, `project-dashboard-${width}-${theme}.png`);
  await page.locator(".pa-total").evaluate((total) => total.scrollIntoView({ block: "center" }));
  // Only the page scrolls: hidden text left loose in it would let what holds it slide too.
  const slid = await page.evaluate(() => ["#view", ".device-dialog", ".device-dialog-page", ".device-dashboard"]
    .filter((holder) => document.querySelector(holder).scrollTop));
  expect(slid).toEqual([]);
  await captureLayout(page, `project-dashboard-disk-${width}-${theme}.png`);
}, { width, height: 900, hasTouch: width <= 760 }), 30_000);
