// #417 with #418: a message sent from either task surface moves up from the
// reply box once, at the press, and nothing the device says later plays it again.
import { expect, it } from "vitest";
import { withLayoutPage } from "./layoutHarness.mjs";
import { mountPendingTask, settled } from "./taskPendingFixture.mjs";

const SIZES = [["phone", 390, 844], ["desktop", 1440, 900]];
const views = ["chat", "page"].flatMap((name) => SIZES.map((size) => [name, ...size]));

/** Runs in the page: keep every motion started on a message row, by its words. */
function watchRowMotion() {
  const animate = Element.prototype.animate;
  window.__rowMotions = [];
  Element.prototype.animate = function watched(frames, ...rest) {
    if (window.__pending.rows().includes(this)) {
      window.__rowMotions.push({ words: this.querySelector(".task-comment-body").textContent.trim(), from: frames[0].transform });
    }
    return animate.call(this, frames, ...rest);
  };
}

const say = (page, words) => page.evaluate((words) => {
  const box = document.querySelector("[data-task-composer] textarea");
  box.value = words;
  box.dispatchEvent(new Event("input", { bubbles: true }));
  box.form.requestSubmit();
}, words);
const motions = (page) => page.evaluate(() => window.__rowMotions);

it.each(views)("moves each message sent from the task %s once on a %s", async (name, label, width, height) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountPendingTask(page, basePath, name);
    await page.locator("[data-task-composer] textarea").click();
    await settled(page); // the box grows as it takes focus
    await page.evaluate(watchRowMotion);
    await say(page, "First");
    await say(page, "Second");
    const played = await motions(page);
    expect(played.map((motion) => motion.words)).toEqual(["First", "Second"]);
    for (const { from } of played) expect(from).toMatch(/^translateY\(\d/);

    for (const sent of [1, 2]) { // the second leaves once the first is answered
      await expect.poll(() => page.evaluate(() => window.__pending.sent.length)).toBe(sent);
      await page.evaluate(() => window.__pending.accept());
      await page.evaluate(() => window.__pending.land());
    }
    await expect.poll(() => page.locator("[data-pending-task-comment]").count()).toBe(0);
    await page.waitForTimeout(300);
    expect(await motions(page)).toHaveLength(2);
    expect(await page.locator(".chat-enter").count()).toBe(0);
  }, { width, height });
}, 60_000);

it.each(["chat", "page"])("shows a message sent from the task %s without motion when motion is reduced", async (name) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountPendingTask(page, basePath, name);
    await page.evaluate(watchRowMotion);
    await say(page, "Still");
    expect(await page.locator("[data-pending-task-comment]").count()).toBe(1);
    expect(await motions(page)).toEqual([]);
  }, { width: 390, height: 844 });
}, 60_000);
