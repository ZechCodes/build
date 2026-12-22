import { expect, it } from "vitest";
import { useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, openFlowOverview, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

const session = await useLayoutSession([deviceShim, flowTerminalShim],
  chatOverviewModuleGroups(projectFlowModules).map(Object.values));
const settings = "#/device/flow-device/project/p/settings";
const origin = "#/device/flow-device/project/p/changes?source=docs&agent=project%2Dsibling&anchor=kept";
const address = { deviceId: "flow-device", entityId: "p", kind: "project-settings" };

async function seedSettings(page, basePath, hash) {
  await mountProjectFlow(page, basePath);
  return page.evaluate(async ({ address, hash }) => {
    const { app, cache } = window.__layoutModules;
    for (const [deviceId, name] of [["flow-device", "Cached Build"], ["other-device", "Cached sibling"]]) {
      await cache.writeCached({ ...address, deviceId }, { project_id: "p", name, environment_id: "env" });
      await cache.writeCached({ deviceId, entityId: "", kind: "environments" }, [{ environment_id: "env", name: `${name} environment` }]);
      await cache.writeCached({ deviceId, entityId: "", kind: "environment-support" }, { projectRename: deviceId === "flow-device" });
    }
    const call = window.__flowCall;
    window.__flowCall = (...args) => {
      if (args[1] !== "project.list") return call(...args);
      window.__settingsRefreshes ??= [];
      return new Promise(resolve => window.__settingsRefreshes.push({ deviceId: args[0], resolve }));
    };
    history.replaceState(null, "", hash);
    app.App.gated = false;
    app.initRouter();
    app.render();
    const content = document.querySelector("[data-settings-content]");
    const sourcesHost = content?.querySelector("[data-settings-sources]");
    window.__settingsSourcesAtFirstPaint = sourcesHost;
    return { text: content?.textContent, hasSourcesHost: Boolean(sourcesHost) };
  }, { address, hash });
}

it("paints cached General under a held refresh and retains the live input, scroll and overlay through cache writes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    expect((await seedSettings(page, basePath, settings)).text).toBe("");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route.tab)).toBe("settings");
    const input = page.getByLabel("Project name");
    expect(await input.inputValue()).toBe("Cached Build");
    expect(await page.getByText("Cached Build environment", { exact: true }).isVisible()).toBe(true);
    expect(await page.getByRole("region", { name: "Project details" }).getByText("Fixture computer", { exact: true }).isVisible()).toBe(true);
    await page.waitForFunction(() => window.__settingsRefreshes?.some(call => call.deviceId === "flow-device"));
    await input.fill("Locally edited name");
    await input.evaluate(node => {
      node.setSelectionRange(1, 7, "backward");
      const scroller = document.querySelector("[data-settings-detail]");
      scroller.style.height = "100px";
      scroller.style.overflow = "auto";
      const body = document.querySelector("[data-settings-content]");
      body.style.minHeight = "450px";
      scroller.scrollTop = 30;
      const overlay = document.querySelector("[data-settings-overlay]");
      const dialog = overlay.appendChild(document.createElement("dialog"));
      window.__liveSettings = { node, scroller, scrollTop: scroller.scrollTop, overlay, dialog };
    });
    await page.evaluate(async (address) => {
      await window.__layoutModules.cache.writeCached(address, { project_id: "p", name: "Renamed elsewhere", environment_id: "env", archived_at: "2026-11-30" });
    }, address);
    await page.getByText("Archived", { exact: true }).waitFor();
    expect(await page.getByText("The saved name changed while you were editing.").isVisible()).toBe(true);
    expect(await input.evaluate(node => {
      const held = window.__liveSettings;
      return {
        same: node === held.node, focused: document.activeElement === node, value: node.value,
        selection: [node.selectionStart, node.selectionEnd, node.selectionDirection],
        scroll: held.scroller.scrollTop, previousScroll: held.scrollTop,
        sameDialog: held.dialog.parentElement === held.overlay && !node.closest("[data-settings-frame]").contains(held.overlay),
      };
    })).toEqual({ same: true, focused: true, value: "Locally edited name", selection: [1, 7, "backward"], scroll: 30, previousScroll: 30, sameDialog: true });

    await page.evaluate(() => window.__layoutModules.app.go({
      name: "project", deviceId: "other-device", projectId: "p", tab: "settings", section: "general",
    }));
    expect(await page.getByLabel("Project name").inputValue()).toBe("Cached sibling");
    expect(await page.getByLabel("Project name").getAttribute("readonly")).not.toBeNull();
    expect(await page.getByRole("region", { name: "Project details" }).getByText("Other fixture", { exact: true }).isVisible()).toBe(true);
    await page.evaluate(() => {
      window.__settingsRefreshes.find(call => call.deviceId === "flow-device").resolve({
        projects: [{ project_id: "p", name: "Late reply" }],
      });
    });
    expect(await page.evaluate(async address => {
      const { cache } = window.__layoutModules;
      return (await cache.readCached(address)).value.name;
    }, address)).toBe("Renamed elsewhere");
  }, { width: 1280, height: 800 });
}, 30_000);

