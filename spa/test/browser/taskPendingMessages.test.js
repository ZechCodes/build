// #417: on a bridge that has not answered, a task message is in the conversation
// in the same turn as Send, stays the same element when it is confirmed, and the
// reply box is ready for the next one. Both task surfaces, on a phone and a desk.
import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountPendingTask, settled } from "./taskPendingFixture.mjs";

const FIELD = "[data-task-composer] textarea";
const SIZES = [["phone", 390, 844], ["desktop", 1440, 900]];
const views = ["chat", "page"].flatMap((name) => SIZES.map((size) => [name, ...size]));

/** Whether the last row is wholly between the top of the view and the reply box. */
const lastRowInReach = (page) => page.evaluate(() => {
  const row = window.__pending.rows().at(-1).getBoundingClientRect();
  const box = document.querySelector("[data-task-composer] .composer, [data-task-composer].composer").getBoundingClientRect();
  const scrollers = [...document.querySelectorAll("*")].filter((part) => part.scrollHeight > part.clientHeight + 1 && part.scrollTop > 0)
    .map(({ className, scrollTop, scrollHeight, clientHeight }) => ({ className, scrollTop, scrollHeight, clientHeight }));
  return { inReach: row.top >= 0 && row.bottom <= box.top + 1, row: [row.top, row.bottom], box: box.top, scrollers };
});

it.each(views)("shows a message sent from the task %s at once on a %s", async (name, label, width, height) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountPendingTask(page, basePath, name);
    const field = page.locator(FIELD);
    await field.click();
    await field.fill("Shown before the device answers");
    const now = await page.evaluate((selector) => {
      const box = document.querySelector(selector);
      const before = window.__pending.rows().length;
      box.form.requestSubmit();
      const rows = window.__pending.rows();
      window.__sentRow = rows.at(-1);
      return { added: rows.length - before, text: rows.at(-1).textContent, left: box.value, asked: window.__pending.sent.length };
    }, FIELD);
    expect(now).toMatchObject({ added: 1, left: "", asked: 0 });
    expect(now.text).toContain("Shown before the device answers");
    expect(now.text).toContain("Sending…");

    await page.keyboard.type("Typed while it is on its way");
    expect(await field.inputValue()).toBe("Typed while it is on its way");
    await expect.poll(() => page.evaluate(() => window.__pending.sent.length)).toBe(1);
    await settled(page);
    expect(await lastRowInReach(page)).toMatchObject({ inReach: true });
    await captureLayout(page, `task-pending-${name}-${label}-sending.png`);

    await page.evaluate(() => { window.__stopFilm = window.__pending.film(); });
    await page.evaluate(() => window.__pending.land());
    await page.locator("[data-pending-task-comment]").waitFor({ state: "detached" });
    await page.evaluate(() => window.__pending.accept());
    await page.waitForTimeout(300);
    const frames = await page.evaluate(() => window.__stopFilm());
    expect(new Set(frames.map((frame) => frame.count))).toEqual(new Set([15]));
    expect(new Set(frames.map((frame) => frame.opacity))).toEqual(new Set(["1"]));
    const tops = frames.map((frame) => frame.top);
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => window.__pending.rows().at(-1) === window.__sentRow)).toBe(true);
    expect(await field.inputValue()).toBe("Typed while it is on its way");
    expect(await field.evaluate((box) => box === document.activeElement)).toBe(true);
    await captureLayout(page, `task-pending-${name}-${label}-confirmed.png`);
  }, { width, height });
}, 60_000);

it.each(views)("returns a message the device refused to the task %s box on a %s", async (name, label, width, height) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountPendingTask(page, basePath, name);
    const field = page.locator(FIELD);
    await field.click();
    await field.fill("Not accepted");
    await field.evaluate((box) => box.form.requestSubmit());
    await page.keyboard.type("Next thought");
    await expect.poll(() => page.evaluate(() => window.__pending.sent.length)).toBe(1);
    await page.evaluate(() => window.__pending.refuse());
    await expect.poll(() => field.inputValue()).toBe("Not accepted\n\nNext thought");
    expect(await page.locator("[data-pending-task-comment]").count()).toBe(0);
    await page.keyboard.type("!");
    expect(await field.inputValue()).toBe("Not accepted\n\nNext thought!");
    await settled(page);
    await captureLayout(page, `task-pending-${name}-${label}-refused.png`);
  }, { width, height });
}, 60_000);

it.each(["page", "chat"])("holds Ctrl+Enter on the cached task %s until the first session", async (name) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountPendingTask(page, basePath, name, { cold: true });
    const field = page.locator(FIELD);
    await field.fill("Early reply");
    await field.press("Control+Enter");
    await field.press("Control+Enter");
    await expect.poll(() => page.evaluate(() => window.__pending.saved())).toBe("Early reply");
    expect(await field.inputValue()).toBe("");
    expect(await page.locator("[data-pending-task-comment]").count()).toBe(1);
    expect(await page.evaluate(() => window.__pending.sent)).toEqual([]);

    await field.fill("Next draft");
    await page.evaluate(() => window.__pending.connect());
    const sent = () => page.evaluate(() => window.__pending.sent.map(({ body }) => body));
    await expect.poll(sent).toEqual(["Early reply"]);
    await page.evaluate(() => window.__pending.accept());
    await expect.poll(() => page.evaluate(() => window.__pending.saved())).toBe("Next draft");
    expect(await field.inputValue()).toBe("Next draft");
    expect(await sent()).toEqual(["Early reply"]);
  }, { width: 1360, height: 860 });
}, 60_000);
