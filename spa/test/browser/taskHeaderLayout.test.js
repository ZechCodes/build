import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { headerViewport, mountTaskHeaderFixture } from "./taskHeaderFixture.mjs";

const session = await useLayoutSession([deviceShim]);
const statusName = "Status: In progress";
const priorityName = "Priority: High";
const dialogSelector = "#task-info-scrim [role=dialog]";
const tabTargets = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]';
const focusedField = (page, id) => page.waitForFunction((field) => document.activeElement?.id === field, id, { timeout: 3000 });
const headerSelector = ".task-page-head";
const moreName = "More task actions";

async function checkStatusRow(page) {
  const alignment = await page.locator(headerSelector).evaluate((header) => {
    const center = (node) => {
      const box = node.getBoundingClientRect();
      return (box.top + box.bottom) / 2;
    };
    const status = center(header.querySelector(".task-page-state"));
    return [".task-number", ".rail-watch", "[data-task-more]"].map((selector) =>
      Math.abs(center(header.querySelector(selector)) - status));
  });
  for (const distance of alignment) expect(distance).toBeLessThan(2);
}

async function checkReviewRequest(page, width) {
  const action = page.getByRole("button", { name: "Request review from @Task header" });
  const more = page.getByRole("button", { name: moreName });
  if (width <= 640) {
    expect(await action.count()).toBe(0);
    await more.click();
    const request = page.getByRole("menuitem", { name: /Request review.*@Task header/ });
    await request.waitFor();
    await more.locator("..").locator(".splitmenu").evaluate(async (menu) => {
      await Promise.all(menu.getAnimations().map((animation) => animation.finished));
    });
    await captureLayout(page, "task-header-request-review-390.png");
    await request.click();
  } else {
    await more.click();
    expect(await page.getByRole("menuitem", { name: /Request review/ }).count()).toBe(0);
    await page.keyboard.press("Escape");
    expect(await action.textContent()).toBe("Request review");
    await action.click();
  }
  expect(await page.evaluate(() => window.__taskHeader.destination)).toMatchObject({
    name: "workspace", workspaceId: "ws-3f2a91c4", tab: "changes",
  });
}

async function armHeaderScroll(page) {
  await page.getByRole("button", { name: moreName }).focus();
  await page.locator(headerSelector).evaluate((header) => {
    Object.assign(window.__taskHeader, {
      watch: header.querySelector(".rail-watch"), more: document.activeElement,
    });
  });
  await page.mouse.move(160, 490);
}

async function checkStableHeaderScroll(page, delta, collapsed) {
  const pane = page.locator("#task-header-fixture");
  const geometry = () => pane.evaluate((node) => ({
    scroll: node.scrollTop,
    rowTop: node.querySelector("#comment-header-comment-10").getBoundingClientRect().top,
    extent: node.scrollHeight,
  }));
  const before = await geometry();
  await page.mouse.wheel(0, delta);
  await expect.poll(async () => (await page.locator(headerSelector).getAttribute("data-collapsed")) !== null).toBe(collapsed);
  await page.locator(headerSelector).evaluate(async (header) => {
    await Promise.all(header.getAnimations().map((animation) => animation.finished));
  });
  const after = await geometry();
  expect(after.scroll - before.scroll).toBe(delta);
  expect(after.rowTop - before.rowTop).toBeCloseTo(-delta, 0);
  expect(after.extent).toBe(before.extent);
  expect(await page.locator(headerSelector).evaluate((header) =>
    header.querySelector(".rail-watch") === window.__taskHeader.watch &&
    header.querySelector("[data-task-more]") === window.__taskHeader.more &&
    document.activeElement === window.__taskHeader.more)).toBe(true);
}

it.each([390, 1280])("moves the review request to the appropriate header action at %spx", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountTaskHeaderFixture(page, basePath);
    await checkStatusRow(page);
    await checkReviewRequest(page, width);
  }, headerViewport(width));
}, 30_000);

it.each([390, 1280])("collapses and reveals a stable overlay header at %spx", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTaskHeaderFixture(page, basePath, { longTimeline: true });
    await captureLayout(page, `task-header-expanded-${width}.png`);
    await armHeaderScroll(page);
    await checkStableHeaderScroll(page, 720, true);
    await captureLayout(page, `task-header-collapsed-${width}.png`);
    await page.mouse.wheel(0, -2);
    await page.waitForFunction(() => document.querySelector("#task-header-fixture").scrollTop === 718);
    expect(await page.locator(headerSelector).getAttribute("data-collapsed")).not.toBeNull();
    await checkStableHeaderScroll(page, -26, false);
    const after = await page.locator("#task-header-fixture").evaluate((pane) => pane.scrollTop);
    expect(after).toBeGreaterThan(500);
  }, headerViewport(width));
}, 30_000);

