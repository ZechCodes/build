import { expect, it } from "vitest";
import { withLayoutPage } from "./layoutHarness.mjs";
import { mountTaskHeaderFixture } from "./taskHeaderFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const composer = "[data-task-composer]";
const notice = "[data-task-comment-terminal]";
const action = "[data-task-comment-status]";
const field = "#task-comment";
const send = `${composer} button[type=submit]`;
const pane = "#task-header-fixture";

async function recordComposerMotion(page) {
  await page.evaluate((selector) => {
    const effects = new Map();
    let frame;
    const read = () => {
      const form = document.querySelector(selector);
      for (const effect of form?.getAnimations({ subtree: true }) ?? []) {
        const duration = effect.effect.getComputedTiming().endTime;
        if (Number.isFinite(duration)) effects.set(effect, duration);
      }
      frame = requestAnimationFrame(read);
    };
    read();
    window.__finishComposerMotion = async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await Promise.allSettled([...effects.keys()].map((effect) => effect.finished));
      cancelAnimationFrame(frame);
      return [...effects.values()];
    };
  }, composer);
  return () => page.evaluate(() => window.__finishComposerMotion());
}

async function expectTerminalComposer(page, outcome) {
  const message = page.locator(notice);
  const button = page.locator(action);
  await message.waitFor();
  await button.waitFor();
  expect(await message.textContent()).toContain(`This task is ${outcome}.`);
  expect(await page.locator(composer).count()).toBe(1);
  expect(await page.locator(field).isVisible()).toBe(false);
  expect(await page.locator(send).isVisible()).toBe(false);

  const bounds = await message.evaluate((node, statusSelector) => {
    const row = node.closest(".composer-row");
    const control = document.querySelector(statusSelector);
    if (!row?.contains(control)) return null;
    const message = node.getBoundingClientRect();
    const button = control.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    return {
      sideBySide: message.right <= button.left + 1 && message.top < button.bottom && button.top < message.bottom,
      inside: message.left >= box.left && button.right <= box.right,
      width: document.documentElement.scrollWidth,
      viewport: innerWidth,
    };
  }, action);
  expect(bounds).toMatchObject({ sideBySide: true, inside: true });
  expect(bounds.width).toBeLessThanOrEqual(bounds.viewport);
}

const updateStatus = (page, status) => page.evaluate((status) =>
  window.__taskHeader.update({ status, state: status === "closed" ? "closed" : "open" }), status);

it("morphs the task composer both ways as cached status changes, keeping the draft and reading position", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await mountTaskHeaderFixture(page, basePath, { longTimeline: true, reopen: true });

    const draft = "Keep this draft and its attachment.";
    const editor = page.locator(field);
    await editor.fill(draft);
    await page.locator(`${composer} input[type=file]`).setInputFiles({
      name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("an attachment"),
    });
    const chip = page.locator(`${composer} .composer-chip.ready`);
    await chip.waitFor();
    await editor.blur();
    await page.locator(composer).evaluate((node) =>
      Promise.allSettled(node.getAnimations({ subtree: true }).map((effect) => effect.finished)));

    const readingTop = await page.locator(pane).evaluate((node) => {
      node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) / 2);
      return node.scrollTop;
    });
    expect(readingTop).toBeGreaterThan(200);
    await page.locator(pane).evaluate(async (node) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.__composerScrolls = [node.scrollTop];
      node.addEventListener("scroll", () => window.__composerScrolls.push(node.scrollTop));
    });

    const finishClosing = await recordComposerMotion(page);
    await updateStatus(page, "closed");
    await page.locator(notice).waitFor();
    const closing = await finishClosing();
    expect(closing.length).toBeGreaterThan(0);
    expect(Math.max(...closing)).toBeLessThanOrEqual(300);
    await expectTerminalComposer(page, "Closed");

    const finishOpening = await recordComposerMotion(page);
    await updateStatus(page, "in_progress");
    await editor.waitFor();
    const opening = await finishOpening();
    expect(opening.length).toBeGreaterThan(0);
    expect(Math.max(...opening)).toBeLessThanOrEqual(300);
    expect(await editor.inputValue()).toBe(draft);
    expect(await page.locator(send).isEnabled()).toBe(true);
    expect(await chip.isVisible()).toBe(true);
    const scrolls = await page.evaluate(() => window.__composerScrolls);
    expect(scrolls.every((top) => Math.abs(top - readingTop) <= 2)).toBe(true);
  }, { width: 1280, height: 800, plugins: [deviceShim] });
}, 30_000);

it("opens on a finished task without motion and changes instantly with reduced motion at 320px", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const finishMounting = await recordComposerMotion(page);
    await mountTaskHeaderFixture(page, basePath, { status: "done", reopen: true });
    await expectTerminalComposer(page, "Done");
    expect(await finishMounting()).toEqual([]);

    await page.emulateMedia({ reducedMotion: "reduce" });
    const finish = await recordComposerMotion(page);
    await updateStatus(page, "in_progress");
    await page.locator(field).waitFor();
    await updateStatus(page, "closed");
    await expectTerminalComposer(page, "Closed");
    expect(await finish()).toEqual([]);
  }, { width: 320, height: 750, plugins: [deviceShim] });
}, 30_000);
