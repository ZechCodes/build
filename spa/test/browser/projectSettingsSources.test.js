import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

const syncModule = { sync: "src/core/cacheSync.js" };
const session = await useLayoutSession([deviceShim, flowTerminalShim],
  [...chatOverviewModuleGroups(projectFlowModules), syncModule].map(Object.values));
const route = { name: "project", deviceId: "flow-device", projectId: "p", tab: "settings", section: "sources" };
const detail = { deviceId: route.deviceId, entityId: route.projectId, kind: "project-settings" };

async function openSources(page, basePath, mode = "known") {
  await mountProjectFlow(page, basePath);
  await page.evaluate(() => { window.__flowModules = window.__layoutModules; });
  await loadBrowserModules(page, syncModule, basePath);
  await page.evaluate(async ({ route, detail, mode }) => {
    window.__layoutModules = { ...window.__flowModules, ...window.__layoutModules };
    const { cache, contexts, events } = window.__layoutModules;
    const sources = window.__flowDevices[route.deviceId].record.sources.map(source => ({ ...source }));
    sources[0].sync = null;
    sources[1].sync_base = false;
    const project = { project_id: "p", name: "Settings project", sources };
    if (mode !== "legacy") project.environment_id = "env";
    if (mode === "known") project.added_sources = sources.slice(1);
    window.__sourcesFixture = { project, reads: [], writes: [], bridgeCalls: [] };
    await cache.writeCached(detail, project);
    await cache.writeCached({ ...detail, deviceId: "other-device" }, { ...project, name: "Other settings project" });
    await cache.writeCached({ ...detail, entityId: "sibling" }, { project_id: "sibling", sources: [{ ...sources[1], name: "Sibling Docs" }] });
    await cache.writeCached({ ...detail, entityId: "", kind: "device-projects" }, [project, { project_id: "sibling", name: "Sibling" }]);
    await cache.writeCached({ ...detail, entityId: "", kind: "environments" }, [{ environment_id: "env", name: "Shared folders" }]);
    await cache.writeCached({ ...detail, entityId: "", kind: "settings" }, { projects_dir: "/fixture" });
    const call = window.__flowCall;
    const epoch = { bridge_epoch: "fixture-epoch" };
    const fixture = window.__sourcesFixture;
    const capabilities = ["changes.subscriptions", "sources.syncBase", "github.repos"];
    if (mode !== "legacy") capabilities.push("bridge.epoch", "projects.addedSources", "project.update_source");
    const replies = {
      "session.hello": () => ({ api_version: "3.24.0", capabilities, push_events: true, bridge_epoch: epoch.bridge_epoch, changes: { kinds: ["state"] } }),
      "changes.subscribe": () => ({}),
      "project.list": () => new Promise(resolve => fixture.reads.push(resolve)),
      "settings.get": () => ({ projects_dir: "/fixture" }),
      "fs.list": () => ({ path: "/fixture", entries: [{ path: "/fixture/local", name: "local" }] }),
      "github.repos": () => ({ repos: [{ name_with_owner: "fixture/remote", ssh_url: "git@github.com:fixture/remote.git" }] }),
      "project.update_source": ({ project_id, source_id, ...changes }) => ({
        project_id, sources: fixture.project.sources.map(source => source.id === source_id ? { ...source, ...changes } : source),
      }),
      "project.remove_source": ({ project_id, source_id }) => ({
        project_id, sources: fixture.project.sources.filter(source => source.id !== source_id),
        added_sources: fixture.project.added_sources.filter(source => source.id !== source_id),
      }),
      "project.sync_source": () => ({ pending: true }),
      "project.set_remote": ({ project_id, url }) => ({
        project_id, sources: [{ ...fixture.project.sources[0], remote: url }, ...fixture.project.sources.slice(1)],
      }),
      "project.add_source": ({ project_id, path, remote, name }) => {
        const added = path ? { id: "local", name: "local", path, is_git: false }
          : { id: "cloned", name, path: "/fixture/cloned", remote, is_git: true };
        return { project_id, sources: [...fixture.project.sources, added], added_sources: [...fixture.project.added_sources, added] };
      },
    };
    window.__flowCall = async (deviceId, method, params = {}) => {
      if (deviceId !== route.deviceId || !Object.hasOwn(replies, method)) return call(deviceId, method, params);
      fixture.bridgeCalls.push({ deviceId, method, params });
      if (/^project\.(update_source|remove_source|sync_source|set_remote|add_source)$/.test(method)) {
        fixture.writes.push({ deviceId, method, params });
      }
      const answer = await replies[method](params);
      if (answer?.project_id) fixture.project = { ...fixture.project, ...answer };
      return answer;
    };
    const rpc = (...args) => window.__flowCall(route.deviceId, ...args);
    const context = contexts.adoptDeviceSession({ deviceId: route.deviceId, call: rpc,
      bridgeEpoch: { current: () => epoch }, close() {}, peer() {}, onCarrier() {}, onPush() {},
    });
    await events.greetBridge(rpc, { deviceId: route.deviceId, install(selection) {
      const adapter = selection.create(rpc);
      contexts.adoptBridgeSelection(context, selection, adapter);
      return adapter;
    } });
    await window.__flowNavigate(route);
  }, { route, detail, mode });
}

