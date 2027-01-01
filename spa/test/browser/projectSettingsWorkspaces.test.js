// Project settings → Workspaces in a real browser (#403): the management list
// that was a tab of the project, reached from old links and from Agents →
// Manage, at desktop and phone widths. No machine is asked for anything real.
import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

const session = await useLayoutSession([deviceShim, flowTerminalShim],
  chatOverviewModuleGroups(projectFlowModules).map(Object.values));
const project = "#/device/flow-device/project/p";
const section = `${project}/settings/workspaces`;
const sizes = [{ width: 1280, height: 800 }, { width: 390, height: 844 }];

/** Stand the app at `hash` with one held and two reclaimable workspaces. */
async function openAt(page, basePath, hash) {
  await mountProjectFlow(page, basePath);
  await page.evaluate(async hash => {
    const { app, cache, merge, toolbar } = window.__layoutModules;
    const deviceId = "flow-device";
    const measured = Date.now();
    const row = (id, name, lifecycle) => merge.stampWorkspace({ id, workspace_id: id, project_id: "p", entity_id: `${id}-owner`,
      name, branch: `build/${id}`, status: "ready", last_activity_ms: measured, directories: [],
      lifecycle: { idle: true, holds: [], tasks: [], size_measured_at_ms: measured, ...lifecycle } }, deviceId);
    await cache.writeCached({ deviceId, entityId: "p", kind: "project-settings" }, { project_id: "p", name: "Build" });
    await cache.writeCached({ deviceId, entityId: "", kind: "workspaces" }, [
      row("held", "Uncommitted editor work", { reclaimable: false, holds: ["uncommitted_changes"], size_bytes: 91_000_000 }),
      row("large", "Move the workspace list into Project settings", { reclaimable: true, size_bytes: 582_000_000 }),
      row("small", "Tidy release notes", { reclaimable: true, size_bytes: 12_000_000 }),
    ]);
    const call = window.__flowCall;
    window.__reclaims = [];
    window.__flowCall = (...args) => {
      if (args[1] !== "workspace.reclaim") return call(...args);
      return new Promise((resolve, reject) => window.__reclaims.push({ deviceId: args[0], params: args[2], resolve, reject }));
    };
    history.replaceState(null, "", hash);
    app.App.gated = false;
    app.initRouter();
    app.render();
    await toolbar.initToolbar();
    toolbar.toolbarRouteChanged();
  }, hash);
  await clearFlowPage(page);
}

const hashOf = page => page.evaluate(() => location.hash.split("?")[0]);
const names = page => page.locator(".project-workspaces .stitle").allTextContents();

it.each(sizes)("opens an old Workspaces link in Project settings, filters and reclaims there at $width px", async viewport => {
  await session.withPage(async ({ page, basePath }) => {
    await openAt(page, basePath, `${project}/workspaces`);
    const list = page.locator(".project-settings-detail .project-workspaces");
    await list.locator('[data-workspace$="/large"]').waitFor();
    expect(await hashOf(page)).toBe(section);
    expect(await page.locator("#project-settings-heading").textContent()).toBe("Workspaces");
    expect(await names(page)).toHaveLength(3);
    await captureLayout(page, `project-settings-workspaces-${viewport.width}.png`);

    const reclaimable = list.getByRole("button", { name: "Reclaimable (2)" });
    await reclaimable.click();
    expect(await names(page)).toEqual(["Move the workspace list into Project settings", "Tidy release notes"]);
    expect(await reclaimable.evaluate(node => node === document.activeElement)).toBe(true);

    // Everything a row says stays inside the pane, whatever the width.
    const overflow = await list.evaluate(node => {
      const right = node.getBoundingClientRect().right;
      return [...node.querySelectorAll("*")].filter(child => child.getBoundingClientRect().right > right + 1).map(child => child.className);
    });
    expect(overflow).toEqual([]);

    const button = list.getByRole("button", { name: "Reclaim workspace Tidy release notes" });
    await button.click();
    await expect.poll(() => button.textContent()).toBe("Reclaiming…");
    // A settings record landing repaints the frame, not the work in progress.
    await page.evaluate(() => window.__layoutModules.cache.writeCached(
      { deviceId: "flow-device", entityId: "p", kind: "project-settings" }, { project_id: "p", name: "Build renamed" }));
    await page.locator("[data-settings-return]").getByText("Build renamed").waitFor();
    expect(await button.textContent()).toBe("Reclaiming…");
    expect(await reclaimable.getAttribute("aria-pressed")).toBe("true");
    expect(await page.evaluate(() => window.__reclaims.map(({ deviceId, params }) => ({ deviceId, params }))))
      .toEqual([{ deviceId: "flow-device", params: { workspace_id: "small" } }]);
    await page.evaluate(() => window.__reclaims[0].reject(new Error("The workspace has new changes")));
    await list.getByRole("alert").getByText("The workspace has new changes").waitFor();
    await captureLayout(page, `project-settings-workspaces-refused-${viewport.width}.png`);
  }, viewport);
}, 60_000);

