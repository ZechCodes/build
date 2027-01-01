import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

const session = await useLayoutSession([deviceShim, flowTerminalShim],
  chatOverviewModuleGroups(projectFlowModules).map(Object.values));
const settings = "#/device/flow-device/project/p/settings";
const projectTask = "#/device/flow-device/project/p/tasks/task-7";
const address = { deviceId: "flow-device", entityId: "p", kind: "project-settings" };
const providers = ["claude_adk", "codex_app_server"];

async function mountSettings(page, basePath, hash, { archived = false, legacy = false, preview = null, theme = "dark" } = {}) {
  await mountProjectFlow(page, basePath, { theme });
  await page.evaluate(async ({ address, hash, providers, archived, legacy, preview }) => {
    const { app, cache, contexts } = window.__layoutModules;
    const { record } = window.__flowDevices[address.deviceId];
    const sibling = { ...record, id: "sibling", project_id: "sibling", name: "Sibling", environment_id: "env" };
    const projects = ["projects", "environment-settings-projects", "device-projects"];
    const thresholds = Object.fromEntries(providers.map((provider, index) => [provider, 150000 + index * 1000]));
    const inherited = Object.fromEntries(providers.map(provider => [provider, { tokens: 200000, source: { kind: "device" } }]));
    const effective = Object.fromEntries(providers.map(provider => [provider, { tokens: thresholds[provider], source: { kind: "project", id: "p" } }]));
    const target = { ...record, name: preview ? "Atlas" : "Cached Build", environment_id: "env", isolation: null,
      archived_at: archived ? 123 : null, total_tasks: 8,
      isolation_default: "worktree", isolation_effective: "worktree",
      isolation_available: { rift: false, reason: "Rift CLI is missing" },
      compaction_thresholds: thresholds, compaction: { inherited, effective },
    };
    window.__settingsTarget = target;
    window.__settingsWrites = [];
    window.__deletionPreview = preview;
    if (!preview) await cache.writeCached({ ...address, entityId: "", kind: "workspaces" }, []);
    for (const kind of projects) await cache.writeCached({ ...address, entityId: "", kind }, [target, sibling]);
    await cache.writeCached(address, target);
    await cache.writeCached({ ...address, entityId: "sibling" }, sibling);
    await cache.writeCached({ ...address, entityId: "", kind: "environments" }, [
      { environment_id: "env", name: "Shared environment", project_ids: ["p", "sibling"] },
    ]);
    const call = window.__flowCall;
    window.__flowCall = async (deviceId, method, params) => {
      if (method === "session.hello" && !legacy) {
        const greeting = await call(deviceId, method, params);
        return { ...greeting, capabilities: [...greeting.capabilities, "projects.archive", "projects.deleteTasks", "compaction.harnessThresholds", ...(preview ? ["projects.deletePreview"] : [])] };
      }
      if (method === "project.list" && deviceId === address.deviceId) {
        window.__heldProjectRefresh = true;
        if (!window.__deletedProject) return new Promise(() => {});
        return { projects: [sibling] };
      }
      return call(deviceId, method, params);
    };
    await window.__flowGreet();
    const context = contexts.contextFor(address.deviceId);
    const rpc = context.rpc;
    context.rpc = (method, params, options) => {
      if (method === "workspace.list" && params?.project_id === "p") return Promise.resolve({ workspaces: [] });
      if (method === "project.delete_preview") return Promise.resolve(window.__deletionPreview);
      if (!["project.archive", "project.restore", "project.set_compaction", "project.set_isolation", "project.delete"].includes(method)) {
        return rpc(method, params, options);
      }
      window.__settingsWrites.push({ method, params, options });
      return new Promise((resolve, reject) => { window.__finishSettingsWrite = { resolve, reject }; });
    };
    history.replaceState(null, "", hash);
    app.App.gated = false;
    app.initRouter();
    app.render();
  }, { address, hash, providers, archived, legacy, preview });
}

const writeCount = (page, count) => page.waitForFunction(count => window.__settingsWrites.length === count, count);

function openSection(page, section) {
  return page.evaluate(hash => { location.hash = hash; }, `${settings}/${section}`);
}

