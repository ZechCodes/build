// Making an agent from the Inbox while its roster is late (#245): the real
// modal, router, shell and conversation host, on a device that answers the
// create and nothing else. The roster arrives the way sync delivers it, as a
// cache write.
import { expect, it } from "vitest";
import { hostedShellHtml } from "./hostedChatShell.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const modules = { ...sidePanelModules, changes: "src/core/changeEvents.js", toolbar: "src/core/toolbar.js" };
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
  const made = (over) => agent("ag-new", "New agent", { ordinal: 2, project_role: "worker", conversation_id: "chat-new",
    thread_id: "thread-new", thread_generation_revision: 1, ...over });
  window.__roster = (owner) => writeRoster(owner, [made({ topic: "Fresh work" })]);
  // A roster read before the agent was made, landing after it.
  window.__staleRoster = (owner) => writeRoster(owner);

  window.__asked = [];
  const answers = {
    "project.ensure_conversation": { entity_id: "project-run" },
    "workspace.ensure_conversation": { entity_id: "workspace-run" },
    "workspace.create": { workspace: { ...workspace, id: "cut", workspace_id: "cut", workspaceKey: "dev/cut", name: "Cut for this", entity_id: "cut-run" } },
    "agent.add": { created: true, agent: made() },
    "thread.post": { posted_sequence: 1 },
  };
  const call = (method, params) => {
    window.__asked.push({ method, params });
    if (method === "agent.add") window.__onCreated?.();
    if (method === "workspace.ensure_conversation" && params.workspace_id === "cut") return Promise.resolve({ entity_id: "cut-run" });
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
const sendButton = (page) => page.locator("#agent-rail #railsend");

/** How late the roster is in these tests. Controls that wait for it cannot be
 *  on screen sooner. */
const ROSTER_DELAY_MS = 5000;

/** Runs in the page: note when `agent.add` answers and when the open chat first
 *  shows a composer that can be written in, and deliver the roster `delay` after
 *  the answer. */
function startClock({ owner, delay }) {
  const started = performance.now();
  const since = () => Math.round(performance.now() - started);
  window.__clock = { created: null, composer: null };
  window.__onCreated = () => {
    window.__clock.created = since();
    setTimeout(() => window.__roster(owner), delay);
  };
  const editable = (input) => input?.getBoundingClientRect().height > 0 && !input.disabled && !input.readOnly;
  const look = () => {
    if (location.hash.includes("ag-new") && editable(document.querySelector("#agent-rail #railinput"))) window.__clock.composer = since();
    else requestAnimationFrame(look);
  };
  look();
}

async function openInbox(page, basePath) {
  page.setDefaultTimeout(8000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
  await loadChatOverviewModules(page, basePath, modules);
  await page.evaluate(seed);
}

const FORMS = [
  { form: "desktop", width: 1440, height: 840 },
  { form: "phone", width: 390, height: 760 },
];
const CASES = Object.keys(PLACEMENTS).flatMap((placement) => FORMS.map((form) => ({ placement, ...form })));

it.each(CASES)("offers the new $placement agent's composer on $form before its late roster", async ({ placement, form, width, height }) => {
  const { owner, hash } = PLACEMENTS[placement];
  await session.withPage(async ({ page, basePath }) => {
    await openInbox(page, basePath);
    await page.evaluate(startClock, { owner, delay: ROSTER_DELAY_MS });
    await createAgent(page, placement);
    await expect.poll(() => place(page)).toBe(hash);
    await settled(page);
    await captureLayout(page, `inbox-create-${placement}-${form}-waiting.png`);
    await expect.poll(() => page.evaluate(() => window.__clock.composer), { timeout: 8000 }).not.toBeNull();
    const { created, composer: shown } = await page.evaluate(() => window.__clock);
    console.info(`${placement}, ${form}: agent.add answered at ${created} ms; editable composer ${shown - created} ms later; roster ${ROSTER_DELAY_MS} ms later`);
    expect(shown - created).toBeLessThan(ROSTER_DELAY_MS / 2);
  }, { width, height });
}, 60_000);

it.each(CASES)("writes to the new $placement agent on $form while its roster is late", async ({ placement, form, width, height }) => {
  const { owner, hash } = PLACEMENTS[placement];
  await session.withPage(async ({ page, basePath }) => {
    await openInbox(page, basePath);
    await createAgent(page, placement);
    await expect.poll(() => place(page)).toBe(hash);
    await composer(page).fill("for the new agent");
    // The list it is not on yet is read again, and does not move the reader.
    await page.evaluate((name) => window.__staleRoster(name), owner);
    await settled(page);
    expect(await place(page)).toBe(hash);
    expect(await composer(page).inputValue()).toBe("for the new agent");

    await page.evaluate((name) => window.__roster(name), owner);
    await expect.poll(() => page.locator("#agent-rail .chat-head-title").textContent()).toBe("Fresh work");
    await settled(page);
    expect(await place(page)).toBe(hash);
    expect(await composer(page).inputValue()).toBe("for the new agent");
    await captureLayout(page, `inbox-create-${placement}-${form}-arrived.png`);

    await sendButton(page).click();
    await expect.poll(() => asked(page, "thread.post")).toHaveLength(1);
    expect((await asked(page, "thread.post"))[0]).toMatchObject({ entity_id: owner, agent_id: "ag-new" });
    expect(await asked(page, "agent.add")).toHaveLength(1);
  }, { width, height });
}, 60_000);

it.each(CASES)("sends to the new $placement agent on $form before any roster names it", async ({ placement, width, height }) => {
  const { owner } = PLACEMENTS[placement];
  await session.withPage(async ({ page, basePath }) => {
    await openInbox(page, basePath);
    await createAgent(page, placement);
    await composer(page).fill("sent at once");
    await sendButton(page).click();
    await expect.poll(() => asked(page, "thread.post")).toHaveLength(1);
    expect((await asked(page, "thread.post"))[0]).toMatchObject({ entity_id: owner, agent_id: "ag-new" });
    // The roster landing on the sent message neither repeats it nor makes another agent.
    await page.evaluate((name) => window.__roster(name), owner);
    await settled(page);
    expect(await asked(page, "thread.post")).toHaveLength(1);
    expect(await asked(page, "agent.add")).toHaveLength(1);
  }, { width, height });
}, 60_000);

/** A link this device knows nothing about: the id alone confirms no one. */
it.each(CASES)("holds the message for a linked $placement agent on $form until the roster names it", async ({ placement, form, width, height }) => {
  const { owner, hash } = PLACEMENTS[placement];
  await session.withPage(async ({ page, basePath }) => {
    await openInbox(page, basePath);
    await page.evaluate((link) => { location.hash = link; }, hash);
    await composer(page).fill("words for the linked agent");
    await settled(page);
    expect(await sendButton(page).isDisabled()).toBe(true);
    await composer(page).press("Control+Enter");
    await captureLayout(page, `linked-agent-${placement}-${form}-waiting.png`);
    expect(await asked(page, "thread.post")).toEqual([]);
    expect(await asked(page, "agent.add")).toEqual([]);

    await page.evaluate((name) => window.__roster(name), owner);
    await expect.poll(() => sendButton(page).isDisabled()).toBe(false);
    expect(await composer(page).inputValue()).toBe("words for the linked agent");
    expect(await composer(page).evaluate((input) => document.activeElement === input)).toBe(true);
    expect(await page.locator("#agent-rail .rail-chat-loading").count()).toBe(0);
    await sendButton(page).click();
    await expect.poll(() => asked(page, "thread.post")).toHaveLength(1);
    expect((await asked(page, "thread.post"))[0]).toMatchObject({ entity_id: owner, agent_id: "ag-new" });
    expect(await asked(page, "agent.add")).toEqual([]);
  }, { width, height });
}, 60_000);

const OTHER_AGENT = { project: "pin", workspace: "watched" };

it.each(CASES)("leaves the reader with the agent they switched to from a linked $placement agent on $form", async ({ placement, width, height }) => {
  const { owner, hash } = PLACEMENTS[placement];
  const elsewhere = hash.replace("ag-new", OTHER_AGENT[placement]);
  await session.withPage(async ({ page, basePath }) => {
    const go = (link) => page.evaluate((to) => { location.hash = to; }, link);
    await openInbox(page, basePath);
    await go(hash);
    await composer(page).fill("for the linked agent");
    await composer(page).press("Enter");
    await composer(page).press("Control+Enter");
    const held = await composer(page).inputValue();
    expect(held.trim()).toBe("for the linked agent");

    await go(elsewhere);
    await expect.poll(() => composer(page).inputValue()).toBe("");
    await expect.poll(() => sendButton(page).getAttribute("title")).toBe("Send message");
    await composer(page).fill("for the other agent");

    await page.evaluate((name) => window.__roster(name), owner);
    await settled(page);
    expect(await place(page)).toBe(elsewhere);
    expect(await composer(page).inputValue()).toBe("for the other agent");
    expect(await composer(page).evaluate((input) => document.activeElement === input)).toBe(true);

    await go(hash);
    await expect.poll(() => composer(page).inputValue()).toBe(held);
    expect(await asked(page, "thread.post")).toEqual([]);
    expect(await asked(page, "agent.add")).toEqual([]);
    await sendButton(page).click();
    await expect.poll(() => asked(page, "thread.post")).toHaveLength(1);
    expect((await asked(page, "thread.post"))[0]).toMatchObject({ entity_id: owner, agent_id: "ag-new" });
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

/** The Agents menu's New agent button (#445) opens the same form over the page
 *  on screen. */
const MENU_STARTS = [
  { placement: "project", title: "the project", from: "#/device/dev/project/build/workspace/ws/changes", owner: "project-run", hash: PLACEMENTS.project.hash },
  { placement: "workspace", title: "an existing workspace", from: "#/device/dev/project/build", owner: "workspace-run", hash: PLACEMENTS.workspace.hash },
  { placement: "new_workspace", title: "a new workspace", from: "#/device/dev/project/build", owner: "cut-run",
    hash: "#/device/dev/project/build/workspace/cut/changes?agent=ag-new" },
];
const MENU_FORMS = [...FORMS, { form: "narrow phone", width: 320, height: 640 }];

async function openMenuForm(page, from) {
  await page.evaluate(async (link) => {
    location.hash = link;
    await window.__layoutModules.toolbar.initToolbar();
    if (innerWidth <= 900) window.__layoutModules.layout.setPanelOpen(false);
  }, from);
  await page.locator('#toolbar [data-select="agents"]').click();
  await page.locator(".tb-picker [data-start-agent]").click();
  const form = page.locator(".inbox-create-agent");
  await form.waitFor();
  return form;
}

it.each(MENU_STARTS.flatMap((start) => MENU_FORMS.map((form) => ({ ...start, ...form }))))(
  "makes an agent in $title from the Agents menu on a $form", async ({ placement, from, owner, hash, form: device, width, height }) => {
    await session.withPage(async ({ page, basePath }) => {
      await openInbox(page, basePath);
      const form = await openMenuForm(page, from);
      expect(await form.locator("[name=inbox-create-placement]:checked").inputValue()).toBe("project");
      const choice = form.locator(`[name=inbox-create-placement][value=${placement}]`);
      await choice.check();
      if (placement === "workspace") await form.locator("[name=workspace]").selectOption("ws");
      if (placement === "new_workspace") await form.locator("[name=workspace-label]").fill("Cut for this");
      await captureLayout(page, `agents-menu-form-${placement}-${device.replace(" ", "-")}.png`);
      await form.locator("[data-create-agent]").click();
      await expect.poll(() => place(page)).toBe(hash);
      expect((await asked(page, "agent.add"))[0]).toMatchObject({ entity_id: owner });
      expect(await asked(page, "workspace.create")).toHaveLength(placement === "new_workspace" ? 1 : 0);
      await composer(page).waitFor({ state: "visible" });
    }, { width, height });
  }, 60_000);

it.each(MENU_FORMS)("gives the focus back to Agents when the form is closed on a $form", async ({ width, height }) => {
  await session.withPage(async ({ page, basePath }) => {
    await openInbox(page, basePath);
    await openMenuForm(page, "#/device/dev/project/build");
    await page.keyboard.press("Escape");
    await page.locator("#inbox-create-scrim").waitFor({ state: "detached" });
    expect(await page.locator('#toolbar [data-select="agents"]').evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await asked(page, "agent.add")).toEqual([]);
  }, { width, height });
}, 60_000);
