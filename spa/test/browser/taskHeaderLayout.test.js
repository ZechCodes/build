import { expect, it } from "vitest";
import { useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { headerViewport, mountTaskHeaderFixture } from "./taskHeaderFixture.mjs";

const session = await useLayoutSession([deviceShim]);
const statusName = "Status: In progress";
const priorityName = "Priority: High";
const dialogSelector = "#task-info-scrim [role=dialog]";
const tabTargets = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]';
const focusedField = (page, id) => page.waitForFunction((field) => document.activeElement?.id === field, id, { timeout: 3000 });

async function overwriteCachedTask(page, patch) {
  await page.evaluate((patch) => window.__taskHeader.update(patch), patch);
}

function assertPageHeaderFits({ titleBottom, metaTop, metaBottom, documentWidth, paneWidth, paneScrollWidth, width, height, outside, childRows }) {
  expect(metaTop).toBeGreaterThanOrEqual(titleBottom);
  expect(metaBottom).toBeLessThan(height);
  expect(documentWidth).toBeLessThanOrEqual(width);
  expect(paneScrollWidth).toBeLessThanOrEqual(paneWidth);
  expect(outside).toEqual([]);
  expect(childRows).toBeGreaterThan(1);
}

for (const width of [390, 360]) {
  it(`keeps the task header in the first viewport without horizontal overflow at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountTaskHeaderFixture(page, basePath);
      expect(await page.getByRole("button", { name: statusName }).count()).toBe(1);
      expect(await page.getByRole("button", { name: priorityName }).count()).toBe(1);
      expect(await page.getByRole("button", { name: /Assignee:.*Header builder/ }).count()).toBe(1);
      expect(await page.getByRole("button", { name: /Label:.*mobile/ }).count()).toBe(1);
      expect(await page.locator('[aria-label="About this task"]').count()).toBe(0);
      expect(await page.getByText("No prerequisites.").count()).toBe(0);
      expect(await page.getByText("No dependent tasks.").count()).toBe(0);
      if (width === 360) {
        const longLabel = "unbrokenlabel".repeat(12);
        await overwriteCachedTask(page, { labels: ["mobile", longLabel] });
        await page.getByRole("button", { name: `Label: ${longLabel}` }).waitFor({ timeout: 3000 });
      }
      const geometry = await page.locator(".task-meta").evaluate((meta) => {
        const pane = document.querySelector("#task-header-fixture");
        const title = document.querySelector(".task-page-title").getBoundingClientRect();
        const bounds = meta.getBoundingClientRect();
        const buttons = [...meta.querySelectorAll("button")];
        const positions = buttons.map((button) => button.getBoundingClientRect());
        return { titleBottom: title.bottom, metaTop: bounds.top, metaBottom: bounds.bottom,
          documentWidth: document.documentElement.scrollWidth,
          paneWidth: pane.clientWidth, paneScrollWidth: pane.scrollWidth,
          width: innerWidth, height: innerHeight,
          outside: buttons.filter((button, index) => positions[index].right > innerWidth || positions[index].left < 0)
            .map((button) => button.getAttribute("aria-label")),
          childRows: new Set(positions.map((position) => Math.round(position.top))).size };
      });
      assertPageHeaderFits(geometry);
    }, headerViewport(width));
  }, 30_000);
}

async function checkKeyboardEntry(page) {
  const status = page.getByRole("button", { name: statusName });
  const priority = page.getByRole("button", { name: priorityName });
  await status.focus();
  await page.keyboard.press("Tab");
  expect(await priority.evaluate((button) => button === document.activeElement)).toBe(true);
  await page.keyboard.press("Enter");
  return priority;
}

async function checkFocusTrap(page, dialog) {
  const focusable = dialog.locator(tabTargets).filter({ visible: true });
  const first = focusable.first();
  const last = focusable.last();
  await first.focus();
  await page.keyboard.press("Shift+Tab");
  expect(await last.evaluate((element) => element === document.activeElement)).toBe(true);
  await page.keyboard.press("Tab");
  expect(await first.evaluate((element) => element === document.activeElement)).toBe(true);
}

async function checkPickerFromDialog(page, dialog) {
  const opener = dialog.locator("[data-task-info-assign]");
  const picker = page.locator("#task-assign-scrim [role=dialog]");
  await opener.click();
  await picker.waitFor({ timeout: 3000 });
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "detached", timeout: 3000 });
  expect(await dialog.isVisible()).toBe(true);
  expect(await opener.evaluate((button) => button === document.activeElement)).toBe(true);
}

async function checkDialogGeometry(dialog, width) {
  expect(await dialog.getAttribute("aria-modal")).toBe("true");
  const bounds = await dialog.evaluate((node) => {
    const { left, top, right, bottom, height } = node.getBoundingClientRect();
    return { left, top, right, bottom, height, viewportWidth: innerWidth, viewportHeight: innerHeight };
  });
  if (width <= 640) {
    expect(bounds.left).toBeCloseTo(0, 0);
    expect(bounds.right).toBeCloseTo(bounds.viewportWidth, 0);
    expect(bounds.bottom).toBeCloseTo(bounds.viewportHeight, 0);
    expect(bounds.height).toBeLessThanOrEqual(bounds.viewportHeight * 0.9 + 1);
  } else {
    expect(bounds.left).toBeGreaterThan(0);
    expect(bounds.top).toBeGreaterThan(0);
    expect((bounds.left + bounds.right) / 2).toBeCloseTo(bounds.viewportWidth / 2, 0);
    expect((bounds.top + bounds.bottom) / 2).toBeCloseTo(bounds.viewportHeight / 2, 0);
  }
}

for (const width of [390, 1280]) {
  it(`opens and dismisses the labelled Task info dialog with keyboard and backdrop at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountTaskHeaderFixture(page, basePath);
      expect(await page.getByRole("button", { name: statusName }).count()).toBe(1);
      const priority = await checkKeyboardEntry(page);
      const dialog = page.getByRole("dialog", { name: "Task info" });
      const scrim = page.locator("#task-info-scrim");
      await dialog.waitFor({ timeout: 3000 });
      await dialog.evaluate(async (node) => {
        await Promise.all(node.getAnimations().map((animation) => animation.finished));
      });
      await checkDialogGeometry(dialog, width);
      await focusedField(page, "task-priority");
      expect(await dialog.getByText("No prerequisites.").count()).toBe(1);
      expect(await dialog.getByText("No dependent tasks.").count()).toBe(1);
      await checkFocusTrap(page, dialog);
      await checkPickerFromDialog(page, dialog);
      await page.keyboard.press("Escape");
      await scrim.waitFor({ state: "detached", timeout: 3000 });
      expect(await priority.evaluate((button) => button === document.activeElement)).toBe(true);
      await priority.click();
      await dialog.waitFor({ timeout: 3000 });
      await page.mouse.click(5, 5);
      await scrim.waitFor({ state: "detached", timeout: 3000 });
      expect(await priority.evaluate((button) => button === document.activeElement)).toBe(true);
    }, headerViewport(width));
  }, 30_000);
}

