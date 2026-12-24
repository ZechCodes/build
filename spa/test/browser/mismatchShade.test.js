// The side that does not match is greyed (#470), on the production page: the
// real toolbar, router, shell, layout and conversation host over cached records.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const body = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];
const modules = { ...sidePanelModules, toolbar: "src/core/toolbar.js", conversation: "src/core/conversationHost.js", conversations: "src/core/inboxConversations.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

const PROJECT = "#/device/dev/project/build";
const PAYMENTS = `${PROJECT}/workspace/payments/changes`;
const LANDING = `${PROJECT}/workspace/landing/changes`;
const SITE = "#/device/dev/project/site";
const LAPTOP = { width: 1440, height: 900, layoutMode: "two" };
const IPAD = { width: 1180, height: 820, layoutMode: "one" };
const IPAD_UPRIGHT = { width: 820, height: 1180, layoutMode: "workspace" };
const PHONE = { width: 390, height: 760, layoutMode: "workspace" };

/** Runs in the page: two projects with their workspaces and tasks, each agent with a cached
 *  thread that names it. */
async function seed({ hash, layoutMode, theme }) {
  const { app, cache, contexts, feed, layout, shell, toolbar, ui } = window.__layoutModules;
  const deviceId = "dev";
  const now = new Date().toISOString();
  const stamps = { deviceId, project_id: "build", projectKey: "dev/build" };
  const site = { project_id: "site", projectKey: "dev/site" };
  const agent = (id, name, over) => ({ id, name, topic: name, ordinal: 1, provider: "codex", state: "live",
    watched: true, unread_count: 0, ...over });
  const coordinators = [agent("coordinator", "Coordinator"), agent("planner", "Planner", { ordinal: 2, project_role: "worker" })];
  const roster = (entityId, agents, over) => ({ ...stamps, entity_id: entityId, anchor: now, last_activity: now, agents, ...over });
  const rosters = [
    roster("project-run", coordinators, { kind: "project", pinned_agent_id: "coordinator" }),
    roster("payments-run", [agent("builder", "Builder"), agent("checker", "Checker", { ordinal: 2 })], { kind: "workspace", workspace_id: "payments" }),
    roster("landing-run", [agent("writer", "Writer")], { kind: "workspace", workspace_id: "landing" }),
    roster("docs-run", [agent("editor", "Editor")], { kind: "workspace", workspace_id: "docs", ...site }),
  ];
  const workspace = (id, name, over) => ({ ...stamps, id, workspace_id: id, workspaceKey: `dev/${id}`, name, status: "ready",
    entity_id: `${id}-run`, managed: true, directories: [], ...over });
  const workspaces = [workspace("payments", "Payment work"), workspace("landing", "Landing page"), workspace("docs", "Docs", site)];
  const projects = [{ ...stamps, id: "build", name: "Build", entity_id: "project-run" }, { ...stamps, ...site, id: "site", name: "Website" }];
  const write = (kind, value, entityId = "", sub) => cache.writeCached({ deviceId, entityId, kind, sub }, value);
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Laptop" }]);
  await write("projects", projects);
  await write("workspaces", workspaces);
  await write("feed", { items: rosters, runs: rosters, projects, workspaces });
  const task = (id, number, title, over) => ({ id, number, title, status: "todo", state: "open", body: "", created_at: now, updated_at: now, ...over });
  await write("tracker-tasks", { columns: [], tasks: [
    task("fix-login", 12, "Fix the login form", { status: "in_progress", assignee: { kind: "agent", agent_id: "builder" } }),
    task("spare", 13, "Nobody has this one")] }, "build");
  await write("tracker-tasks", { columns: [], tasks: [] }, "site");
  await write("project-agents-support", { projectWorkers: true });
  for (const row of rosters) {
    await write("row", row, row.entity_id);
    if (row.kind === "project") await write("project-agents", row, row.entity_id);
    for (const { id, name } of row.agents) {
      await write("thread", { items: [{ type: "message", data: { sequence: 1, role: "agent", body: `${name} reporting` } }],
        deliveredSequence: 1 }, row.entity_id, id);
    }
  }
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: layoutMode });
  Object.assign(app.App, { devices: [{ id: deviceId, name: "Laptop", status: "online" }], selectedDeviceId: deviceId,
    deviceFilter: null, gated: false });
  contexts.knownDeviceContext(deviceId);
  document.documentElement.dataset.theme = theme;
  history.replaceState(null, "", hash);
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  await toolbar.initToolbar();
  app.render();
}