it("shows the empty settings message only after the project cache read misses", async () => {
  await session.withPage(async ({ page, basePath }) => {
    expect((await seedSettings(page, basePath, "#/device/flow-device/project/unlisted/settings/general")).text).toBe("");
    await page.getByText("No saved project settings yet.").waitFor();
    await page.waitForFunction(() => window.__settingsRefreshes?.some(call => call.deviceId === "flow-device"));
  });
}, 30_000);

it("mounts Sources on the first paint before any project record is available", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const firstPaint = await seedSettings(page, basePath, "#/device/flow-device/project/unlisted/settings/sources");
    expect(firstPaint).toEqual({ text: "", hasSourcesHost: true });
    await page.getByRole("heading", { name: "Sources", level: 1 }).waitFor();
    const sources = page.locator("[data-settings-sources]");
    await sources.getByText("No saved project settings yet.").waitFor();
    await page.waitForFunction(() => window.__settingsRefreshes?.some(call => call.deviceId === "flow-device"));
    await page.evaluate(() => {
      const folder = { id: "docs", name: "Docs", path: "/fixture/docs", is_git: false };
      window.__settingsRefreshes.find(call => call.deviceId === "flow-device").resolve({
        projects: [{ project_id: "unlisted", name: "Refreshed project", sources: [folder], added_sources: [folder] }],
      });
    });
    const label = sources.getByLabel("Label", { exact: true });
    await label.waitFor();
    expect(await label.inputValue()).toBe("Docs");
    expect(await sources.evaluate(node => node === window.__settingsSourcesAtFirstPaint)).toBe(true);
  });
}, 30_000);

/** Focus is back on the trigger, or, where the caller's chat comes back
 *  filling the phone over it (#1720), in that chat: never on the body. */
async function expectFocusUncovered(page, trigger) {
  await expect.poll(() => page.evaluate(selector => {
    const active = document.activeElement;
    return document.body.hasAttribute("data-panel-fills") ? Boolean(document.querySelector("#side-panel")?.contains(active))
      : Boolean(active?.matches(selector));
  }, trigger)).toBe(true);
}

it("opens a narrow section index, focuses detail, and returns to the exact caller and trigger", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await seedSettings(page, basePath, origin);
    await page.evaluate(hash => {
      document.querySelector("#toolbar").insertAdjacentHTML("beforeend", `<a id="settings-trigger" href="${hash}">Open project settings</a>`);
    }, settings);
    const trigger = page.getByRole("link", { name: "Open project settings" });
    // The caller's chat fills the phone over the toolbar (#1720): put it away first.
    await clearFlowPage(page);
    await trigger.focus();
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route.tab)).toBe("settings");
    const sectionList = page.getByRole("navigation", { name: "Settings sections" });
    const general = sectionList.getByRole("link", { name: "General" });
    expect(await general.isVisible()).toBe(true);
    expect(await page.getByLabel("Project name").isVisible()).toBe(false);
    await general.focus();
    await page.keyboard.press("Enter");
    const heading = page.getByRole("heading", { name: "General", level: 1 });
    await heading.waitFor();
    expect(await heading.evaluate(node => node === document.activeElement)).toBe(true);
    expect(await sectionList.isVisible()).toBe(false);
    await page.getByRole("link", { name: "Settings sections", exact: true }).click();
    await general.waitFor();
    expect(await general.evaluate(node => node === document.activeElement)).toBe(true);
    await page.getByRole("navigation", { name: "Project breadcrumb" }).getByRole("link", { name: "Cached Build" }).click();
    await page.waitForFunction(hash => location.hash === hash, origin);
    await expectFocusUncovered(page, "#settings-trigger");
  }, { width: 390, height: 700 });
}, 30_000);