it("retains the dialog and label caret while cached task metadata updates", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTaskHeaderFixture(page, basePath);
    const label = page.getByRole("button", { name: "Label: ui" });
    expect(await label.count()).toBe(1);
    await label.click();
    const dialog = page.locator(dialogSelector);
    const field = dialog.locator("#task-labels");
    await field.waitFor({ timeout: 3000 });
    await focusedField(page, "task-labels");
    await field.fill("access");
    await field.evaluate((input) => {
      input.setSelectionRange(1, 4);
      window.__taskHeader.labelInput = input;
      const dialog = input.closest('[role="dialog"]');
      window.__taskHeader.dialog = dialog;
      window.__taskHeader.replayed = [];
      for (const openerSurface of [dialog, dialog.parentElement]) {
        const animate = openerSurface.animate.bind(openerSurface);
        openerSurface.animate = (...args) => {
          window.__taskHeader.replayed.push(openerSurface.className);
          return animate(...args);
        };
      }
    });
    await overwriteCachedTask(page, { status: "in_review", labels: ["ui", "also visible"] });
    await page.getByRole("button", { name: "Status: In review" }).waitFor({ timeout: 3000 });
    const result = await field.evaluate((input) => ({
      sameInput: input === window.__taskHeader.labelInput,
      sameDialog: input.closest('[role="dialog"]') === window.__taskHeader.dialog,
      focused: input === document.activeElement,
      text: input.value,
      selection: [input.selectionStart, input.selectionEnd],
      animations: window.__taskHeader.replayed,
    }));
    expect(result).toEqual({ sameInput: true, sameDialog: true, focused: true, text: "access", selection: [1, 4], animations: [] });
  }, headerViewport(390));
}, 30_000);

it("keeps Task info scrolled when cached task metadata updates", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTaskHeaderFixture(page, basePath);
    await page.getByRole("button", { name: priorityName }).click();
    const dialog = page.getByRole("dialog", { name: "Task info" });
    await focusedField(page, "task-priority");
    const before = await dialog.evaluate((node) => {
      node.scrollTop = 120;
      return node.scrollTop;
    });
    expect(before).toBe(120);
    await overwriteCachedTask(page, { labels: ["reviewed", "task page", "mobile"] });
    await dialog.getByRole("button", { name: "Remove label: reviewed" }).waitFor({ timeout: 3000 });
    expect(await dialog.evaluate((node) => node.scrollTop)).toBe(before);
  }, { width: 390, height: 570 });
}, 30_000);

it("keeps a focused status menu open when a repaint adjusts the task scroll position", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTaskHeaderFixture(page, basePath);
    const status = page.getByRole("button", { name: "Status: In progress" });
    await status.press("ArrowDown");
    const menu = page.locator(".task-meta [role=menu]:not([hidden])");
    await menu.waitFor({ timeout: 3000 });
    await menu.evaluate((element) => {
      window.__taskHeader.statusMenu = element;
      window.__taskHeader.statusChoice = document.activeElement;
    });
    await overwriteCachedTask(page, { status: "in_review", labels: ["ui", "also visible"] });
    const statusAfter = page.getByRole("button", { name: "Status: In review" });
    await statusAfter.waitFor({ timeout: 3000 });
    await menu.evaluate((element) => {
      element.closest(".task-page").parentElement.dispatchEvent(new Event("scroll"));
    });
    expect(await statusAfter.getAttribute("aria-expanded")).toBe("true");
    expect(await menu.evaluate((element) => element === window.__taskHeader.statusMenu
      && document.activeElement === window.__taskHeader.statusChoice)).toBe(true);
  }, headerViewport(390));
}, 30_000);
