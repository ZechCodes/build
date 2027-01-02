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
    expect(await panel.getByText("The daily check sends the Project Builder a report.", { exact: false }).isVisible()).toBe(true);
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

it.each(widths)("keeps manual Suspend available with the workspace opted out at %i px", async width => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<div id="scrim"><div id="sheet"></div></div>', { basePath });
    await loadBrowserModules(page, {
      sheet: "src/sheets/workspaceSettings.js", support: "src/core/workspaceSizeSupport.js",
    }, basePath);
    await page.evaluate(async () => {
      const { sheet, support } = window.__layoutModules;
      const deviceId = "fixture-quiet";
      const workspace = {
        id: "fixture-workspace", workspace_id: "fixture-workspace", workspaceKey: `${deviceId}/fixture-workspace`,
        project_id: "fixture-project", name: "Workspace fixtures", status: "ready", auto_suspend: true, directories: [],
      };
      await support.rememberWorkspaceSizeSupport(deviceId, { workspaces: { suspends: true, setAutoSuspend: true } });
      window.__preferenceCalls = [];
      const catalog = {
        default_provider: "claude_adk",
        providers: [{ id: "claude_adk", label: "Claude Code", models: [{ id: "claude-sonnet-4-6", label: "Sonnet" }] }],
      };
      sheet.openWorkspaceSettings(workspace, {
        deviceId, catalog,
        callRpc: async (method, params) => {
          if (method === "workspace.get") return workspace;
          if (method === "workspace.set_auto_suspend") {
            window.__preferenceCalls.push(params);
            return { ...workspace, auto_suspend: params.enabled };
          }
          if (method === "project.list") return { projects: [] };
          return {};
        },
      });
    });

    const suspension = page.locator("[data-suspension-controls]");
    const preference = suspension.getByLabel("Suspend automatically when quiet");
    const manual = suspension.getByRole("button", { name: "Suspend" });
    await expect.poll(() => preference.isChecked()).toBe(true);
    await suspension.scrollIntoViewIfNeeded();
    const bounds = await preference.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await preference.uncheck();
    await expect.poll(() => page.evaluate(() => window.__preferenceCalls)).toEqual([
      { workspace_id: "fixture-workspace", enabled: false },
    ]);
    await expect.poll(() => manual.isEnabled()).toBe(true);
    expect(await preference.isChecked()).toBe(false);
    await suspension.evaluate(async element => {
      const scrim = element.closest("#scrim");
      await new Promise(requestAnimationFrame);
      await Promise.all(scrim.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {})));
    });
    await captureLayout(page, `workspace-opt-out-${width}.png`);
  }, { width, height: 800 });
}, 30_000);