function openFromCaller(page, section) {
  return page.evaluate(section => window.__layoutModules.app.go({
    name: "project", projectId: "p", deviceId: "flow-device", tab: "settings", section,
  }), section);
}

async function settleWrite(page, changed, refusal) {
  await page.evaluate(({ changed, refusal }) => {
    if (refusal) return window.__finishSettingsWrite.reject(new Error(refusal));
    const reply = { ...window.__settingsTarget, ...changed };
    window.__settingsTarget = reply;
    window.__finishSettingsWrite.resolve(reply);
  }, { changed, refusal });
}

it("paints routed agent defaults and retains a pending keyboard Save through a board update", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSettings(page, basePath, `${settings}/agent-defaults`);
    const isolation = page.getByRole("combobox", { name: "Work isolation" });
    await isolation.waitFor({ timeout: 2000 });
    await expect.poll(() => isolation.locator("option:checked").textContent())
      .toBe("Inherit Shared environment's setting (Git worktree)");
    expect(await isolation.locator('option[value="rift"]').isDisabled()).toBe(true);
    expect(await page.getByText(/Rift CLI is missing/).isVisible()).toBe(true);
    await page.waitForFunction(() => window.__heldProjectRefresh);

    for (const [index, provider] of providers.entries()) {
      const row = page.locator(`[data-compaction-provider="${provider}"]`);
      expect(await row.locator("input").inputValue()).toBe(String(150000 + index * 1000));
      expect(await row.locator("[data-compaction-effective]").textContent()).toContain(`${150 + index}k tokens`);
      expect(await row.getByRole("button", { name: /Inherit.*200k tokens from device/ }).isEnabled()).toBe(true);
    }

    await isolation.selectOption("worktree");
    await writeCount(page, 1);
    expect(await isolation.isDisabled()).toBe(true);
    await settleWrite(page, { isolation: "worktree" });
    await expect.poll(() => isolation.isEnabled()).toBe(true);
    await isolation.selectOption("");
    await writeCount(page, 2);
    await settleWrite(page, { isolation: null });
    await expect.poll(() => isolation.isEnabled()).toBe(true);
    expect(await isolation.inputValue()).toBe("");

    const codex = page.locator('[data-compaction-provider="codex_app_server"]');
    const input = codex.locator("input");
    await input.fill("0");
    await input.press("Enter");
    expect(await codex.getByRole("status").textContent()).toMatch(/positive whole number/);
    await input.fill("175000");
    await input.evaluate(node => {
      node.setSelectionRange(1, 4, "backward");
      window.__settingsInput = node;
    });
    await input.press("Enter");
    await writeCount(page, 3);
    await page.evaluate(async address => {
      const { cache } = window.__layoutModules;
      const list = { ...address, entityId: "", kind: "projects" };
      await cache.writeCached(list, (await cache.readCached(list)).value);
      await cache.writeCached({ ...list, kind: "environments" }, [
        { environment_id: "env", name: "Updated environment", project_ids: ["p", "sibling"] },
      ]);
    }, address);
    await expect.poll(() => isolation.locator("option:checked").textContent())
      .toBe("Inherit Updated environment's setting (Git worktree)");
    expect(await input.evaluate(node => [node === window.__settingsInput, document.activeElement === node,
      node.value, node.selectionStart, node.selectionEnd, node.selectionDirection])).toEqual([true, true, "175000", 1, 4, "backward"]);
    expect(await page.locator("[data-compaction-save]:disabled").count()).toBe(2);
    await input.press("Enter");
    expect(await page.evaluate(() => window.__settingsWrites.length)).toBe(3);
    await settleWrite(page, {
      compaction_thresholds: { codex_app_server: 175000 },
      compaction: { inherited: { codex_app_server: { tokens: 200000, source: { kind: "device" } } },
        effective: { codex_app_server: { tokens: 175000, source: { kind: "project", id: "p" } } } },
    });
    await page.getByText("Effective: 175k tokens").waitFor();
    const inherit = codex.getByRole("button", { name: /Inherit.*200k tokens from device/ });
    await inherit.focus();
    await page.keyboard.press("Enter");
    await writeCount(page, 4);
    await settleWrite(page, { compaction_thresholds: {}, compaction: { inherited: { codex_app_server: { tokens: 200000, source: { kind: "device" } } },
      effective: { codex_app_server: { tokens: 200000, source: { kind: "device" } } } } });
    await page.getByText("Effective: 200k tokens").waitFor();
    expect(await page.evaluate(() => window.__settingsWrites.map(({ method, params }) => [method, params]))).toEqual([
      ["project.set_isolation", { project_id: "p", isolation: "worktree" }],
      ["project.set_isolation", { project_id: "p", isolation: null }],
      ["project.set_compaction", { project_id: "p", compaction_thresholds: { codex_app_server: 175000 } }],
      ["project.set_compaction", { project_id: "p", compaction_thresholds: { codex_app_server: null } }],
    ]);
  }, { width: 390, height: 700 });
}, 30_000);

