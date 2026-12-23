// Choosing an agent in the Agents menu (#405), on the production page: the real
// toolbar, router, shell, layout controller and conversation host over cached
// records. Navigation settles through real hashchange events, which is where a
// phone's one panel used to hide the conversation it had just opened.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const body = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];
const modules = { ...sidePanelModules, toolbar: "src/core/toolbar.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

const PROJECT = "#/device/dev/project/build";
const PAYMENTS = `${PROJECT}/workspace/payments/changes`;
const LANDING = `${PROJECT}/workspace/landing/changes`;
const LONG_NAME = "Landing page copy, pricing table and sign-up form rewrite for the spring release";
const PHONE = { width: 390, height: 760 };
const DESKTOP = { width: 1440, height: 840 };

/** Runs in the page: a project and three workspaces, each agent with a cached
 *  thread that names it. `projectAgents` false leaves the project with none. */
async function seed({ hash, projectAgents, longName }) {
  const { app, cache, contexts, feed, layout, shell, toolbar, ui } = window.__layoutModules;
  const deviceId = "dev";
  const now = new Date().toISOString();
  const stamps = { deviceId, project_id: "build", projectKey: "dev/build" };
  const agent = (id, name, over) => ({ id, name, topic: name, ordinal: 1, provider: "codex", state: "live",
    watched: true, unread_count: 0, ...over });
  const coordinators = [agent("coordinator", "Coordinator"), agent("planner", "Planner", { ordinal: 2, project_role: "worker" })];
  const roster = (entityId, agents, over) => ({ ...stamps, entity_id: entityId, anchor: now, last_activity: now, agents, ...over });
  const rosters = [
    roster("project-run", projectAgents ? coordinators : [], { kind: "project", pinned_agent_id: projectAgents ? "coordinator" : null }),
    roster("payments-run", [agent("builder", "Builder"), agent("checker", "Checker", { ordinal: 2 })], { kind: "workspace", workspace_id: "payments" }),
    roster("landing-run", [agent("writer", "Writer")], { kind: "workspace", workspace_id: "landing" }),
    roster("stuck-run", [], { kind: "workspace", workspace_id: "stuck" }),
  ];
  const workspace = (id, name, status = "ready") => ({ ...stamps, id, workspace_id: id, workspaceKey: `dev/${id}`, name, status,
    entity_id: `${id}-run`, managed: true, directories: [] });
  const workspaces = [workspace("payments", "Payment work"), workspace("landing", longName),
    workspace("stuck", "Old import", "recovery_blocked")];
  const projects = [{ ...stamps, id: "build", name: "Build", entity_id: "project-run" }];
  const write = (kind, value, entityId = "", sub) => cache.writeCached({ deviceId, entityId, kind, sub }, value);
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Laptop" }]);
  await write("projects", projects);
  await write("workspaces", workspaces);
  await write("feed", { items: rosters, runs: rosters, projects, workspaces });
  await write("project-agents-support", { projectWorkers: true });
  for (const row of rosters) {
    await write("row", row, row.entity_id);
    if (row.kind === "project") await write("project-agents", row, row.entity_id);
    for (const { id, name } of row.agents) {
      await write("thread", { items: [{ type: "message", data: { sequence: 1, role: "agent", body: `${name} reporting` } }],
        deliveredSequence: 1 }, row.entity_id, id);
    }
  }
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: innerWidth > 900 ? "two" : "workspace" });
  Object.assign(app.App, { devices: [{ id: deviceId, name: "Laptop", status: "online" }], selectedDeviceId: deviceId,
    deviceFilter: null, gated: false });
  contexts.knownDeviceContext(deviceId);
  history.replaceState(null, "", hash);
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  await toolbar.initToolbar();
  app.render();
}