it("opens a direct narrow section and gives it a project breadcrumb and an index return", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await seedSettings(page, basePath, `${settings}/sources`);
    expect(await page.evaluate(() => window.__layoutModules.app.App.route.section)).toBe("sources");
    expect(await page.getByRole("heading", { name: "Sources", level: 1 }).isVisible()).toBe(true);
    const project = page.getByRole("navigation", { name: "Project breadcrumb" }).getByRole("link", { name: "Cached Build" });
    await expect.poll(() => project.getAttribute("href")).toBe("#/device/flow-device/project/p/changes?source=code");
    await page.getByRole("link", { name: "Settings sections", exact: true }).click();
    await page.getByRole("navigation", { name: "Settings sections" }).waitFor();
    await page.evaluate(hash => { location.hash = `${hash}/unknown`; }, settings);
    await page.getByRole("heading", { name: "General", level: 1 }).waitFor();
    expect(await page.evaluate(() => location.hash)).toBe(`${settings}/general`);
  }, { width: 390, height: 700 });
}, 30_000);

it("saves the canonical project name on the routed device and restores focus from its environment sheet", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await seedSettings(page, basePath, `${settings}/general`);
    await page.evaluate(async () => {
      const call = window.__flowCall;
      window.__flowCall = async (deviceId, method, params) => {
        if (method === "session.hello") {
          const greeting = await call(deviceId, method, params);
          return { ...greeting, capabilities: [...greeting.capabilities, "projects.rename"] };
        }
        if (method === "project.rename") {
          window.__renameParams = { deviceId, ...params };
          return { project_id: params.project_id, name: params.name };
        }
        return call(deviceId, method, params);
      };
      await window.__flowGreet();
    });
    await page.getByLabel("Project name").fill("  Renamed Build  ");
    await page.getByRole("button", { name: "Save name" }).click();
    const breadcrumb = page.getByRole("navigation", { name: "Project breadcrumb" });
    await breadcrumb.getByRole("link", { name: "Renamed Build" }).waitFor();
    expect(await page.getByLabel("Project name").inputValue()).toBe("Renamed Build");
    expect(await page.evaluate(() => window.__renameParams)).toEqual({
      deviceId: "flow-device", project_id: "p", name: "Renamed Build",
    });
    const environment = page.getByRole("button", { name: "Cached Build environment" });
    await environment.click();
    await page.getByRole("heading", { name: "Environment settings" }).waitFor();
    await page.locator("#esclose").click();
    await page.waitForFunction(() => document.activeElement?.hasAttribute("data-settings-environment"));
    expect(await page.evaluate(() => location.hash)).toBe(`${settings}/general`);
  });
}, 30_000);

it("returns with browser Back to an anchored project task in the same project shell", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const task = "#/device/flow-device/project/p/tasks/task-7/c/comment-2";
    await seedSettings(page, basePath, task);
    await page.evaluate(hash => {
      window.__settingsShell = document.querySelector("#rail-panel");
      document.querySelector("#toolbar").insertAdjacentHTML("beforeend", `<a id="settings-trigger" href="${hash}/general">Open project settings</a>`);
    }, settings);
    await page.getByRole("link", { name: "Open project settings" }).click();
    await page.getByRole("heading", { name: "General", level: 1 }).waitFor();
    expect(await page.evaluate(() => window.__settingsShell !== null && window.__settingsShell === document.querySelector("#rail-panel"))).toBe(true);
    await page.goBack();
    await page.waitForFunction(() => document.activeElement?.id === "settings-trigger");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toMatchObject({
      name: "trackerTask", taskId: "task-7", commentId: "comment-2", deviceId: "flow-device",
    });
    expect(await page.evaluate(() => location.hash)).toBe(task);
  });
}, 30_000);