const compactParent = {
  id: "task-header-parent", number: 23, title: "Some parent task with a long title for checking narrow header truncation",
};

function relativeLuminance(color) {
  const channels = color.match(/\d+/g).slice(0, 3).map((value) => Number(value) / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrastRatio(foreground, background) {
  const light = relativeLuminance(foreground);
  const surface = relativeLuminance(background);
  return (Math.max(light, surface) + 0.05) / (Math.min(light, surface) + 0.05);
}

async function checkCompactBreadcrumb(crumb, width, parent) {
  const layout = await crumb.evaluate((line) => {
    const current = line.querySelector('[aria-current="page"]');
    const title = line.nextElementSibling;
    const parentText = line.querySelector(".task-breadcrumb-title");
    const panel = document.createElement("span");
    panel.style.color = "var(--panel)";
    line.append(panel);
    const background = getComputedStyle(panel).color;
    panel.remove();
    return {
      background, numberColor: getComputedStyle(current).color,
      parentColor: parentText && getComputedStyle(parentText).color,
      gap: title.getBoundingClientRect().top - line.getBoundingClientRect().bottom,
      fullNumber: current.scrollWidth <= current.clientWidth &&
        current.getBoundingClientRect().right <= line.getBoundingClientRect().right + 1,
      truncated: parentText && parentText.scrollWidth > parentText.clientWidth &&
        getComputedStyle(parentText).textOverflow === "ellipsis",
    };
  });
  const numberContrast = contrastRatio(layout.numberColor, layout.background);
  expect(numberContrast).toBeGreaterThan(7);
  expect(layout.gap).toBeGreaterThanOrEqual(0);
  expect(layout.gap).toBeLessThanOrEqual(4);
  expect(layout.fullNumber).toBe(true);
  expect(await crumb.getByText("›").count()).toBe(parent ? 1 : 0);
  if (!parent) return;
  const parentContrast = contrastRatio(layout.parentColor, layout.background);
  expect(parentContrast).toBeGreaterThan(4.5);
  expect(numberContrast / parentContrast).toBeGreaterThan(1.4);
  if (width === 360) expect(layout.truncated).toBe(true);
}

const compactParentLink = (crumb) => crumb.getByRole("link", { name: `#23 ${compactParent.title}`, exact: true });

async function followCompactParentByKeyboard(page, link) {
  const firstAction = page.locator(".task-head-row .task-meta-actions button").filter({ visible: true }).first();
  await firstAction.evaluate((node) => node.focus({ preventScroll: true }));
  await page.keyboard.press("Shift+Tab");
  expect(await link.evaluate((node) => node === document.activeElement)).toBe(true);
  await page.keyboard.press("Enter");
}

async function expectParentDestination(page, link, activate) {
  const href = await link.getAttribute("href");
  expect(href).toContain(`/tasks/${compactParent.id}`);
  expect(await link.evaluate((node) => Boolean(node.closest("[data-collapsed]")))).toBe(true);
  await activate(link);
  await expect.poll(() => new URL(page.url()).hash).toBe(href);
}

it.each([
  [1280, "light", null], [360, "dark", null],
  [1280, "dark", compactParent], [360, "light", compactParent],
])("keeps the compact task breadcrumb visible at %spx in %s", async (width, theme, parent) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    const kind = parent ? "child" : "root";
    await mountTaskHeaderFixture(page, basePath, { longTimeline: true, parent });
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    const header = page.locator(headerSelector);
    const crumb = header.locator(".task-head-compact-breadcrumb");
    await captureLayout(page, `breadcrumbs-${kind}-${width}-${theme}-expanded.png`);
    await armHeaderScroll(page);
    await checkStableHeaderScroll(page, 720, true);
    await captureLayout(page, `breadcrumbs-${kind}-${width}-${theme}-collapsed.png`);
    expect(await crumb.isVisible()).toBe(true);
    expect(await crumb.locator('[aria-current="page"]').textContent()).toBe("#1432");
    expect(await crumb.evaluate((node) => getComputedStyle(node.parentElement).opacity)).toBe("1");
    await checkCompactBreadcrumb(crumb, width, parent);
    await checkStableHeaderScroll(page, -26, false);
    expect(await crumb.evaluate((node) => node.parentElement.inert && getComputedStyle(node.parentElement).opacity === "0")).toBe(true);
    if (!parent) return;
    await checkStableHeaderScroll(page, 30, true);
    expect(await header.locator("[data-task-head-parent]").evaluate((node) => node.inert)).toBe(true);
    await overwriteCachedTask(page, { parent: null });
    await crumb.locator("a").waitFor({ state: "detached" });
    expect(await crumb.textContent()).toBe("#1432");
    expect(await crumb.getByText("›").count()).toBe(0);
    await overwriteCachedTask(page, { parent });
    await crumb.locator("a").waitFor();
    expect(await crumb.locator('[aria-current="page"]').textContent()).toBe("#1432");
    await expectParentDestination(page, compactParentLink(crumb), (link) => link.click());
  }, headerViewport(width));
}, 30_000);