const settled = (page) => page.evaluate(() => new Promise((done) => setTimeout(done, 500)));
const agentsButton = (page) => page.locator('#toolbar [data-select="agents"]');
const menu = (page) => page.locator(".tb-picker");
const agentRow = (page, name) => menu(page).locator(".tb-agent-row", { hasText: name });
const hashOf = (page) => page.evaluate(() => location.hash);

async function onPage({ hash = PROJECT, projectAgents = true, ...viewport }, check) {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, body, { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seed, { hash, projectAgents, longName: LONG_NAME });
    await agentsButton(page).waitFor();
    await settled(page);
    await check(page);
  }, viewport);
}

async function chooseAgent(page, name) {
  await agentsButton(page).click();
  await agentRow(page, name).click();
  await settled(page);
}

/** The conversation as the reader sees it: its words are what is on top in the
 *  middle of the message, not merely in the document. */
const seenOnTop = (locator) => locator.evaluate((node) => {
  const box = node.getBoundingClientRect();
  const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return Boolean(top && (node.contains(top) || top.contains(node)));
});

async function expectVisibleChat(page, name) {
  const words = page.locator("#agent-rail").getByText(`${name} reporting`);
  await words.waitFor({ state: "visible" });
  expect(await seenOnTop(words)).toBe(true);
  expect(await page.locator("#conversation-host").evaluate((host) => host.contains(document.activeElement))).toBe(true);
}

const rerender = async (page) => {
  await page.evaluate(() => window.__layoutModules.app.render());
  await settled(page);
};

const CHOICES = [
  { choice: "a workspace agent from the project", from: PROJECT, name: "Builder", lands: `${PAYMENTS}?agent=builder` },
  { choice: "an agent in another workspace", from: LANDING, name: "Builder", lands: `${PAYMENTS}?agent=builder` },
  { choice: "a project agent from a workspace", from: PAYMENTS, name: "Planner", lands: `${PROJECT}?agent=planner` },
  { choice: "an agent of the workspace on screen", from: PAYMENTS, name: "Checker", lands: `${PAYMENTS}?agent=checker` },
  { choice: "an agent of the project on screen", from: PROJECT, name: "Coordinator", lands: `${PROJECT}?agent=coordinator` },
];

it.each(CHOICES)("shows the chat on a phone after choosing $choice", async ({ from, name, lands }) => {
  await onPage({ ...PHONE, hash: from }, async (page) => {
    await chooseAgent(page, name);
    expect(await hashOf(page)).toBe(lands);
    await expectVisibleChat(page, name);
    await rerender(page);
    await expectVisibleChat(page, name);
    expect(await hashOf(page)).toBe(lands);
    // The owner is the page underneath, for when the panel goes away.
    await page.locator("[data-panel-close]:visible").first().click();
    await settled(page);
    expect(await hashOf(page)).toBe(lands);
    expect(await agentsButton(page).isVisible()).toBe(true);
  });
}, 60_000);

it("brings the same agent's chat back on a phone after it was put away", async () => {
  await onPage({ ...PHONE, hash: PAYMENTS }, async (page) => {
    for (const name of ["Builder", "Builder", "Checker", "Builder"]) {
      await chooseAgent(page, name);
      await expectVisibleChat(page, name);
      await page.locator("[data-panel-close]:visible").first().click();
      await settled(page);
    }
    await chooseAgent(page, "Builder");
    await expectVisibleChat(page, "Builder");
    await captureLayout(page, "agents-menu-chat-phone.png");
  });
}, 60_000);

it.each(CHOICES)("shows the chat beside its page on a desktop after choosing $choice", async ({ from, name, lands }) => {
  await onPage({ ...DESKTOP, hash: from }, async (page) => {
    await chooseAgent(page, name);
    expect(await hashOf(page)).toBe(lands);
    await expectVisibleChat(page, name);
  });
}, 60_000);