const card = (page, id) => page.locator(`[data-settings-content] [data-source-id="${id}"]`);
const field = (page, id, name) => card(page, id).getByLabel(name, { exact: true });
const writes = page => page.evaluate(() => window.__sourcesFixture.writes);
const request = (method, params) => ({ deviceId: route.deviceId, method, params: { project_id: "p", ...params } });

it("groups inherited and added folders and scopes Save, Remove and sync changes to the routed source", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openSources(page, basePath);
    await card(page, "code").waitFor();
    expect(await page.locator('[data-source-group="environment"] .ps-source').count()).toBe(1);
    expect(await page.locator('[data-source-group="added"] .ps-source').count()).toBe(3);
    expect(await field(page, "code", "Remote (origin)").getAttribute("readonly")).not.toBeNull();
    expect(await card(page, "code").locator("button, [data-sync-base]").count()).toBe(0);
    expect(await field(page, "assets", "Base branch").count()).toBe(0);

    await field(page, "docs", "Label").fill("Edited Docs");
    await card(page, "docs").getByRole("button", { name: "Save" }).click();
    await card(page, "docs").getByText("Saved.", { exact: true }).waitFor();
    await card(page, "docs").getByRole("checkbox").check();
    await card(page, "docs").getByText("Not synced yet.", { exact: true }).waitFor();
    await card(page, "assets").getByRole("button", { name: "Remove" }).click();
    await card(page, "assets").waitFor({ state: "detached" });

    expect(await writes(page)).toEqual([
      request("project.update_source", { source_id: "docs", name: "Edited Docs" }),
      request("project.update_source", { source_id: "docs", sync_base: true }),
      request("project.remove_source", { source_id: "assets" }),
    ]);
    const held = await page.evaluate(async detail => {
      const { cache } = window.__layoutModules;
      const read = async (address) => (await cache.readCached(address)).value;
      return Promise.all([read(detail), read({ ...detail, deviceId: "other-device" }),
        read({ ...detail, entityId: "sibling" }), read({ ...detail, entityId: "", kind: "device-projects" })]);
    }, detail);
    expect(held[0].sources.map(({ id, name }) => [id, name])).toEqual([["code", "Code"], ["docs", "Edited Docs"], ["unborn", "New repo"]]);
    expect(held[0].sources[1].sync_base).toBe(true);
    expect(held[1].sources[1].name).toBe("Docs");
    expect(held[2].sources[0].name).toBe("Sibling Docs");
    expect(held[3]).toEqual([held[0], { project_id: "sibling", name: "Sibling" }]);
  });
}, 30_000);

it("keeps the routed card, draft, selection and pending sync through a board push and folder browser return", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openSources(page, basePath);
    await card(page, "docs").waitFor();
    await page.evaluate(() => window.__layoutModules.sync.startCacheSync());
    await page.waitForFunction(() => window.__sourcesFixture.bridgeCalls.some(call => call.method === "changes.subscribe" && call.params.subscription_id === "s-inbox"));
    await card(page, "docs").getByRole("checkbox").check();
    await card(page, "docs").getByText("Not synced yet.", { exact: true }).waitFor();
    const sync = card(page, "docs").getByRole("button", { name: "Sync now" });
    await sync.click();
    await card(page, "docs").getByText("Syncing…", { exact: true }).waitFor();

    const remote = field(page, "docs", "Remote (origin)");
    await remote.fill("fixture/rem");
    await page.getByRole("option", { name: "fixture/remote" }).click();
    const draft = "git@github.com:fixture/remote.git";
    expect(await remote.inputValue()).toBe(draft);
    await remote.focus();
    await remote.evaluate(node => {
      node.setSelectionRange(4, 9, "backward");
      const scroller = node.closest("[data-settings-detail]");
      scroller.scrollTop = 150;
      window.__heldSource = { node, card: node.closest(".ps-source"), scroller, scroll: scroller.scrollTop };
      const { events } = window.__layoutModules;
      const { project } = window.__sourcesFixture;
      const sources = project.sources.map(source => source.id === "docs"
        ? { ...source, name: "Board name must stay out", sync: { state: "skipped", last_attempt_ms: Date.now(), reason: "Board sync completed" } }
        : source);
      window.__boardDispatched = events.dispatchChangeEvent({
        type: "changes", subscription_id: "s-inbox",
        items: [{ entity_id: "board", state: { revision: 9, projects: [{ ...project, sources }] } }],
      }, "flow-device");
    });
    await card(page, "docs").getByText(/Board sync completed/).waitFor();
    expect(await sync.isEnabled()).toBe(true);
    expect(await field(page, "docs", "Label").inputValue()).toBe("Docs");
    expect(await remote.evaluate(node => {
      const held = window.__heldSource;
      return {
        dispatched: window.__boardDispatched, same: node === held.node && node.closest(".ps-source") === held.card,
        active: node === document.activeElement, value: node.value,
        selection: [node.selectionStart, node.selectionEnd, node.selectionDirection],
        retainedScroll: held.scroll > 0 && held.scroller.scrollTop === held.scroll,
      };
    })).toEqual({ dispatched: true, same: true, active: true, value: draft, selection: [4, 9, "backward"], retainedScroll: true });

    const browse = page.getByRole("button", { name: "Add folder…" });
    await browse.click();
    const dialog = page.getByRole("dialog", { name: "Add folder" });
    await dialog.getByRole("button", { name: "Use", exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Back" }).click();
    await page.locator(".folder-browser-dialog").waitFor({ state: "detached" });
    expect(await browse.evaluate(button => button === document.activeElement)).toBe(true);
    expect(await remote.evaluate(node => node === window.__heldSource.node)).toBe(true);
    expect(await remote.inputValue()).toBe(draft);
    await browse.click();
    await dialog.getByRole("button", { name: "Use", exact: true }).click();
    await card(page, "local").waitFor();
    expect(await remote.inputValue()).toBe(draft);
    expect(await writes(page)).toEqual([
      request("project.update_source", { source_id: "docs", sync_base: true }),
      request("project.sync_source", { source_id: "docs" }),
      request("project.add_source", { path: "/fixture/local" }),
    ]);
  }, { width: 1050, height: 650 });
}, 30_000);