const settled = (page) => page.evaluate(() => new Promise((done) => setTimeout(done, 400)));
const hashOf = (page) => page.evaluate(() => location.hash);
const pageShade = (page) => page.locator("#view > .mismatch-shade");
const chatShade = (page) => page.locator("#conversation-host > .mismatch-shade");
const choice = (shade, words) => shade.locator("[data-shade-choice]", { hasText: words });
const note = (shade) => shade.locator("[data-shade-switch]");
const focusIn = (page, selector) => page.evaluate((at) => Boolean(document.querySelector(at)?.contains(document.activeElement)), selector);

async function onPage({ hash = LANDING, layoutMode, theme = "light", ...viewport }, check) {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(6000);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
    await mountLayout(page, body, { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seed, { hash, layoutMode, theme });
    await page.locator('#toolbar [data-select="agents"]').waitFor();
    await settled(page);
    await check(page);
  }, viewport);
}

/** Open a chat the way a row of the list does: the page stays where it is. */
async function openChat(page, name) {
  await page.evaluate(async (wanted) => {
    const { cache, conversation, conversations } = window.__layoutModules;
    const feed = (await cache.readCached({ deviceId: "dev", entityId: "", kind: "feed" })).value;
    conversation.openConversation(conversations.everyAgentRow(feed).find((row) => row.name === wanted));
  }, name);
  await settled(page);
}

async function openTask(page, taskId) {
  await page.evaluate((id) => window.__layoutModules.conversation.openConversation({
    kind: "task", key: `task:${id}`, taskId: id, deviceId: "dev", projectId: "build", projectKey: "dev/build",
    route: { name: "trackerTask", deviceId: "dev", projectId: "build", taskId: id } }), taskId);
  await settled(page);
}

async function expectGreyed(page, side) {
  expect({ page: await pageShade(page).isVisible(), chat: await chatShade(page).isVisible() })
    .toEqual({ page: side === "page", chat: side === "chat" });
}

const FORMS = [["laptop", LAPTOP], ["ipad", IPAD], ["ipad-upright", IPAD_UPRIGHT]];
const SHOTS = FORMS.flatMap(([form, size]) => ["light", "dark"].map((theme) => ({ form, size, theme })));