it("stays put when the page refuses to be left, and shows the chat once it agrees", async () => {
  await onPage({ ...PHONE, hash: LANDING }, async (page) => {
    await page.evaluate(() => { window.__layoutModules.app.App.routeLeaveGuard = async () => Boolean(window.__mayLeave); });
    await chooseAgent(page, "Builder");
    expect(await hashOf(page)).toBe(LANDING);
    expect(await page.locator("#conversation-host").isVisible()).toBe(false);
    // The refused choice is spent: a later stand does not open it.
    await rerender(page);
    expect(await page.locator("#conversation-host").isVisible()).toBe(false);
    await page.evaluate(() => {
      window.__mayLeave = true;
      window.__layoutModules.app.App.routeLeaveGuard = async () => true;
    });
    await chooseAgent(page, "Builder");
    expect(await hashOf(page)).toBe(`${PAYMENTS}?agent=builder`);
    await expectVisibleChat(page, "Builder");
  });
}, 60_000);

const newAgentIn = (page, name) => menu(page).getByRole("link", { name: `Add an agent to ${name}`, exact: true });
const composer = (page) => page.locator("#agent-rail #railinput");

const STARTS = [
  { place: "this workspace", from: PAYMENTS, owner: "Payment work", lands: `${PAYMENTS}?newAgent=1` },
  { place: "another workspace", from: LANDING, owner: "Payment work", lands: `${PAYMENTS}?newAgent=1` },
  { place: "the project from a workspace", from: LANDING, owner: "Build", lands: `${PROJECT}?newAgent=1` },
  { place: "a project with no agents", from: PROJECT, owner: "Build", lands: `${PROJECT}?newAgent=1`, projectAgents: false },
];
const FORMS = [{ form: "phone", ...PHONE }, { form: "desktop", ...DESKTOP }];

it.each(STARTS.flatMap((start) => FORMS.map((form) => ({ ...start, ...form }))))(
  "opens a new agent's composer for $place on a $form", async ({ from, owner, lands, projectAgents, width, height }) => {
    await onPage({ width, height, hash: from, projectAgents }, async (page) => {
      await agentsButton(page).click();
      await newAgentIn(page, owner).click();
      await settled(page);
      expect(await hashOf(page)).toBe(lands);
      await composer(page).waitFor({ state: "visible" });
      expect(await seenOnTop(composer(page))).toBe(true);
      await rerender(page);
      expect(await seenOnTop(composer(page))).toBe(true);
    });
  }, 60_000);

it("offers no new agent where a workspace takes none", async () => {
  await onPage({ ...PHONE, hash: PROJECT }, async (page) => {
    await agentsButton(page).click();
    expect(await newAgentIn(page, "Payment work").count()).toBe(1);
    expect(await newAgentIn(page, "Old import").count()).toBe(0);
  });
});

it.each([["phone-320", { width: 320, height: 640 }], ["phone-390", PHONE], ["desktop", DESKTOP]])(
  "keeps every workspace name on one line with room for its controls at %s", async (form, viewport) => {
    await onPage({ ...viewport, hash: PAYMENTS }, async (page) => {
      await agentsButton(page).click();
      const long = menu(page).locator(".tb-workspace-group .mt", { hasText: "Landing page copy" });
      expect(await long.getAttribute("title")).toBe(LONG_NAME);
      const line = await long.evaluate((node) => ({ height: node.getBoundingClientRect().height,
        lineHeight: Number.parseFloat(getComputedStyle(node).fontSize) * 2, clipped: node.scrollWidth > node.clientWidth,
        ellipsis: getComputedStyle(node).textOverflow, width: node.clientWidth }));
      expect(line.height).toBeLessThan(line.lineHeight);
      expect(line).toMatchObject({ clipped: true, ellipsis: "ellipsis" });
      expect(line.width).toBeGreaterThan(80);
      for (const control of await menu(page).locator("[data-new-agent], [data-workspace]").all()) {
        const box = await control.boundingBox();
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      }
      expect(await menu(page).innerText()).not.toMatch(/\bready\b|\bOpen\b/);
      await captureLayout(page, `agents-menu-${form}.png`);
    });
  });
