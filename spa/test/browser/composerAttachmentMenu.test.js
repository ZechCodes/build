import { expect, it } from "vitest";
import { mountComposer } from "./composerSurfaceHarness.mjs";
import { withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const DRAFT = "Keep the draft while attaching";

async function holdPointerOn(page, target) {
  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  return point;
}

for (const surface of ["task comment", "new task", "agent thread"]) {
  it(`${surface} keeps the attachment menu open through a mouse press and activates each option once`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountComposer(page, basePath, surface);
      const composer = page.locator("#composer-host .composer");
      if (surface === "task comment") {
        expect(await composer.evaluate((node) => !!node.closest("[data-task-comment-bar]"))).toBe(true);
      }
      const field = composer.locator("textarea");
      const trigger = composer.locator(".composer-attach .caret");
      const menu = composer.locator(".composer-attach .splitmenu");
      const modal = page.locator(".modal-secret");
      const pickers = [];
      page.on("filechooser", (chooser) => pickers.push(chooser));
      await field.fill(DRAFT);
      const original = await field.elementHandle();
      const originalComposer = await composer.elementHandle();
      const checkDraft = async () => expect(await original.evaluate((node, originalComposer) => ({
        sameComposer: node.closest(".composer") === originalComposer && originalComposer.isConnected,
        sameField: document.getElementById(node.id) === node,
        value: node.value,
      }), originalComposer)).toEqual({ sameComposer: true, sameField: true, value: DRAFT });

      async function checkChoice(action, fileCount) {
        await menu.waitFor({ state: "hidden" });
        expect(await trigger.getAttribute("aria-expanded")).toBe("false");
        await expect.poll(() => pickers.length).toBe(fileCount);
        if (action === "secret") {
          await modal.waitFor({ state: "visible" });
          expect(await modal.count()).toBe(1);
          await modal.locator("[data-secret-cancel]").click();
          await modal.waitFor({ state: "detached" });
        } else {
          expect(await modal.count()).toBe(0);
        }
        await checkDraft();
      }

      for (const [action, fileCount] of [["files", 1], ["secret", 1]]) {
        await trigger.click();
        await checkDraft();
        const option = menu.locator(`[data-action="${action}"]`);
        await option.waitFor();
        const heldOption = await option.elementHandle();
        const point = await holdPointerOn(page, option);
        try {
          expect(await trigger.getAttribute("aria-expanded"), `after mouse down on ${action}`).toBe("true");
          expect(await heldOption.isVisible(), `${action} stays visible while the mouse is pressed`).toBe(true);
          const underPointer = await heldOption.evaluate((node, { x, y }) => node.contains(document.elementFromPoint(x, y)), point);
          expect(underPointer, `${action} stays under the pointer while the mouse is pressed`).toBe(true);
          expect(pickers).toHaveLength(action === "files" ? 0 : 1);
          expect(await modal.count()).toBe(0);
        } finally {
          await page.mouse.up();
        }
        await checkChoice(action, fileCount);
      }

      await trigger.click();
      await holdPointerOn(page, page.locator("#outside"));
      try {
        await menu.waitFor({ state: "hidden" });
      } finally {
        await page.mouse.up();
      }
      await trigger.press("ArrowDown");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      expect(await trigger.evaluate((node) => document.activeElement === node)).toBe(true);
      await checkDraft();

      await trigger.press("ArrowDown");
      await page.keyboard.press("Enter");
      await checkChoice("files", 2);
      await trigger.press("ArrowUp");
      await page.keyboard.press("Space");
      await checkChoice("secret", 2);
    }, { width: surface === "task comment" ? 390 : 1440, height: 900, plugins: [deviceShim] });
  }, 25_000);
}

it("shuts a file's popover on a second press of its tile", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountComposer(page, basePath, "agent thread");
    // Where a chat keeps its composer, so the popover opens above the tile.
    await page.addStyleTag({ content: "#composer-host { position:fixed; inset:auto 0 0; height:auto; }" });
    const picking = page.waitForEvent("filechooser");
    await page.locator(".composer-attach .caret").click();
    await page.locator('.composer-attach [data-action="files"]').click();
    await (await picking).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
    const tile = page.locator(".composer-chip");
    const popover = page.locator(".composer-file-popover:not([inert])");
    await tile.click();
    await popover.waitFor();
    await tile.click();
    expect(await popover.count()).toBe(0);
    expect(await tile.getAttribute("aria-expanded")).toBe("false");
  }, { width: 390, height: 720, plugins: [deviceShim] });
}, 25_000);