it.each(sizes)("comes from Agents → Manage and goes Back to the page and control it left at $width px", async viewport => {
  await session.withPage(async ({ page, basePath }) => {
    await openAt(page, basePath, `${project}/changes?source=docs`);
    await page.locator('[data-select="agents"]').click();
    await page.locator("[data-manage-workspaces]").click();
    await page.locator('.project-workspaces [data-workspace$="/large"]').waitFor();
    expect(await hashOf(page)).toBe(section);
    await page.goBack();
    await expect.poll(() => hashOf(page)).toBe(`${project}/changes`);
    await expect.poll(() => page.evaluate(() => document.activeElement?.dataset.select)).toBe("agents");
  }, viewport);
}, 60_000);

it.each(sizes)("confirms suspension with measured size and resumes at $width px", async viewport => {
  await session.withPage(async ({ page, basePath }) => {
    await openAt(page, basePath, section);
    const row = page.locator('.project-workspaces [data-workspace$="/large"]');
    await row.waitFor();
    expect(await row.getByRole("button", { name: "Suspend" }).count()).toBe(0);
    const upperLimit = viewport.width === 390;
    await page.evaluate(async upperLimit => {
      const { cache } = window.__layoutModules;
      const support = { deviceId: "flow-device", entityId: "", kind: "workspace-size-support" };
      const address = { deviceId: "flow-device", entityId: "", kind: "workspaces" };
      const call = window.__flowCall;
      const space = { before_bytes: 582_000_000, retained_bytes: 12_000_000, freed_bytes: 570_000_000, upper_limit: upperLimit };
      window.__suspensionCalls = [];
      window.__flowCall = async (device, method, params) => {
        if (!["workspace.suspend", "workspace.resume"].includes(method)) return call(device, method, params);
        window.__suspensionCalls.push([method, params]);
        if (params.preview) return { status: "ready", ...space };
        const status = method === "workspace.resume" ? "ready" : "suspended";
        const workspaces = (await cache.readCached(address)).value;
        await cache.writeCached(address, workspaces.map(workspace => workspace.id === "large"
          ? { ...workspace, status, locked: status === "suspended", suspension_size: status === "suspended" ? space : null }
          : workspace));
        return { status, ...space };
      };
      await cache.writeCached(support, { measuresSizes: true, supportsSuspension: true });
    }, upperLimit);
    await row.getByRole("button", { name: "Suspend" }).click();
    const dialog = page.getByRole("dialog", { name: "Suspend workspace" });
    const savings = `${upperLimit ? "up to " : ""}570 MB`;
    await dialog.getByText(`“Move the workspace list into Project settings” can free ${savings}`, { exact: false }).waitFor();
    await dialog.evaluate(async node => {
      const scrim = node.closest("#confirm-scrim") || node;
      await new Promise(requestAnimationFrame);
      await Promise.all(scrim.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {})));
      await new Promise(requestAnimationFrame);
    });
    for (const control of ["Cancel", "Suspend"]) {
      const bounds = await dialog.getByRole("button", { name: control }).boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
    }
    await captureLayout(page, `workspace-suspend-confirm-${viewport.width}.png`);
    await dialog.getByRole("button", { name: "Suspend" }).click();
    await row.getByText(`${savings} freed · 12.0 MB kept`).waitFor();
    expect(await row.locator(".project-size").textContent()).toBe("");
    await captureLayout(page, `workspace-suspended-${viewport.width}.png`);
    await row.getByRole("button", { name: "Resume" }).click();
    await row.getByRole("button", { name: "Suspend" }).waitFor();
    expect(await page.evaluate(() => window.__suspensionCalls)).toEqual([
      ["workspace.suspend", { workspace_id: "large", preview: true }],
      ["workspace.suspend", { workspace_id: "large" }],
      ["workspace.resume", { workspace_id: "large" }],
    ]);
  }, viewport);
}, 60_000);
