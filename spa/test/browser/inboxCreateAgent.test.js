// Making an agent from the Inbox while its roster is late (#245): the real
// modal, router, shell and conversation host, on a device that answers the
// create and nothing else. The roster arrives the way sync delivers it, as a
// cache write.
import { expect, it } from "vitest";
import { hostedShellHtml } from "./hostedChatShell.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const modules = { ...sidePanelModules, changes: "src/core/changeEvents.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

const PLACEMENTS = {
  project: { owner: "project-run", hash: "#/device/dev/project/build?agent=ag-new" },
  workspace: { owner: "workspace-run", hash: "#/device/dev/project/build/workspace/ws/changes?agent=ag-new" },
};

/** Runs in the page: one project and one workspace, each with an agent the
 *  rail falls back to, and a bridge that records what it is asked. */
async function seed() {
  const { app, cache, changes, contexts, feed, layout, shell, ui } = window.__layoutModules;
  const deviceId = "dev";
  const now = new Date().toISOString();
  const agent = (id, name, over) => ({ id, name, topic: "", ordinal: 1, provider: "codex_app_server", state: "live",
    conversation_id: id, watched: true, unread_count: 0, ...over });
  const stamps = { deviceId, project_id: "build", projectKey: "dev/build" };
  const owned = {
    "project-run": { ...stamps, kind: "project", entity_id: "project-run", pinned_agent_id: "pin",
      anchor: now, last_activity: now, agents: [agent("pin", "Coordinator", { project_role: "coordinator" })] },
    "workspace-run": { ...stamps, kind: "workspace", entity_id: "workspace-run", workspace_id: "ws",
      anchor: now, last_activity: now, agents: [agent("watched", "Watched agent")] },
  };
  const project = { ...stamps, id: "build", name: "Build", entity_id: "project-run" };
  const workspace = { ...stamps, id: "ws", workspace_id: "ws", workspaceKey: "dev/ws", name: "Rail", entity_id: "workspace-run",
    status: "ready", managed: true, directories: [] };
  const write = (kind, value, entityId = "", sub) => cache.writeCached({ deviceId, entityId, kind, sub }, value);
  const writeRoster = async (owner, agents = []) => {
    const row = { ...owned[owner], agents: [...owned[owner].agents, ...agents] };
    await write("row", row, owner);
    if (owner === "project-run") await write("project-agents", row, owner);
  };
  window.__roster = (owner) => writeRoster(owner, [agent("ag-new", "New agent", { ordinal: 2, project_role: "worker", topic: "Fresh work" })]);

  window.__asked = [];
  const answers = {
    "project.ensure_conversation": { entity_id: "project-run" },
    "workspace.ensure_conversation": { entity_id: "workspace-run" },
    "agent.add": { agent: { id: "ag-new" } },
    "thread.post": { posted_sequence: 1 },
  };
  const call = (method, params) => {
    window.__asked.push({ method, params });
    return answers[method] ? Promise.resolve(answers[method]) : new Promise(() => {});
  };
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Laptop" }]);
  await write("projects", [project]);
  await write("workspaces", [workspace]);
  await write("feed", { items: Object.values(owned), runs: Object.values(owned), projects: [project], workspaces: [workspace] });
  await write("project-agents-support", { projectWorkers: true });
  for (const owner of Object.keys(owned)) await writeRoster(owner);
  const context = contexts.adoptDeviceSession({ deviceId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
  await changes.greetBridge(async () => ({ api_version: "3.24.0", capabilities: ["agents.projectWorkers"] }), { deviceId,
    install: (selection) => {
      const adapter = selection.create(call);
      contexts.adoptBridgeSelection(context, selection, adapter);
      return adapter;
    } });

  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: innerWidth > 900 ? "two" : "workspace" });
  Object.assign(app.App, { devices: [{ id: deviceId, name: "Laptop", status: "online" }], selectedDeviceId: deviceId, deviceFilter: null, gated: false });
  history.replaceState(null, "", "#/inbox");
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  app.render();
  if (innerWidth <= 900) layout.revealFace("list", { still: true });
}

