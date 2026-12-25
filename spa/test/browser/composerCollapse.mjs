// Lets a mounted composer's collapse delay pass without waiting it out. The
// page's clock is installed before the page is mounted, so its timer is the
// clock's; it runs at its own pace until it is moved.
import { COLLAPSE_DELAY_MS } from "../../src/core/composerExpansion.js";
import { settled } from "./chatMenuSeed.mjs";

export const installClock = (page) => page.clock.install();

/** Move the page past the delay, or by `ms`, and let the box's motion end. */
export async function passCollapseDelay(page, ms = COLLAPSE_DELAY_MS) {
  await page.clock.fastForward(ms);
  await settled(page);
}
