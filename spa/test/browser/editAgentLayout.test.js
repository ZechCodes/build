import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountChatMenu, settled } from "./chatMenuSeed.mjs";

const reachable = (button) => button.evaluate(node => {
  const { left, right, top, bottom } = node.getBoundingClientRect();
  return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight &&
    node.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
});

for (const [layout, width] of [["desktop", 1280], ["phone", 390], ["small", 320]]) {
  it(`edits a running agent from the chat menu on ${layout}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountChatMenu(page, basePath, layout, { theme: "light", bigCounts: false, resetCapable: true });
      await page.evaluate(() => window.__layoutModules.cache.writeCached({
        deviceId: "menu-device", entityId: "", kind: "identity-icons",
      }, { supported: true, icons: [] }));
      const rename = page.locator('[data-action="conversation:rename"]');
      expect(await rename.count()).toBe(0);
      await page.evaluate(() => window.__layoutModules.cache.writeCached({
        deviceId: "menu-device", entityId: "", kind: "device-method-support",
      }, { methods: ["inbox.pin", "agent.rename"] }));
      await rename.waitFor({ state: "attached", timeout: 4000 });
      const pin = page.locator("[data-inbox-pin]:visible").first();
      const menu = page.locator(".rail-surface-menu .caret");
      await pin.waitFor({ timeout: 4000 });
      for (const theme of ["light", "dark"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        // Check the final hit targets after the header and theme transitions.
        await settled(page);
        expect(await reachable(pin)).toBe(true);
        expect(await reachable(menu)).toBe(true);
        await menu.click();
        await settled(page);
        expect(await reachable(rename)).toBe(true);
        await captureLayout(page, `rename-menu-${layout}-${theme}.png`);
        await rename.click();
        const dialog = page.getByRole("dialog", { name: "Edit agent" });
        const input = dialog.getByRole("textbox", { name: "Name" });
        await input.waitFor({ timeout: 4000 });
        await settled(page);
        expect(await input.inputValue()).toBe("Chat menu design");
        expect(await input.evaluate((node) => node === document.activeElement)).toBe(true);
        await captureLayout(page, `edit-agent-${layout}-${theme}.png`);
        const trigger = dialog.locator("[data-icon-menu] button[aria-haspopup=menu]");
        await trigger.click({ timeout: 2000 });
        await settled(page);
        const option = page.getByRole("menuitemradio", { name: "Project icon" });
        expect(await reachable(option)).toBe(true);
        await captureLayout(page, `agent-icons-${width}-${theme}.png`);
        await option.click();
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
