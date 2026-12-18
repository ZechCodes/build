import { expect, it } from "vitest";
import { withLayoutPage } from "./layoutHarness.mjs";
import { mountWatchedTaskInbox, disposeWatchedTaskInbox } from "./watchedTaskInboxSeed.mjs";

// Seek real browser animations instead of relying on a frame arriving within a
// timing window on a busy machine. Only the position of the heading matters.
async function interruptGroup(button) {
  const list = document.querySelector("#inbox-list");
  const position = () => button.getBoundingClientRect().top;
  const effects = () => list.getAnimations({ subtree: true }).filter(a => {
    const timing = a.effect.getComputedTiming();
    return timing.duration > 1 && Number.isFinite(timing.endTime);
  });
  const seekHalf = () => {
    for (const effect of effects()) {
      effect.pause();
      effect.currentTime = effect.effect.getComputedTiming().duration / 2;
    }
  };
  button.focus({ preventScroll: true });
  const start = position();
  button.click();
  seekHalf();
  const halfway = position();
  button.click();
  const reversed = position();
  return { start, halfway, reversed, expanded: button.getAttribute("aria-expanded"),
    focused: document.activeElement === button };
}

it("reverses an inbox group in place and settles when reduced motion turns on", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWatchedTaskInbox(page, basePath);
    await page.evaluate(() => window.__layoutModules.inbox.setInboxView("inbox"));
    const group = page.locator("#inbox-list").getByRole("button", { name: /^Idle/i });
    await group.waitFor({ state: "visible" });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const move = await group.evaluate(interruptGroup);
    expect(move.focused).toBe(true);
    expect(move.expanded).toBe("false");
    expect(move.halfway).toBeLessThan(move.start - 1);
    expect(Math.abs(move.reversed - move.halfway)).toBeLessThan(2);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const settled = await group.boundingBox();
    expect(Math.abs(settled.y - move.start)).toBeLessThan(1);
    await disposeWatchedTaskInbox(page);
  }, { width: 1720, height: 900 });
}, 45000);