it.each(SHOTS)("greys the page, then the chat, at $form in $theme", async ({ form, size, theme }) => {
  await onPage({ ...size, theme }, async (page) => {
    await expectGreyed(page, null);
    await openChat(page, "Builder");
    await expectGreyed(page, "page");
    expect(await pageShade(page).locator("[data-shade-choice]").allInnerTexts()).toEqual([
      expect.stringMatching(/^Task\s+#12 Fix the login form$/), expect.stringMatching(/^Project\s+Build$/), expect.stringMatching(/^Workspace\s+Payment work$/)]);
    expect(await note(pageShade(page)).innerText()).toBe("Switch to Landing page");
    await captureLayout(page, `mismatch-page-greyed-${form}-${theme}.png`);

    await note(pageShade(page)).click();
    await settled(page);
    await expectGreyed(page, "chat");
    expect(await hashOf(page)).toBe(LANDING);
    expect(await focusIn(page, "#root")).toBe(true);
    expect(await chatShade(page).locator("[data-shade-choice]").allInnerTexts()).toEqual([
      expect.stringMatching(/^Project agent\s+Coordinator$/), expect.stringMatching(/^Workspace agent\s+Writer$/), "Another agent"]);
    expect(await note(chatShade(page)).innerText()).toBe("Switch to Builder");
    for (const button of await chatShade(page).locator("button").all()) {
      expect(await button.evaluate((node) => { const box = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)); })).toBe(true);
    }
    await captureLayout(page, `mismatch-chat-greyed-${form}-${theme}.png`);

    await note(chatShade(page)).click();
    await settled(page);
    await expectGreyed(page, "page");
    expect(await focusIn(page, "#conversation-host")).toBe(true);
  });
}, 60_000);

it.each([["Task", `${PROJECT}/tasks/fix-login`], ["Project", PROJECT], ["Workspace", `${PAYMENTS}?agent=builder`]])(
  "opens the chat's %s and leaves the chat up", async (words, lands) => {
    for (const size of [LAPTOP, IPAD_UPRIGHT]) {
      await onPage(size, async (page) => {
        await openChat(page, "Builder");
        await page.locator("#railinput").fill("half a thought");
        await choice(pageShade(page), words).first().click();
        await settled(page);
        expect(await hashOf(page)).toContain(lands);
        await expectGreyed(page, null);
        expect(await page.locator("#conversation-host").isVisible()).toBe(true);
        expect(await page.locator("#railinput").inputValue()).toBe("half a thought");
        expect(await focusIn(page, "#view")).toBe(true);
      });
    }
  }, 60_000);

it.each([["Project agent", "Coordinator"], ["Workspace agent", "Writer"]])("opens the page's %s", async (words, name) => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    await note(pageShade(page)).click();
    await choice(chatShade(page), words).click();
    await settled(page);
    await expectGreyed(page, null);
    await page.locator("#agent-rail").getByText(`${name} reporting`).waitFor();
    expect(await hashOf(page)).toContain(LANDING);
    expect(await focusIn(page, "#conversation-host")).toBe(true);
  });
}, 60_000);

it.each([["Writer", LANDING], ["Checker", PAYMENTS]])("picks %s from the agent menu without leaving a mismatch", async (name, lands) => {
  for (const size of [LAPTOP, IPAD_UPRIGHT]) {
    await onPage(size, async (page) => {
      await openChat(page, "Builder");
      await note(pageShade(page)).click();
      await choice(chatShade(page), "Another agent").click();
      const menu = page.locator(".tb-picker");
      expect(await menu.locator(".tb-filter").evaluate((node) => node === document.activeElement)).toBe(true);
      await captureLayout(page, `mismatch-menu-${size.width}.png`);
      await menu.locator(".tb-agent-row", { hasText: name }).click();
      await settled(page);
      expect(await hashOf(page)).toContain(lands);
      await expectGreyed(page, null);
      await page.locator("#agent-rail").getByText(`${name} reporting`).waitFor();
      expect(await focusIn(page, "#conversation-host")).toBe(true);
    });
  }
}, 60_000);

it("takes the first press for itself, and only a press, typing or a tab turns to a side", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    const agents = await page.locator('#toolbar [data-select="agents"]').boundingBox();
    const [x, y] = [agents.x + agents.width / 2, agents.y + agents.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, 200);
    await settled(page);
    await expectGreyed(page, "page");
    // Straight over the Agents button: the shade answers, the button does not.
    await page.mouse.click(x, y);
    await settled(page);
    await expectGreyed(page, "chat");
    expect(await page.locator(".tb-picker").count()).toBe(0);
    // Under the live chat's own composer the same press only switches back.
    const chat = await page.locator("#conversation-host").boundingBox();
    await page.mouse.click(chat.x + chat.width / 2, chat.y + chat.height - 12);
    await settled(page);
    await expectGreyed(page, "page");
  });
}, 60_000);