it("retains archive pending state and refusal and reopens archived defaults as read-only until restore", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSettings(page, basePath, `${settings}/lifecycle`);
    const archive = page.getByRole("button", { name: "Archive project" });
    const remove = page.getByRole("button", { name: "Delete project…" });
    await archive.waitFor({ timeout: 2000 });
    await archive.focus();
    await page.keyboard.press("Enter");
    await writeCount(page, 1);
    await page.evaluate(async address => {
      const { cache } = window.__layoutModules;
      await cache.writeCached(address, { ...window.__settingsTarget, name: "Updated Build" });
    }, address);
    await page.getByRole("link", { name: "Updated Build" }).waitFor();
    expect(await archive.isDisabled()).toBe(true);
    expect(await remove.isDisabled()).toBe(true);
    await settleWrite(page, {}, "Stop running agents before archiving this project.");
    await page.getByRole("alert").filter({ hasText: "Stop running agents before archiving this project." }).waitFor();
    expect(await archive.evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Enter");
    await writeCount(page, 2);
    await settleWrite(page, { archived_at: 123 });
    await page.getByRole("button", { name: "Restore", exact: true }).waitFor();
    await openSection(page, "agent-defaults");
    const isolation = page.getByRole("combobox", { name: "Work isolation" });
    await isolation.waitFor();
    await expect.poll(() => isolation.inputValue()).toBe("");
    expect(await isolation.isDisabled()).toBe(true);
    await expect.poll(() => page.locator("[data-compaction-tokens][readonly]").count()).toBe(2);
    expect(await page.locator("[data-compaction-inherit]:disabled").count()).toBe(2);

    await openSection(page, "lifecycle");
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    await writeCount(page, 3);
    await settleWrite(page, { archived_at: null });
    await archive.waitFor();
    await openSection(page, "agent-defaults");
    await expect.poll(() => isolation.isEnabled()).toBe(true);
    expect(await page.locator("[data-compaction-save]:enabled").count()).toBe(2);
    expect(await page.evaluate(() => window.__settingsWrites.map(({ method, params }) => [method, params]))).toEqual([
      ["project.archive", { project_id: "p" }], ["project.archive", { project_id: "p" }], ["project.restore", { project_id: "p" }],
    ]);
  }, { width: 1280, height: 800 });
}, 30_000);