it.each([
  { width: 1280, caller: origin },
  { width: 390, caller: "#/device/flow-device/project/p/tasks/task-7/c/comment-2?agent=project-sibling" },
])("opens routed settings from the project cog at $width px and returns to the exact caller", async ({ width, caller }) => {
  await session.withPage(async ({ page, basePath }) => {
    await seedSettings(page, basePath, caller);
    const composer = page.locator(".thread-composer textarea");
    await composer.waitFor();
    if (width === 1280) {
      await composer.fill("A chat draft about Docs");
      await composer.evaluate(node => { window.__settingsComposer = node; });
    }
    await page.evaluate(() => {
      window.__settingsRail = document.querySelector("#rail-panel");
    });
    const cog = page.getByRole("button", { name: "Project settings", exact: true });
    if (width < 760) {
      // The task link explicitly selects the worker, so put its floating
      // panel away before tapping the project controls underneath it.
      await clearFlowPage(page);
      await cog.tap();
    } else {
      await cog.focus();
      await page.keyboard.press("Enter");
    }
    expect(await page.evaluate(() => location.hash)).toBe(settings);
    expect(await page.locator("#scrim").evaluate(node => node.classList.contains("show"))).toBe(false);
    await page.getByRole("navigation", { name: "Project breadcrumb" }).getByRole("link", { name: "Cached Build" }).waitFor();
    expect(await page.evaluate(() => window.__settingsRail !== null && window.__settingsRail === document.querySelector("#rail-panel"))).toBe(true);

    await page.goBack();
    await page.waitForFunction(hash => location.hash === hash, caller);
    await expectFocusUncovered(page, '[data-rail-settings]');
    if (width === 1280) {
      expect(await composer.evaluate(node => node === window.__settingsComposer)).toBe(true);
      expect(await composer.inputValue()).toBe("A chat draft about Docs");
      expect(await page.locator('[data-directory="docs"]').getAttribute("aria-selected")).toBe("true");
    }
  }, { width, height: 800, hasTouch: width < 760 });
}, 30_000);

const callerOrigins = [
  { name: "Device Projects", hash: "#/device/flow-device/settings", row: "#projlist a.projsettings", overlays: 1, close: "[data-settings-close]" },
  { name: "Account Environments", hash: "#/account/environments", row: '[data-environments-device="flow-device"] [data-environment-project="p"]', overlays: 0, close: "[data-settings-return]" },
];
const background = "#/device/other-device/project/p/changes?source=docs";

async function openCallerPanel(page, basePath, hash) {
  await seedSettings(page, basePath, "#/device/other-device/project/p/changes?source=code");
  await page.locator('[data-directory="docs"]').click();
  await page.waitForFunction(hash => location.hash === hash, background);
  await page.evaluate(async hash => {
    const { app, cache, router } = window.__layoutModules;
    const call = window.__flowCall;
    window.__flowCall = (...args) => {
      if (args[1] === "settings.get") return { projects_dir: "/fixture" };
      return call(...args);
    };
    for (const device of app.App.devices) {
      const id = device.id;
      const project = (await cache.readCached({ deviceId: id, entityId: "p", kind: "project-settings" })).value;
      for (const kind of ["device-projects", "environment-settings-projects"]) {
        await cache.writeCached({ deviceId: id, entityId: "", kind }, [project]);
      }
      await cache.writeCached({ deviceId: id, entityId: "", kind: "environment-support" }, { list: true, projectRename: true });
    }
    app.App.devices = app.App.devices.map(device => ({ ...device, status: "online" }));
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    await app.go(router.routeFromHash(hash));
  }, hash);
}

