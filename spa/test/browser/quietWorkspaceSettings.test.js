import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession();
const widths = [1280, 390];

it.each(widths)("paints and saves machine-wide quiet workspace settings at %i px", async width => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main id="settings" style="max-width:640px;margin:16px auto;padding:0 12px"></main>', { basePath });
    await loadBrowserModules(page, {
      panels: "src/views/devicePanels.js", cache: "src/core/localCache.js", records: "src/core/settingsRecords.js",
    }, basePath);
    await page.evaluate(async () => {
      const { panels, cache, records } = window.__layoutModules;
      const device = { id: "fixture-quiet", name: "Test machine" };
      const bridgeHost = document.querySelector("#settings");
      let settings = {
        workspace_idle_secs: 86_400,
        workspace_prune: false,
        workspace_auto_suspend: true,
        workspace_idle_digest_at: "09:00",
      };
      await cache.writeCached(records.deviceSettingsAddress(device.id), settings);
      bridgeHost.innerHTML = panels.devicePanelHostsHtml();
      for (const host of bridgeHost.children) host.hidden = host.dataset.settingsCategory !== "workspaces";
      window.__quietSaves = [];
      window.__finishQuietRead = null;
      const waiting = new Promise(resolve => { window.__finishQuietRead = resolve; });
      const callRpc = async (method, patch) => {
        if (method === "settings.get") {
          await waiting;
          return settings;
        }
        if (method === "settings.set") {
          window.__quietSaves.push(patch);
          settings = { ...settings, ...patch };
          return settings;
        }
        return {};
      };
      panels.standUpDevicePanels({ bridgeHost, device, callRpc });
    });

    const panel = page.locator('[data-settings-category="workspaces"]');
    const automatic = panel.getByLabel("Suspend quiet workspaces automatically");
    const time = panel.getByLabel("Daily check time");
    const quietAfter = panel.getByLabel("Quiet after");
    await expect.poll(() => quietAfter.inputValue()).toBe("24");
    expect(await automatic.isChecked()).toBe(true);
    expect(await time.inputValue()).toBe("09:00");
    expect(await panel.getByText("This machine’s local time.").isVisible()).toBe(true);
    for (const control of [automatic, time, quietAfter]) {
      const bounds = await control.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    }
    await captureLayout(page, `quiet-workspaces-settings-${width}.png`);

    await page.evaluate(() => window.__finishQuietRead());
    await automatic.uncheck();
    await expect.poll(() => page.evaluate(() => window.__quietSaves.length)).toBe(1);
    await time.fill("17:30");
    await time.blur();
    await expect.poll(() => page.evaluate(() => window.__quietSaves)).toEqual([
      { workspace_auto_suspend: false },
      { workspace_idle_digest_at: "17:30" },
    ]);
    expect(await automatic.isChecked()).toBe(false);
    expect(await time.inputValue()).toBe("17:30");
  }, { width, height: 800 });
}, 30_000);