it("confirms counts outside the retained frame, retries after reopening, and removes only the target before leaving for Inbox", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSettings(page, basePath, projectTask, { archived: true });
    await openFromCaller(page, "lifecycle");
    const remove = page.getByRole("button", { name: "Delete project…" });
    const dialog = page.getByRole("dialog", { name: "Delete Cached Build?" });
    const confirm = dialog.getByRole("button", { name: "Delete project, tasks and workspaces" });
    await remove.waitFor({ timeout: 2000 });
    await remove.focus();
    await page.keyboard.press("Enter");
    await dialog.getByText("Delete 8 tasks belonging to this project.").waitFor();
    expect(await dialog.getByText("Delete all workspaces belonging to this project (count unavailable).").isVisible()).toBe(true);
    expect(await dialog.getByText(/Original project folders and external checkouts are kept/).isVisible()).toBe(true);
    expect(await dialog.getByText(/already archived/).isVisible()).toBe(true);
    expect(await dialog.evaluate(node => Boolean(node.closest("[data-settings-overlay]")))).toBe(true);
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    await expect.poll(() => cancel.evaluate(node => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await expect.poll(() => remove.evaluate(node => node === document.activeElement)).toBe(true);
    expect(await page.evaluate(() => window.__settingsWrites.length)).toBe(0);

    await page.keyboard.press("Enter");
    await confirm.click();
    await writeCount(page, 1);
    expect(await remove.isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "Restore", exact: true }).isDisabled()).toBe(true);
    await settleWrite(page, {}, "Reply lost");
    await page.getByRole("alert").filter({ hasText: "Reply lost" }).waitFor();
    await page.goBack();
    await page.waitForFunction(hash => location.hash === hash, projectTask);
    await openFromCaller(page, "lifecycle");
    await remove.click();
    await confirm.click();
    await writeCount(page, 2);
    const calls = await page.evaluate(() => window.__settingsWrites);
    expect(calls).toEqual([calls[0], calls[0]]);
    expect(calls[0]).toEqual({ method: "project.delete", params: { project_id: "p", confirm: true, tasks: "delete" },
      options: { operationId: expect.any(String) } });
    await page.evaluate(() => {
      window.__deletedProject = true;
      window.__finishSettingsWrite.resolve({ project_id: "p", deleted: true });
    });
    await page.waitForFunction(() => location.hash === "#/inbox");
    expect(await page.evaluate(async address => {
      const { readCached } = window.__layoutModules.cache;
      const lists = ["projects", "environment-settings-projects", "device-projects"];
      const values = await Promise.all(lists.map(kind => readCached({ ...address, entityId: "", kind })));
      const env = await readCached({ ...address, entityId: "", kind: "environments" });
      const target = await readCached(address);
      const sibling = await readCached({ ...address, entityId: "sibling" });
      const otherDevice = await readCached({ ...address, deviceId: "other-device", entityId: "", kind: "projects" });
      return { lists: values.map(record => record?.value.map(row => row.project_id)), members: env.value[0].project_ids,
        target: target?.value ?? null, sibling: sibling.value.name, otherDevice: otherDevice.value[0].project_id };
    }, address)).toEqual({ lists: [["sibling"], ["sibling"], ["sibling"]], members: ["sibling"], target: null, sibling: "Sibling", otherDevice: "p" });
    await page.goBack();
    await page.waitForFunction(() => location.hash === "#/inbox" && window.__layoutModules.app.App.route.name === "inbox");

  }, { width: 390, height: 700 });
}, 30_000);

it("shows the old-bridge compaction message and hides unsupported lifecycle actions", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSettings(page, basePath, `${settings}/agent-defaults`, { legacy: true });
    await page.locator("[data-compaction-support]").filter({ hasText: "Update the bridge to set compaction defaults by harness." }).waitFor();
    expect(await page.locator("[data-compaction-save]:disabled").count()).toBe(2);
    await openSection(page, "lifecycle");
    await page.getByRole("heading", { name: "Project lifecycle" }).waitFor();
    expect(await page.getByRole("button", { name: /Archive project|Restore|Delete project/ }).count()).toBe(0);
  }, { width: 1280, height: 800 });
}, 30_000);

it("dismisses confirmation on navigation and returns successful deletion to the originating account panel", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const caller = "#/account/environments";
    await mountSettings(page, basePath, caller);
    await openFromCaller(page, "lifecycle");
    const remove = page.getByRole("button", { name: "Delete project…" });
    const dialog = page.getByRole("dialog", { name: "Delete Cached Build?" });
    await remove.click();
    await dialog.getByText(/Archive is recommended/).waitFor();
    await page.goBack();
    await dialog.waitFor({ state: "detached" });
    expect(await page.evaluate(() => window.__settingsWrites.length)).toBe(0);
    await page.waitForFunction(hash => location.hash === hash, caller);

    await openFromCaller(page, "lifecycle");
    await remove.click();
    await dialog.getByRole("button", { name: "Delete project, tasks and workspaces" }).click();
    await writeCount(page, 1);
    await page.evaluate(() => {
      window.__deletedProject = true;
      window.__finishSettingsWrite.resolve({ project_id: "p", deleted: true });
    });
    await page.waitForFunction(hash => location.hash === hash, caller);
    await page.locator("[data-settings-return]").click();
    await page.waitForFunction(() => location.hash === "#/inbox");
  }, { width: 390, height: 700 });
}, 30_000);