it.each(callerOrigins.flatMap(caller => [1280, 390].map(width => ({ ...caller, width }))))(
  "opens the cached project from $name at $width px, retains its environment sheet, and restores the caller on Back",
  async ({ hash, row, width, overlays, close }) => {
    await session.withPage(async ({ page, basePath }) => {
      await openCallerPanel(page, basePath, hash);
      const trigger = page.locator(row);
      await trigger.click();
      await page.waitForFunction(hash => location.hash === hash, settings);
      const frame = page.locator("[data-settings-frame]");
      await frame.waitFor();
      expect(await page.locator(".settings-scrim").count()).toBe(0);
      expect(await page.locator("#scrim.show").count()).toBe(0);
      if (width < 760) await frame.getByRole("link", { name: "General" }).click();
      const name = frame.getByLabel("Project name");
      expect(await name.inputValue()).toBe("Cached Build");
      expect(await frame.getByText("Fixture computer", { exact: true }).isVisible()).toBe(true);
      await name.fill("Pending project name");
      await name.evaluate(node => { window.__entryName = node; });

      const environment = frame.getByRole("button", { name: "Cached Build environment" });
      await environment.click();
      await page.getByRole("heading", { name: "Environment settings" }).waitFor();
      await page.getByLabel("Environment name").evaluate(node => { window.__entryEnvironment = node; });
      const refreshes = await page.evaluate(() => window.__settingsRefreshes.length);
      await page.evaluate(async address => {
        const { cache } = window.__layoutModules;
        const project = (await cache.readCached(address)).value;
        await cache.writeCached(address, { ...project, name: "Updated cached project" });
        await cache.writeCached({ deviceId: address.deviceId, entityId: "", kind: "environments" }, [
          { environment_id: "env", name: "Updated environment" },
        ]);
      }, address);
      await page.getByLabel("Environment name").waitFor();
      await expect.poll(() => page.getByLabel("Environment name").inputValue()).toBe("Updated environment");
      expect(await page.getByLabel("Environment name").evaluate(node => node === window.__entryEnvironment)).toBe(true);
      await page.locator("#esclose").click();
      expect(await name.evaluate(node => node === window.__entryName && node.value)).toBe("Pending project name");
      expect(await page.evaluate(() => window.__settingsRefreshes.length)).toBe(refreshes);
      await page.getByRole("button", { name: "Updated environment" }).click();
      await page.getByRole("heading", { name: "Environment settings" }).waitFor();

      if (width < 760) {
        await page.goBack();
        await page.waitForFunction(hash => location.hash === hash, settings);
        expect(await page.locator("#scrim.show").count()).toBe(0);
      }
      await page.goBack();
      await page.waitForFunction(hash => location.hash === hash, hash);
      expect(await page.locator("#scrim.show").count()).toBe(0);
      expect(await page.locator(".settings-scrim").count()).toBe(overlays);
      await trigger.waitFor();
      await expect.poll(() => trigger.evaluate(node => node === document.activeElement)).toBe(true);
      await page.locator(close).click();
      await page.waitForFunction(hash => location.hash === hash, background);
      expect(await page.locator(".settings-scrim").count()).toBe(0);
      await page.locator('[data-directory="docs"]').waitFor();
      expect(await page.locator("[data-settings-frame]").count()).toBe(0);
    }, { width, height: 800, hasTouch: width < 760 });
  }, 30_000);

it("keeps the dismissed Agents overview put away when returning from settings at 900 px", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const caller = "#/device/flow-device/project/p/files?agent=project-pin";
    await seedSettings(page, basePath, caller);
    await page.locator(".thread-composer textarea").waitFor();
    await clearFlowPage(page);
    await page.getByRole("button", { name: "Project settings", exact: true }).click();
    await page.getByRole("heading", { name: "General", level: 1 }).waitFor();
    await openFlowOverview(page);
    await clearFlowPage(page);
    await page.locator("[data-settings-return]").click();
    await page.waitForFunction(() => window.__layoutModules.app.App.route.tab === "files");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route.agentView)).toBe("overview");
    expect(await page.evaluate(() => document.body.classList.contains("panel-open"))).toBe(false);
    // Put away, not lost: the toolbar's inbox button shows the same overview.
    await page.locator("#inbox-open").click();
    await page.locator(".rail-overview-list").waitFor();
  }, { width: 900, height: 800 });
}, 30_000);

it.each([1280, 390])("preserves a live Chromium composition through a settings refresh at %s px", async width => {
  await session.withPage(async ({ page, basePath }) => {
    await seedSettings(page, basePath, `${settings}/general`);
    const input = page.getByLabel("Project name");
    await input.fill("");
    await input.evaluate(node => {
      window.qualificationComposition = { node, ends: 0 };
      node.addEventListener("compositionend", () => { window.qualificationComposition.ends += 1; });
    });
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.imeSetComposition", { text: "編", selectionStart: 1, selectionEnd: 1 });
      expect(await input.inputValue()).toBe("編");
      await page.evaluate(address => window.__layoutModules.cache.writeCached(address, {
        project_id: "p", name: "Renamed elsewhere", environment_id: "env",
      }), address);
      await page.getByText("The saved name changed while you were editing.").waitFor();
      expect(await input.evaluate(node => ({
        same: node === window.qualificationComposition.node,
        focused: node === document.activeElement,
        value: node.value,
        ends: window.qualificationComposition.ends,
      }))).toEqual({ same: true, focused: true, value: "編", ends: 0 });

      await cdp.send("Input.insertText", { text: "編集" });
      expect(await input.inputValue()).toBe("編集");
      expect(await page.evaluate(() => window.qualificationComposition.ends)).toBe(1);
    } finally {
      await cdp.detach();
    }
  }, { width, height: 800 });
}, 30_000);
