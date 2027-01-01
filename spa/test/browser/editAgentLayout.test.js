import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountChatMenu, settled } from "./chatMenuSeed.mjs";

for (const [layout, width] of [["desktop", 1280], ["phone", 390]]) {
  it(`edits a running agent from the chat menu on ${layout}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountChatMenu(page, basePath, layout, { theme: "light", bigCounts: false, resetCapable: true });
      const rename = page.locator('[data-action="conversation:rename"]');
      expect(await rename.count()).toBe(0);
      await page.evaluate(() => window.__layoutModules.cache.writeCached({
        deviceId: "menu-device", entityId: "", kind: "device-method-support",
      }, { methods: ["inbox.pin", "agent.rename"] }));
      await rename.waitFor({ state: "attached", timeout: 4000 });
      await page.locator("[data-inbox-pin]:visible").first().waitFor({ timeout: 4000 });
      for (const theme of ["light", "dark"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await page.locator(".rail-surface-menu .caret").click();
        await rename.click();
        const dialog = page.getByRole("dialog", { name: "Edit agent" });
        const input = dialog.getByRole("textbox", { name: "Name" });
        await input.waitFor({ timeout: 4000 });
        await settled(page);
        expect(await input.inputValue()).toBe("Chat menu design");
        expect(await input.evaluate((node) => node === document.activeElement)).toBe(true);
        await captureLayout(page, `edit-agent-${layout}-${theme}.png`);
        await input.fill("");
        expect(await input.getAttribute("placeholder")).toBe("Automatic");
        await input.fill("Conversation design review");
        await input.press("Enter");
        await settled(page);
        expect(await input.getAttribute("aria-invalid")).toBe("true");
        expect(await input.inputValue()).toBe("Conversation design review");
        expect(await dialog.innerText()).toContain("Too long");
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        const rect = await dialog.boundingBox();
        expect(rect.x).toBeGreaterThanOrEqual(0);
        expect(rect.x + rect.width).toBeLessThanOrEqual(width);
        await captureLayout(page, `edit-agent-${layout}-${theme}-error.png`);
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached", timeout: 4000 });
      }
    }, { width, height: 844 });
  }, 30000);
}
