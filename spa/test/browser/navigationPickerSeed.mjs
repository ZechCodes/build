import { mountNavigationBreadcrumbs } from "./navigationBreadcrumbSeed.mjs";
import { loadBrowserModules } from "./layoutHarness.mjs";

export const navigationPickerModules = { ui: "src/core/localUiStore.js", visits: "src/core/navigationVisits.js" };

export async function mountNavigationPicker(page, basePath, options = {}) {
  await mountNavigationBreadcrumbs(page, basePath, { inboxHeader: true, ...options });
  await page.evaluate(() => { window.__navigationBaseModules = window.__layoutModules; });
  await loadBrowserModules(page, navigationPickerModules, basePath);
  await page.evaluate(() => { Object.assign(window.__layoutModules, window.__navigationBaseModules); });
  await page.evaluate(async () => {
    const { app, cache, ui, visits } = window.__layoutModules;
    const deviceId = "away-device";
    const projects = [{ id: "build", name: "Build", deviceId, projectKey: `${deviceId}/build` }, { id: "docs", name: "Docs", deviceId, projectKey: `${deviceId}/docs` }];
    const workspace = (id, project_id, name) => ({ id, project_id, name, deviceId, projectKey: `${deviceId}/${project_id}`, workspaceKey: `${deviceId}/${id}`, status: "ready", watched: false, directories: [{ id: "docs-source", is_git: true }] });
    const workspaces = [workspace("current", "build", "navigation-plan"), workspace("release", "docs", "Café 文 release-notes"),
      ...Array.from({ length: 12 }, (_, index) => workspace(`extra-${index}`, "docs", `Release ${String(index).padStart(2, "0")}`))];
    app.App.devices.push({ id: deviceId, name: "Laptop" });
    app.App.deviceFilter = ["nav-device"];
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, projects);
    await cache.writeCached({ deviceId, entityId: "", kind: "workspaces" }, workspaces);
    await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { projects, workspaces, items: [], runs: [] });
    await ui.writeUiRecord(visits.navigationVisitAddress, [
      { kind: "workspace", key: "nav-device/current", at: Date.now() - 1 },
      { kind: "workspace", key: "away-device/release", at: Date.now() - 2 },
    ]);
    window.__navigationPickerFixture = { deviceId, projects, workspaces };
  });
  await page.waitForFunction(() => {
    let ready = false;
    const unsubscribe = window.__layoutModules.feed.subscribeFeed(({ workspaces }) => {
      ready = workspaces.some((row) => row.workspaceKey === "away-device/release");
    });
    unsubscribe();
    return ready;
  });
}

export async function tickNavigationPicker(page, { remove = false } = {}) {
  await page.evaluate(async ({ remove }) => {
    const { cache } = window.__layoutModules;
    const fixture = window.__navigationPickerFixture;
    const { deviceId, projects } = fixture;
    const workspaces = fixture.workspaces.filter((row) => !remove || row.id !== "release").map((row) => row.id === "release" ? { ...row, name: "A renamed release", status: "failed" } : row);
    workspaces.push({ ...workspaces.find((row) => row.project_id === "docs"), id: "new", workspaceKey: `${deviceId}/new`, name: "A newcomer" });
    await cache.writeCached({ deviceId, entityId: "", kind: "workspaces" }, workspaces);
    await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { projects, workspaces, items: [], runs: [] });
  }, { remove });
}

const NAVIGATION_AGENTS = {
  project: [{ id: "late", name: "Late arrival", ageMinutes: 1 }, { id: "quiet", name: "Quiet helper", ageMinutes: 3, watched: false }],
  current: [{ id: "builder", name: "Builder", ageMinutes: 90, working: true, unread_count: 2 }],
  busy: [{ id: "tester", name: "Tester", ageMinutes: 5 }, { id: "shade", name: "Shade", ageMinutes: 2, watched: false }],
  sibling: [{ id: "ghost", name: "Ghost", ageMinutes: 60, watched: false }],
};

/** Put rosters in the cached feed of the project on show. `rosters` replaces
 *  whole rosters by workspace id ("project" is the project's own); `idle`
 *  adds that many workspaces with an agent each, to overflow the menu;
 *  `fields` sets a workspace's own fields by its id. */
export async function seedNavigationAgents(page, { rosters = {}, idle = 0, fields = {} } = {}) {
  const extra = Array.from({ length: idle }, (_, index) => [`idle-${index}`,
    [{ id: `idler-${index}`, name: `Idle agent ${index}`, ageMinutes: 200 + index }]]);
  await page.evaluate(async ([{ project: own, ...byWorkspace }, fields]) => {
    const { cache } = window.__layoutModules;
    const deviceId = "nav-device";
    const address = (kind) => ({ deviceId, entityId: "", kind });
    const projects = (await cache.readCached(address("projects"))).value
      .map((project) => project.id === "build" ? { ...project, entity_id: "run-project" } : project);
    const held = (await cache.readCached(address("workspaces"))).value;
    const workspaces = Object.keys(byWorkspace).map((id) => ({
      ...held[0], name: id, ...held.find((row) => row.id === id),
      id, workspace_id: id, workspaceKey: `${deviceId}/${id}`, entity_id: `run-${id}`, ...fields[id],
    }));
    const roster = (agents) => agents.map(({ ageMinutes, ...agent }) => ({
      provider: "claude", state: "idle", watched: true, unread_count: 0,
      last_message_at: new Date(Date.now() - ageMinutes * 60_000).toISOString(), ...agent,
    }));
    const run = (id, agents) => ({ entity_id: `run-${id}`, run_id: `run-${id}`, project_id: "build", deviceId, projectKey: `${deviceId}/build`, agents: roster(agents) });
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("workspaces"), workspaces);
    await cache.writeCached(address("feed"), { projects, workspaces, items: [],
      runs: [run("project", own), ...Object.entries(byWorkspace).map(([id, agents]) => run(id, agents))] });
  }, [{ ...NAVIGATION_AGENTS, ...Object.fromEntries(extra), ...rosters }, fields]);
}
