// Before and after pictures for #639 and #647. Run from spa/ with CAPTURE_PHASE=before|after and CAPTURE_DIR.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountQuietInbox, projectNamed, QUIET_VIEWPORTS, quietInboxModules, rowNamed } from "./quietInboxSeed.mjs";

const phase = process.env.CAPTURE_PHASE || "after";
const directory = process.env.CAPTURE_DIR || "/tmp/quiet-inbox";
await mkdir(directory, { recursive: true });

/** Hover with a mouse, hold with a finger. */
async function reveal(page, target, hasTouch) {
  if (!hasTouch) return target.hover();
  const { x, y, height } = await target.boundingBox();
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x + 60, y: y + height / 2 }] });
  await page.waitForTimeout(700);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

const AFTER = {
  confirm: async (page) => { await page.locator('[data-actions-shown] [data-row-action="done"]').click(); },
};

const session = await openLayoutSession({ moduleGroups: [Object.values(quietInboxModules)] });
try {
  for (const viewport of QUIET_VIEWPORTS) {
    for (const theme of ["light", "dark"]) {
      await session.withPage(async ({ page, basePath }) => {
        const { label, hasTouch } = viewport;
        const shoot = async (name) => {
          const { width, height } = await page.locator("#inbox-rail").boundingBox();
          await page.screenshot({ path: join(directory, `${phase}-${label}-${theme}-${name}.png`),
            clip: { x: 0, y: 0, width: Math.min(viewport.width, width + 60), height: Math.min(height, viewport.height) } });
        };
        await mountQuietInbox(page, basePath, { ...viewport, theme });
        await shoot("expanded");
        for (const name of ["Finance", "Home media", "Notes"]) await projectNamed(page, name).locator(".conversation-heading").click();
        await page.mouse.move(0, 0);
        await shoot("collapsed");
        await projectNamed(page, "Finance").locator(".conversation-heading").click();
        for (const [name, target] of [["agent", rowNamed(page, "Quieter Inbox rows")], ["task", rowNamed(page, "Admin financial dashboard")],
          ["project", projectNamed(page, "Build").locator(".conversation-heading")]]) {
          await reveal(page, target, hasTouch);
          await shoot(`${name}-shown`);
          if (phase === "after" && name === "agent") {
            await page.locator('[data-actions-shown] [data-row-action="notifications"]').click();
            await page.locator(".inbox-row-menu").waitFor();
            await shoot("levels");
            await page.keyboard.press("Escape");
            await page.keyboard.press("Escape");
          }
          if (phase === "after" && name === "task") {
            await AFTER.confirm(page);
            await shoot("confirmation");
            await page.keyboard.press("Escape");
          }
        }
      }, { ...viewport, deviceScaleFactor: 2 });
    }
  }
} finally {
  await session.close();
}
