import { expect, it } from "vitest";
import { useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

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
    expect(await page.getByText("Fixture computer", { exact: true }).isVisible()).toBe(true);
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
    expect(await page.getByText("Other fixture", { exact: true }).isVisible()).toBe(true);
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

it("opens a narrow section index, focuses detail, and returns to the exact caller and trigger", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await seedSettings(page, basePath, origin);
    await page.evaluate(hash => {
      document.querySelector("#toolbar").insertAdjacentHTML("beforeend", `<a id="settings-trigger" href="${hash}">Open project settings</a>`);
    }, settings);
    const trigger = page.getByRole("link", { name: "Open project settings" });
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
    await page.waitForFunction(() => document.activeElement?.id === "settings-trigger");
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
      document.body.insertAdjacentHTML("beforeend", '<div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>');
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
      window.__settingsShell = document.querySelector(".rail-strip");
      document.querySelector("#toolbar").insertAdjacentHTML("beforeend", `<a id="settings-trigger" href="${hash}/general">Open project settings</a>`);
    }, settings);
    await page.getByRole("link", { name: "Open project settings" }).click();
    await page.getByRole("heading", { name: "General", level: 1 }).waitFor();
    expect(await page.evaluate(() => window.__settingsShell === document.querySelector(".rail-strip"))).toBe(true);
    await page.goBack();
    await page.waitForFunction(() => document.activeElement?.id === "settings-trigger");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toMatchObject({
      name: "trackerTask", taskId: "task-7", commentId: "comment-2", deviceId: "flow-device",
    });
    expect(await page.evaluate(() => location.hash)).toBe(task);
  });
}, 30_000);