it("returns a deletion to Account Environments and leaves it for Inbox when its background project was deleted", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSettings(page, basePath, projectTask);
    await page.evaluate(async address => {
      const { app, cache } = window.__layoutModules;
      const support = { ...window.__layoutModules.events.bridgeCapabilities(address.deviceId).environments, list: true };
      await cache.writeCached({ deviceId: address.deviceId, entityId: "", kind: "environment-support" }, support);
      await app.go({ name: "account", page: "environments" });
    }, address);
    const member = page.locator('[data-environments-device="flow-device"] [data-environment-project="p"]');
    await member.click();
    const section = page.getByRole("link", { name: "Project lifecycle" });
    await section.click();
    await page.getByRole("button", { name: "Delete project…" }).click();
    await page.getByRole("button", { name: "Delete project, tasks and workspaces" }).click();
    await writeCount(page, 1);
    await page.evaluate(() => {
      window.__deletedProject = true;
      window.__finishSettingsWrite.resolve({ project_id: "p", deleted: true });
    });

    await page.waitForFunction(() => location.hash === "#/account/environments");
    const accountSettings = page.locator(".app-settings-frame");
    await accountSettings.locator('[data-environments-device="flow-device"] [data-environment-project="sibling"]').waitFor();
    expect(await member.count()).toBe(0);
    await accountSettings.locator("[data-settings-return]").click();
    await page.waitForFunction(() => location.hash === "#/inbox");
    // Forward passes the Environments entry before the deleted project's own.
    await page.goForward();
    await page.waitForFunction(() => location.hash === "#/account/environments");
    await page.goForward();
    await page.waitForFunction(() => location.hash === "#/inbox" && window.__layoutModules.app.App.route.name === "inbox");
  }, { width: 1280, height: 800 });
}, 30_000);

const clean = { id: "docs", name: "Docs", unsaved_files: 0, unique_commits: 0, open_reviews: 0, unchecked: false };
const work = { ...clean, id: "nav", name: "Navigation", locked: true, unsaved_files: 3, unique_commits: 2, stashes: 1, open_reviews: 1 };
const projects = ["Billing", "Checkout", "Docs", "Accounts", "Activity", "Mobile", "Web", "Profile", "Dashboard", "Email"];
const large = {
  workspaces: projects.flatMap((name, index) => [
    { ...clean, id: name, name: name + " redesign", unsaved_files: index % 3 + 1, unique_commits: 1 },
    { ...clean, id: name + "-icons", name: name + " icons" },
  ]),
  kept_paths: projects.map(name => "/home/ava/projects/atlas/" + name.toLowerCase()),
};
const examples = {
  clean: { workspaces: [clean, { ...clean, id: "site", name: "Website" }] },
  changes: { workspaces: [{ ...clean, kept_commits: [{ branch: "build/work", count: 2 }] }, { ...work, ignored_files: true }] },
  running: { workspaces: [clean], agents: [{ id: "a", name: "Documentation editor" }] },
  provisioning: { workspaces: [{ ...clean, unchecked: true, provisioning: true }],
    blockers: ["Docs is still being created. You can delete the project when it’s ready."], retryable: true, confirmation: null },
  large,
};

