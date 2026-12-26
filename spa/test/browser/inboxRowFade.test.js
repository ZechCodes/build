// Seek the actual CSS transitions within one browser task, so even a busy
// machine samples the fade before its short duration has elapsed.
import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountQuietInbox, projectNamed, quietInboxModules, QUIET_VIEWPORTS, rowNamed } from "./quietInboxSeed.mjs";

const desktop = QUIET_VIEWPORTS.find(({ hasTouch }) => !hasTouch);
let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(quietInboxModules)] }); }, 60_000);
afterAll(() => session?.close());

const sample = (host) => host.evaluate((row) => {
  const strip = row.querySelector(":scope > .row-actions");
  const main = row.querySelector(":scope > button");
  const opacity = () => Number(getComputedStyle(strip).opacity);
  function move(target, type) {
    const start = opacity();
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", clientX: 60, clientY: 12 }));
    const fade = strip.getAnimations().find((animation) => animation.transitionProperty === "opacity");
    const duration = fade?.effect.getTiming().duration || 0;
    if (fade) fade.currentTime = duration / 2;
    const middle = opacity();
    const { x, y, width, height } = strip.querySelector("button").getBoundingClientRect();
    const clickable = strip.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    fade?.finish();
    return { start, middle, end: opacity(), duration, clickable };
  }
  return [move(main, "pointerover"), move(main.closest(".inbox-scroll"), "pointerleave")];
});

it.each(["no-preference", "reduce"])("fades a row and the project action strip both ways with motion set to %s", async (reducedMotion) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountQuietInbox(page, basePath, desktop);
    await page.emulateMedia({ reducedMotion });
    for (const host of [rowNamed(page, "Admin financial dashboard"), projectNamed(page, "Build")]) {
      const [enter, leave] = await sample(host);
      expect(enter).toMatchObject({ start: 0, end: 1, clickable: true });
      expect(leave).toMatchObject({ start: 1, end: 0, clickable: false });
      for (const frame of [enter, leave]) {
        if (reducedMotion === "reduce") {
          expect(frame.duration).toBe(0);
          expect(frame.middle).toBe(frame.end);
        } else {
          expect(frame.duration).toBeLessThanOrEqual(120);
          expect(frame.middle).toBeGreaterThan(0);
          expect(frame.middle).toBeLessThan(1);
        }
      }
    }
  }, desktop);
}, 60_000);