async function createAgent(page, placement) {
  await page.locator("#inbox-add button").first().click();
  await page.locator('[data-inbox-create="agent"]').click();
  const form = page.locator(".inbox-create-agent");
  await form.locator(`[name=inbox-create-placement][value=${placement}]`).check();
  if (placement === "workspace") await form.locator("[name=workspace]").selectOption("ws");
  await form.locator("[data-create-agent]").click();
  await page.locator("#inbox-create-scrim").waitFor({ state: "detached" });
}

const asked = (page, method) => page.evaluate((name) => window.__asked.filter((one) => one.method === name).map((one) => one.params), method);
const settled = (page) => page.evaluate(() => new Promise((done) => setTimeout(done, 400)));
const place = (page) => page.evaluate(() => location.hash);
const composer = (page) => page.locator("#agent-rail #railinput");

it.each(Object.keys(PLACEMENTS).flatMap((placement) => [
  { placement, form: "desktop", width: 1440, height: 840 },
  { placement, form: "phone", width: 390, height: 760 },
]))("opens the new $placement agent on $form when its roster is late", async ({ placement, form, width, height }) => {
  const { owner, hash } = PLACEMENTS[placement];
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seed);
    await createAgent(page, placement);

    await expect.poll(() => place(page)).toBe(hash);
    await settled(page);
    expect(await composer(page).count()).toBe(0);
    await captureLayout(page, `inbox-create-${placement}-${form}-waiting.png`);

    await page.evaluate((name) => window.__roster(name), owner);
    await composer(page).waitFor({ state: "attached" });
    await settled(page);
    expect(await place(page)).toBe(hash);
    expect(await page.locator("#agent-rail .chat-head-title").textContent()).toBe("Fresh work");
    await captureLayout(page, `inbox-create-${placement}-${form}-arrived.png`);

    await composer(page).evaluate((input) => {
      input.value = "for the new agent";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#agent-rail #railsend").click();
    });
    await expect.poll(() => asked(page, "thread.post")).toHaveLength(1);
    expect((await asked(page, "thread.post"))[0]).toMatchObject({ entity_id: owner, agent_id: "ag-new" });
    expect(await asked(page, "agent.add")).toHaveLength(1);
  }, { width, height });
}, 60_000);

/** An earlier page asked for a workspace and never heard back. */
async function leaveUnfinished() {
  await window.__layoutModules.ui.writeUiRecord({ deviceId: "", entityId: "", kind: "ui-pending", sub: "inbox-create:agents" }, { creates: { "create-1": {
    projectKey: "dev/build", creationId: "create-1", heldAt: 1,
    agent: { placement: "new_workspace", workspaceId: "", workspaceName: "fresh", name: "Rail" },
    workspaceRequest: { operationId: "operation-1", deviceId: "dev", params: { project_id: "build", name: "fresh" } },
  } } });
}

it.each([
  { form: "desktop", width: 1440, height: 840 },
  { form: "phone", width: 390, height: 760 },
])("recovers an unfinished create into an existing workspace on $form", async ({ form, width, height }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seed);
    await page.evaluate(leaveUnfinished);
    await page.locator("#inbox-add button").first().click();
    await page.locator('[data-inbox-create="agent"]').click();
    const dialog = page.locator(".inbox-create");
    const notice = dialog.locator("[data-create-recovery]");
    await notice.waitFor({ state: "visible" });
    const [outer, inner] = [await dialog.boundingBox(), await notice.boundingBox()];
    expect(inner.x).toBeGreaterThanOrEqual(outer.x);
    expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);

    await dialog.locator("[data-create-agent]").click();
    await dialog.locator(".inbox-create-error").waitFor({ state: "visible" });
    await captureLayout(page, `inbox-create-recovery-${form}.png`);
    await dialog.locator("[name=inbox-create-placement][value=workspace]").check();
    await dialog.locator("[name=workspace]").selectOption("ws");
    await dialog.locator("[data-create-agent]").click();
    await expect.poll(() => place(page)).toBe(PLACEMENTS.workspace.hash);
    expect(await asked(page, "workspace.create")).toHaveLength(0);
    expect((await asked(page, "agent.add"))[0]).toMatchObject({ creation_id: "create-1", name: "Rail" });
  }, { width, height });
}, 60_000);