it.each([360, 1280])("opens the compact parent link by keyboard at %spx", async (width) => {
  // Each activation gets a fresh mount because following the link leaves the task.
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountTaskHeaderFixture(page, basePath, { longTimeline: true, parent: compactParent });
    await armHeaderScroll(page);
    await checkStableHeaderScroll(page, 720, true);
    const crumb = page.locator(".task-head-compact-breadcrumb");
    await expectParentDestination(page, compactParentLink(crumb), (link) => followCompactParentByKeyboard(page, link));
  }, headerViewport(width));
}, 30_000);

it("opens a deep comment with a compact header and ignores a programmatic upward scroll", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountTaskHeaderFixture(page, basePath, { longTimeline: true, commentId: "header-comment-17" });
    const header = page.locator(headerSelector);
    await page.locator("#comment-header-comment-17.task-comment-target").waitFor();
    expect(await header.getAttribute("data-collapsed")).not.toBeNull();
    await page.locator("#task-header-fixture").evaluate((pane) => { pane.scrollTop -= 80; });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await header.getAttribute("data-collapsed")).not.toBeNull();
    expect(await header.evaluate((node) => node.getAnimations().length)).toBe(0);
  }, headerViewport(390));
}, 30_000);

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
      await overwriteCachedTask(page, { stalled: "2026-08-21T12:00:00Z" });
      const marker = page.locator("[data-task-head-marks] .task-stalled");
      await marker.waitFor();
      expect(await marker.evaluate((chip) => {
        const actions = chip.closest(".task-head-row").querySelector(".task-meta-actions");
        return chip.getBoundingClientRect().right <= actions.getBoundingClientRect().left;
      })).toBe(true);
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

it.each([[390, "closed"], [1280, "done"]])("keeps the draft and reachable status controls at %spx", async (width, status) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountTaskHeaderFixture(page, basePath, { longTimeline: true, reopen: true });
    const draft = "Keep this draft until the task is active again.";
    const field = page.locator("#task-comment");
    await field.fill(draft);
    await overwriteCachedTask(page, { status, state: status === "closed" ? "closed" : "open" });
    const outcome = status === "closed" ? "Closed" : "Done";
    await page.locator("[data-task-comment-terminal]").filter({ hasText: `This task is ${outcome}. Comments are off.` }).waitFor();
    expect(await field.inputValue()).toBe(draft);
    expect(await page.locator("[data-task-composer] button[type=submit]").isVisible()).toBe(false);
    await page.mouse.move(160, 430);
    await page.mouse.wheel(0, 680);
    await expect.poll(() => page.locator(headerSelector).getAttribute("data-collapsed")).not.toBeNull();
    await captureLayout(page, `task-${status}-${width}.png`);
    const opener = page.getByRole("button", { name: "Change status" });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "Task info" });
    await dialog.waitFor();
    expect(await dialog.getByLabel("Status").inputValue()).toBe(status);
    await focusedField(page, "task-status");
    await captureLayout(page, `task-${status}-status-${width}.png`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await dialog.getByLabel("Status").selectOption("in_progress");
    await dialog.getByRole("button", { name: "Close Task info", exact: true }).click();
    await expect.poll(() => page.getByRole("button", { name: "Comment", exact: true }).isEnabled()).toBe(true);
    expect(await field.inputValue()).toBe(draft);
    // The optimistic paint can unlock the composer before the queued write starts.
    await expect.poll(() => page.evaluate(() => window.__taskHeader.writes), { timeout: 5000 }).toEqual([
      { method: "tasks.update", params: expect.objectContaining({ status: "in_progress" }) },
    ]);
    await page.mouse.move(160, 430);
    await page.mouse.wheel(0, -900);
    await page.getByRole("button", { name: statusName }).waitFor();
    await captureLayout(page, `task-reopened-from-${status}-${width}.png`);
  }, headerViewport(width));
}, 30_000);