for (const width of [320, 1280]) for (const theme of ["light", "dark"]) {
  it(`reviews project deletion at ${width} px in ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const preview = { project_id: "p", agents: [], tasks: 12, conversations: 4, blockers: [],
        kept_paths: ["/home/ava/projects/atlas", "/home/ava/checkouts/atlas-docs"], confirmation: "checked" };
      await mountSettings(page, basePath, `${settings}/lifecycle`, { theme, preview });
      for (const [example, values] of Object.entries(examples)) {
        await page.evaluate(snapshot => { window.__deletionPreview = snapshot; }, { ...preview, ...values });
        await page.getByRole("button", { name: "Delete project…" }).click();
        const dialog = page.getByRole("dialog", { name: "Delete Atlas?" });
        await dialog.getByText(/12 tasks/).waitFor();
        const confirm = dialog.locator("[data-confirm-ok]");
        if (example === "provisioning") {
          expect(await confirm.isDisabled()).toBe(true);
          expect(await dialog.getByText(/Docs is still being created/).isVisible()).toBe(true);
          expect(await dialog.locator(".deletion-risk, [data-recheck]").count()).toBe(0);
        } else {
          expect(await confirm.isEnabled()).toBe(true);
        }
        if (example === "running") expect(await dialog.getByText(/Documentation editor/).isVisible()).toBe(true);
        if (example === "changes") {
          expect(await confirm.textContent()).toBe("Delete project and lose 3 files, 2 commits, 1 stash, 1 open review");
          expect(await dialog.textContent()).toContain("2 commits stay on branch build/work in the original repository.");
          expect(await dialog.textContent()).toContain("Ignored files, such as .env and build output, will also be deleted.");
          expect(await dialog.textContent()).toMatch(/Locked[\s\S]*unlock/i);
          expect(await dialog.textContent()).toMatch(/Navigation[\s\S]*2 commits[\s\S]*1 stash[\s\S]*1 open review[\s\S]*Docs/);
        }
        await page.evaluate(() => Promise.all(document.getAnimations()
          .filter(animation => animation.effect.getTiming().iterations !== Infinity)
          .map(animation => animation.finished.catch(() => {}))));
        expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
        await captureLayout(page, `delete-${example}-${width}-${theme}.png`);
        if (example === "large") await checkScrolling(dialog);
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
      }
      expect(await page.evaluate(() => window.__settingsWrites.length)).toBe(0);
      await exerciseDeletion(page, { ...preview, ...examples.changes }, width, theme);
    }, { width, height: width === 320 ? 720 : 900, hasTouch: width === 320 });
  }, 60_000);
}

async function checkScrolling(dialog) {
  const content = dialog.locator(".deletion-body");
  const buttons = dialog.locator(".deletion-actions");
  // The reveal can start after the page's first animation snapshot. Wait
  // through the last movement before checking whether scrolling moves the bar.
  await buttons.evaluate(async node => {
    await document.fonts.ready;
    let previous, stable = 0;
    while (stable < 3) {
      await new Promise(requestAnimationFrame);
      const rect = node.getBoundingClientRect();
      const position = [rect.x, rect.y, rect.width, rect.height].join(",");
      stable = position === previous ? stable + 1 : 0;
      previous = position;
    }
  });
  const before = await buttons.boundingBox();
  expect(await content.evaluate(node => {
    node.scrollTop = node.scrollHeight;
    return node.scrollTop > 0 && node.clientWidth >= node.scrollWidth;
  })).toBe(true);
  expect(await content.getByText(/\/email$/).evaluate(node =>
    node.getBoundingClientRect().bottom <= node.closest(".project-deletion").querySelector(".deletion-actions").getBoundingClientRect().top)).toBe(true);
  expect(await buttons.boundingBox()).toEqual(before);
  expect(await buttons.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
}

async function exerciseDeletion(page, preview, width, theme) {
  await page.evaluate(snapshot => { window.__deletionPreview = snapshot; }, preview);
  await page.getByRole("button", { name: "Delete project…" }).click();
  const dialog = page.locator(".project-deletion");
  await dialog.locator("[data-confirm-ok]").click();
  await writeCount(page, 1);
  await page.evaluate(() => { window.__deletionPreview = { project_id: "p", phase: "removing_files", active: true }; });
  await dialog.getByText(/Removing workspace files/).waitFor();
  await captureLayout(page, `delete-progress-${width}-${theme}.png`);
  await page.evaluate(() => { window.__deletionPreview = { project_id: "p", phase: "removing_history", active: false }; });
  await settleWrite(page, {}, "The device ran out of disk space.");
  const retry = dialog.getByRole("button", { name: /Retry deletion/ });
  await retry.waitFor();
  expect(await dialog.textContent()).toMatch(/workspace files were removed/);
  await captureLayout(page, `delete-partial-${width}-${theme}.png`);
  await retry.click();
  await writeCount(page, 2);
  const writes = await page.evaluate(() => window.__settingsWrites);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0].params.confirmation).toBe("checked");
  await page.evaluate(() => {
    window.__deletedProject = true;
    window.__finishSettingsWrite.resolve({ project_id: "p", deleted: true });
  });
  await dialog.waitFor({ state: "detached" });
}
