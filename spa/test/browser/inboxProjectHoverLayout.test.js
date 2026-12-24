import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountStatusDotInbox } from "./inboxStatusDotSeed.mjs";

async function headLayout(head) {
  return head.evaluate((element) => {
    const box = (node) => {
      if (!node) return null;
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    };
    const name = element.querySelector(".inbox-project-name");
    return {
      box: box(element), background: getComputedStyle(element).backgroundColor, paint: getComputedStyle(element).backgroundImage,
      name: box(name), nameBackground: getComputedStyle(name).backgroundColor,
      dot: box(element.querySelector(":scope > .inbox-status-dot")),
      controls: [...element.querySelectorAll(".inbox-fold, .inbox-project-create, .inbox-project-hide")].map(box),
      device: box(element.querySelector(":scope > .chat-head-device")),
      actionsOpacity: getComputedStyle(element.querySelector(".inbox-project-actions")).opacity,
    };
  });
}

for (const { label, width, height } of [
  { label: "desktop", width: 1280, height: 800 },
  { label: "mobile", width: 390, height: 760 },
]) {
  for (const theme of ["light", "dark"]) {
    it(`fills the whole project head on hover on ${label} in ${theme}`, async () => {
      await withLayoutPage(async ({ page, basePath }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await mountStatusDotInbox(page, basePath, { grouped: true });
        await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
        const block = page.locator(".inbox-project");
        const head = block.locator(".inbox-project-head");
        const name = head.locator(".inbox-project-name");
        const row = block.locator(".inbox-entry").first();
        const quietRow = block.locator(".inbox-quiet");
        for (const active of [false, true]) {
          await block.evaluate((element, active) => { element.classList.toggle("active", active); }, active);
          await row.evaluate((element, active) => { element.classList.toggle("active", active); }, active);
          await page.mouse.move(width - 1, height - 1);
          await page.waitForFunction(() => getComputedStyle(document.querySelector(".inbox-project-actions")).opacity === "0");
          const before = await headLayout(head);
          expect(before.device.x).toBeGreaterThan(before.name.x + before.name.width - 1);
          expect(before.device.width).toBeGreaterThan(20);
          expect(before.dot).toBeNull();
          await row.hover();
          await row.evaluate((element) => {
            for (const animation of element.getAnimations({ subtree: true })) if (animation instanceof CSSTransition) animation.finish();
          });
          const rowFill = await row.evaluate((element) => {
            const { left, right } = element.getBoundingClientRect();
            return { left, right, background: getComputedStyle(element).backgroundColor, paint: getComputedStyle(element).backgroundImage };
          });
          expect(rowFill.paint).toContain("linear-gradient");
          const quietHeight = (await quietRow.boundingBox()).height;
          for (const target of ["name", "left gutter", "right gutter"]) {
            if (target === "name") await name.hover();
            else await page.mouse.move(target === "left gutter" ? rowFill.left + 1 : rowFill.right - 1,
              before.box.y + before.box.height / 2);
            await head.evaluate((element) => Promise.all(element.getAnimations({ subtree: true })
              .map((animation) => animation.finished)));
            const hovered = await headLayout(head);
            const state = `${active ? "active" : "inactive"}, ${target}`;
            await captureLayout(page, `inbox-project-hover-${label}-${theme}-${active ? "active" : "inactive"}-${target.replaceAll(" ", "-")}.png`);
            expect.soft(await head.evaluate((element) => element.matches(":hover")), state).toBe(true);
            expect.soft(hovered.background, state).toBe("rgba(0, 0, 0, 0)");
            expect.soft(hovered.paint, state).toContain("linear-gradient");
            expect.soft(hovered.box.x, state).toBe(rowFill.left);
            expect.soft(hovered.box.x + hovered.box.width, state).toBe(rowFill.right);
            expect.soft(hovered.box.height, state).toBeGreaterThanOrEqual(quietHeight);
            expect.soft(hovered.nameBackground, state).toBe("rgba(0, 0, 0, 0)");
            expect.soft(hovered.name, state).toEqual(before.name);
            expect.soft(hovered.dot, state).toEqual(before.dot);
            expect.soft(hovered.controls, state).toEqual(before.controls);
          }
          await name.hover();
          await page.waitForFunction(() => getComputedStyle(document.querySelector(".inbox-project-actions")).opacity === "1");
          const hovered = await headLayout(head);
          expect(hovered.device).toEqual(before.device);
          expect(hovered.actionsOpacity).toBe("1");
        }
        await page.mouse.move(width - 1, height - 1);
        await page.keyboard.press("Tab");
        await name.focus();
        expect(await name.evaluate((element) => element.tagName)).toBe("BUTTON");
        expect(await name.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
        expect(await name.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
        expect(await name.evaluate((element) => parseFloat(getComputedStyle(element).outlineWidth))).toBeGreaterThan(0);
      }, { width, height });
    }, 60_000);
  }
}