it("is walked by keyboard: the greyed side is out of reach and focus follows the switch", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    const reached = await page.evaluate(() => [...document.querySelectorAll("#view > :not(.mismatch-shade)")].every((node) => node.inert));
    expect(reached).toBe(true);
    expect(await pageShade(page).getAttribute("role")).toBe("group");
    await note(pageShade(page)).focus();
    await page.keyboard.press("Enter");
    await settled(page);
    await expectGreyed(page, "chat");
    expect(await focusIn(page, "#root")).toBe(true);
    expect(await page.evaluate(() => document.querySelectorAll("#view > [inert]:not(.mismatch-shade)").length)).toBe(0);
    await choice(chatShade(page), "Workspace agent").focus();
    await page.keyboard.press("Enter");
    await settled(page);
    await expectGreyed(page, null);
    expect(await focusIn(page, "#conversation-host")).toBe(true);
  });
}, 60_000);

it("greys the chat after the page moves away from it, and never between matching places", async () => {
  await onPage({ ...LAPTOP, hash: PAYMENTS }, async (page) => {
    await openChat(page, "Builder");
    await expectGreyed(page, null);
    await page.evaluate(() => {
      window.__shown = 0;
      const look = () => { if (document.querySelector(".mismatch-shade:not([hidden])")) window.__shown += 1; requestAnimationFrame(look); };
      look();
    });
    const move = async (hash) => {
      await page.evaluate((to) => { location.hash = to; }, hash);
      await settled(page);
    };
    await move(PROJECT);
    await move(PAYMENTS);
    expect(await page.evaluate(() => window.__shown)).toBe(0);
    await move(SITE);
    await expectGreyed(page, "chat");
    expect(await chatShade(page).locator("[data-shade-choice]").allInnerTexts()).toEqual(["Another agent"]);
    await move("#/account");
    await expectGreyed(page, null);
  });
}, 60_000);

it("places an open task with its project and its agent's workspace", async () => {
  await onPage({ ...LAPTOP, hash: PAYMENTS }, async (page) => {
    await openTask(page, "fix-login");
    await expectGreyed(page, null);
    await openTask(page, "spare");
    await expectGreyed(page, "page");
    expect(await choice(pageShade(page), "Task").first().innerText()).toMatch(/#13 Nobody has this one/);
    await choice(pageShade(page), "Task").first().click();
    await settled(page);
    expect(await hashOf(page)).toContain("spare");
    await expectGreyed(page, null);
  });
}, 60_000);

it("greys the page beside a floating panel only where both fit", async () => {
  await onPage({ ...IPAD_UPRIGHT, width: 740 }, async (page) => {
    await openChat(page, "Builder");
    await expectGreyed(page, "page");
    const card = await pageShade(page).locator(".shade-card").boundingBox();
    const panel = await page.locator("#side-panel").boundingBox();
    expect(card.x).toBeGreaterThanOrEqual(panel.x + panel.width);
    expect(card.x + card.width).toBeLessThanOrEqual(740);
    await note(pageShade(page)).click();
    await settled(page);
    await expectGreyed(page, "chat");
  });
  await onPage({ ...IPAD_UPRIGHT, width: 739 }, async (page) => {
    await openChat(page, "Builder");
    await expectGreyed(page, null);
  });
}, 60_000);

it("greys nothing on a phone, or while the panel is away", async () => {
  await onPage(PHONE, async (page) => {
    await openChat(page, "Builder");
    await expectGreyed(page, null);
  });
  await onPage(IPAD_UPRIGHT, async (page) => {
    await openChat(page, "Builder");
    await expectGreyed(page, "page");
    await page.evaluate(() => window.__layoutModules.layout.setPanelOpen(false));
    await settled(page);
    await expectGreyed(page, null);
    await page.locator("#inbox-open").click();
    await settled(page);
    await expectGreyed(page, "page");
  });
}, 60_000);