it("keeps legacy first-remote editing and offers refresh for unknown ownership", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openSources(page, basePath, "legacy");
    await card(page, "code").waitFor();
    expect(await field(page, "code", "Label").getAttribute("readonly")).not.toBeNull();
    expect(await field(page, "docs", "Remote (origin)").getAttribute("readonly")).not.toBeNull();
    await field(page, "code", "Remote (origin)").fill("git@github.com:fixture/legacy.git");
    await card(page, "code").getByRole("button", { name: "Save" }).click();
    await card(page, "code").getByText("Saved.", { exact: true }).waitFor();
    expect(await writes(page)).toEqual([request("project.set_remote", { url: "git@github.com:fixture/legacy.git" })]);
  });
  await session.withPage(async ({ page, basePath }) => {
    await openSources(page, basePath, "unknown");
    const unknown = page.locator('[data-source-group="unknown"]');
    await unknown.waitFor();
    expect(await unknown.locator("input:not([readonly]), button").count()).toBe(0);
    await page.waitForFunction(() => window.__sourcesFixture.reads.length === 1);
    await page.getByRole("button", { name: "Refresh folders" }).click();
    await page.waitForFunction(() => window.__sourcesFixture.reads.length === 2);
    await page.evaluate(() => {
      const { reads, project } = window.__sourcesFixture;
      reads[1]({ projects: [{ ...project, added_sources: project.sources.slice(1) }] });
    });
    await unknown.waitFor({ state: "detached" });
    expect(await field(page, "docs", "Label").getAttribute("readonly")).toBeNull();
    expect(await writes(page)).toEqual([]);
  });
}, 30_000);

it("restores the add-remote draft and flags a pushed field that changed during editing", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openSources(page, basePath);
    const label = field(page, "docs", "Label");
    await label.fill("Local label draft");
    await page.evaluate(async detail => {
      const { cache } = window.__layoutModules;
      const { project } = window.__sourcesFixture;
      const sources = project.sources.map(source => source.id === "docs" ? { ...source, name: "Upstream label" } : source);
      await cache.writeCached(detail, { ...project, sources });
    }, detail);
    await card(page, "docs").getByText("Saved folder details changed while you were editing.").waitFor();
    expect(await label.inputValue()).toBe("Local label draft");

    await page.getByRole("button", { name: "Add Git remote…" }).click();
    const cloneUrl = page.getByLabel("Clone url");
    await cloneUrl.fill("fixture/rem");
    await page.getByRole("option", { name: "fixture/remote" }).click();
    await page.getByLabel("Folder label").fill("Cloned source");
    await page.evaluate(async route => {
      await window.__flowNavigate({ ...route, section: "general" });
      await window.__flowNavigate(route);
    }, route);
    await expect.poll(() => cloneUrl.inputValue()).toBe("git@github.com:fixture/remote.git");
    expect(await page.getByLabel("Folder label").inputValue()).toBe("Cloned source");
    expect(await field(page, "docs", "Label").inputValue()).toBe("Local label draft");
    await page.getByRole("button", { name: "Add folder", exact: true }).click();
    await expect.poll(() => field(page, "cloned", "Label").inputValue()).toBe("Cloned source");
    expect(await writes(page)).toEqual([
      request("project.add_source", { remote: "git@github.com:fixture/remote.git", name: "Cloned source" }),
    ]);
  }, { width: 390, height: 700 });
}, 30_000);
