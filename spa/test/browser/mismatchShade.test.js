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
const modules = { ...sidePanelModules, ring: "src/connectionStatus.js",
  toolbar: "src/core/toolbar.js", conversation: "src/core/conversationHost.js", conversations: "src/core/inboxConversations.js" };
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
  const task = (id, number, title, over) => ({ id, number, title, status: "ready", state: "open", body: "", created_at: now, updated_at: now, ...over });
  await write("tracker-tasks", { columns: [], tasks: [
    task("fix-login", 12, "Fix the login form", { status: "in_progress", assignee: { kind: "agent", agent_id: "builder" } }),
    task("spare", 13, "Nobody has this one"),
    ...Array.from({ length: 14 }, (_, at) => task(`next-${at}`, 20 + at, `${["Tidy the receipts", "Check the refund path when a card has expired and the bank says nothing"][at % 2]}`,
      { updated_at: new Date(Date.now() - (at + 1) * 6e4).toISOString(), assignee: { kind: "agent", agent_id: "builder" }, ...(at === 0 ? { status: "in_review" } : {}) })),
    task("shipped", 9, "Shipped already", { status: "done", assignee: { kind: "agent", agent_id: "builder" } }),
    task("dropped", 8, "Dropped", { state: "closed", assignee: { kind: "agent", agent_id: "builder" } })] }, "build");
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
const taskSelect = (page) => pageShade(page).locator('[data-shade-choice][aria-haspopup="menu"]');
const agentSelect = (page) => chatShade(page).locator('[data-shade-choice][aria-haspopup="dialog"]');
const taskMenu = (page) => page.locator(".shade-tasks");
/** What each button says, the kind only a screen reader hears included. */
const choicesSaid = async (shade) => (await shade.locator("[data-shade-choice]").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
const focusIn = (page, selector) => page.evaluate((at) => Boolean(document.querySelector(at)?.contains(document.activeElement)), selector);

const HOST = { page: "#view", chat: "#conversation-host" };
const NAV = { page: "#view-head", agent: "#rail-panel > .rail-head", task: "#task-chat > .task-chat-header" };

/** The shade starts where the nav ends and runs to the foot of its side, every
 *  control of the nav is on top and live, and nothing under the shade is. */
async function expectNavClear(page, side, nav) {
  const seen = await page.evaluate(({ at, navAt }) => {
    const host = document.querySelector(at);
    const bar = document.querySelector(navAt);
    const shade = host.querySelector(":scope > .mismatch-shade");
    const edges = (node) => { const { left, right, top, bottom } = node.getBoundingClientRect(); return { left, right, top, bottom }; };
    const inWindow = (node) => { const box = edges(node); return box.right > box.left && box.top >= 0; };
    const shown = (node) => node.checkVisibility({ visibilityProperty: true }) && inWindow(node);
    const onTop = (node) => { const box = edges(node); return node.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2)); };
    const controls = [...bar.querySelectorAll("a, button")].filter((node) => shown(node) && !node.disabled);
    const beneath = [...host.querySelectorAll("a, button, textarea, input")].filter((node) => !bar.contains(node) && !shade.contains(node) && node.checkVisibility({ visibilityProperty: true }));
    return { nav: edges(bar), shade: edges(shade), host: edges(host), controls: controls.length, blocked: controls.filter((node) => node.closest("[inert]") || !onTop(node)).map((node) => node.outerHTML),
      live: beneath.filter((node) => !node.closest("[inert]")).map((node) => node.outerHTML) };
  }, { at: HOST[side], navAt: nav });
  expect(seen.nav.bottom - seen.nav.top).toBeGreaterThan(30);
  expect(Math.abs(seen.shade.top - seen.nav.bottom)).toBeLessThan(1);
  expect(seen.shade).toMatchObject({ bottom: seen.host.bottom, left: seen.host.left, right: seen.host.right });
  expect(seen.controls).toBeGreaterThan(0);
  expect(seen.blocked).toEqual([]);
  expect(seen.live).toEqual([]);
}

async function onPage({ hash = LANDING, layoutMode, theme = "light", ...viewport }, check) {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(6000);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
    const mount = async () => {
      await mountLayout(page, body, { basePath });
      await loadChatOverviewModules(page, basePath, modules);
      await page.evaluate(seed, { hash, layoutMode, theme });
      await page.locator('#toolbar [data-select="agents"]').waitFor();
      await settled(page);
    };
    await mount();
    await check(page, mount);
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

/** No card: the heading and buttons stand on the shade, each button on one line. */
async function expectPlain(shade) {
  expect(await shade.locator(".shade-heading").innerText()).toBe("Jump To");
  const group = await shade.locator(".shade-jump").evaluate((node) => {
    const { backgroundColor, borderTopWidth, boxShadow } = getComputedStyle(node);
    return { backgroundColor, borderTopWidth, boxShadow };
  });
  expect(group).toEqual({ backgroundColor: "rgba(0, 0, 0, 0)", borderTopWidth: "0px", boxShadow: "none" });
  expect(await shade.evaluate((node) => getComputedStyle(node).backdropFilter)).toMatch(/^blur\(/);
  for (const button of await shade.locator("[data-shade-choice]").all()) expect((await button.boundingBox()).height).toBeLessThanOrEqual(46);
}

async function expectInWindow(page, locator) {
  const box = await locator.boundingBox();
  const { width, height } = page.viewportSize();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(box.y + box.height).toBeLessThanOrEqual(height);
}

/** Dense text and a bright picture over what a side holds, the worst to read across. */
const crowd = (page, selector) => page.evaluate((at) => {
  document.querySelector(".test-crowd")?.remove();
  const crowded = document.createElement("div");
  crowded.className = "test-crowd";
  crowded.style.cssText = "inset:0 auto auto 0;overflow:hidden;padding:12px;font-size:14px;line-height:1.45;color:var(--ink);background:var(--panel)";
  const words = "The bridge writes each review to the project’s own files, so a second window reads the same diff and the same comments. ";
  crowded.innerHTML = `<div style="float:right;width:55%;height:46%;background:linear-gradient(120deg,#fff 20%,#ffe600 45%,#ff2d75 70%,#fff)"></div>${words.repeat(140)}`;
  const shade = document.querySelector(`${at} > .mismatch-shade`);
  // Exactly under the shade, whichever way its host lays it out.
  const { top, left, width, height } = shade.getBoundingClientRect();
  Object.assign(crowded.style, { position: "fixed", boxSizing: "border-box", width: `${width}px`, height: `${height}px` });
  shade.before(crowded);
  const placed = crowded.getBoundingClientRect();
  crowded.style.translate = `${left - placed.left}px ${top - placed.top}px`;
}, selector);

const FORMS = [["laptop", LAPTOP], ["ipad", IPAD], ["ipad-upright", IPAD_UPRIGHT]];
const SHOTS = FORMS.flatMap(([form, size]) => ["light", "dark"].map((theme) => ({ form, size, theme })));

it.each(SHOTS)("greys the page, then the chat, at $form in $theme", async ({ form, size, theme }) => {
  await onPage({ ...size, theme }, async (page) => {
    await expectGreyed(page, null);
    await openChat(page, "Builder");
    await expectGreyed(page, "page");
    await crowd(page, "#view");
    expect(await choicesSaid(pageShade(page))).toEqual(["Project Build", "Workspace Payment work", "Task"]);
    await expectPlain(pageShade(page));
    expect(await note(pageShade(page)).innerText()).toBe("Move back to Landing page");
    await captureLayout(page, `mismatch-page-greyed-${form}-${theme}.png`);
    await taskSelect(page).click();
    await expectInWindow(page, taskMenu(page));
    await captureLayout(page, `mismatch-page-tasks-${form}-${theme}.png`);
    await page.keyboard.press("Escape");

    await note(pageShade(page)).click();
    await settled(page);
    await expectGreyed(page, "chat");
    expect(await hashOf(page)).toBe(LANDING);
    expect(await focusIn(page, "#root")).toBe(true);
    expect(await choicesSaid(chatShade(page))).toEqual(["Project agent Coordinator", "Workspace agent Writer", "Agent"]);
    await expectPlain(chatShade(page));
    await crowd(page, "#conversation-host");
    expect(await note(chatShade(page)).innerText()).toBe("Move back to Builder");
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

it.each([["Project", PROJECT], ["Workspace", `${PAYMENTS}?agent=builder`]])(
  "opens the chat's %s and leaves the chat up", async (words, lands) => {
    for (const size of [LAPTOP, IPAD_UPRIGHT]) {
      await onPage(size, async (page) => {
        await openChat(page, "Builder");
        await page.locator("#railinput").fill("half a thought");
        await choice(pageShade(page), words).click();
        await settled(page);
        expect(await hashOf(page)).toContain(lands);
        await expectGreyed(page, null);
        expect(await page.locator("#conversation-host").isVisible()).toBe(true);
        expect(await page.locator("#railinput").inputValue()).toBe("half a thought");
        expect(await focusIn(page, "#view")).toBe(true);
      });
    }
  }, 60_000);

it("lists the agent's unfinished tasks and opens the one chosen, leaving the chat up", async () => {
  for (const size of [LAPTOP, IPAD_UPRIGHT]) {
    await onPage(size, async (page) => {
      await openChat(page, "Builder");
      await page.locator("#railinput").fill("half a thought");
      await taskSelect(page).click();
      await expectGreyed(page, "page");
      expect(await taskSelect(page).getAttribute("aria-expanded")).toBe("true");
      const rows = taskMenu(page).locator(".mi");
      expect(await rows.count()).toBe(15);
      expect((await rows.first().innerText()).split("\n")).toEqual(["#12 Fix the login form", "In progress"]);
      expect((await rows.nth(1).innerText()).split("\n")).toEqual(["#20 Tidy the receipts", "In review"]);
      expect(await taskMenu(page).innerText()).not.toMatch(/Shipped|Dropped|Nobody/);
      expect(await taskMenu(page).evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
      await rows.nth(1).click();
      await settled(page);
      expect(await hashOf(page)).toContain(`${PROJECT}/tasks/next-0`);
      await expectGreyed(page, null);
      expect(await page.locator("#conversation-host").isVisible()).toBe(true);
      expect(await page.locator("#railinput").inputValue()).toBe("half a thought");
      expect(await focusIn(page, "#view")).toBe(true);
    });
  }
}, 60_000);

it("walks the task list by keyboard", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    await taskSelect(page).focus();
    await page.keyboard.press("ArrowDown");
    const at = () => page.evaluate(() => document.activeElement.querySelector(".mt")?.textContent);
    expect(await at()).toBe("#12 Fix the login form");
    await page.keyboard.press("Escape");
    await expectGreyed(page, "page");
    expect(await taskMenu(page).count()).toBe(0);
    expect(await taskSelect(page).evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");
    expect(await at()).toBe("#20 Tidy the receipts");
    await page.keyboard.press("Enter");
    await settled(page);
    expect(await hashOf(page)).toContain("tasks/next-0");
    await expectGreyed(page, null);
  });
}, 60_000);

it("takes a press outside an open list as closing the list, and only the next as the switch", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    const corner = async (selector) => {
      const box = await page.locator(selector).boundingBox();
      await page.mouse.click(box.x + 12, box.y + box.height - 12);
      await settled(page);
    };
    await taskSelect(page).click();
    await corner("#view");
    expect(await taskMenu(page).count()).toBe(0);
    await expectGreyed(page, "page");
    // Its own button shuts it too.
    await taskSelect(page).click();
    await taskSelect(page).click();
    expect(await taskMenu(page).count()).toBe(0);
    await expectGreyed(page, "page");
    await corner("#view");
    await expectGreyed(page, "chat");
    await agentSelect(page).click();
    await page.keyboard.press("Escape");
    await expectGreyed(page, "chat");
    await agentSelect(page).click();
    await corner("#conversation-host");
    expect(await page.locator(".tb-picker").count()).toBe(0);
    await expectGreyed(page, "chat");
    await corner("#conversation-host");
    await expectGreyed(page, "page");
  });
}, 60_000);

it("puts the task list away when the sides fall back in line", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    await taskSelect(page).click();
    await page.evaluate((to) => { location.hash = to; }, PAYMENTS);
    await settled(page);
    await expectGreyed(page, null);
    expect(await taskMenu(page).count()).toBe(0);
  });
}, 60_000);

it.each(["light", "dark"])("reads over anything in %s, with and without blur", async (theme) => {
  await onPage({ ...LAPTOP, theme }, async (page) => {
    await openChat(page, "Builder");
    const ratios = await pageShade(page).evaluate((shade) => {
      const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      const paint = (...colours) => {
        for (const colour of colours) { canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1); }
        return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const light = (rgb) => rgb.map((part) => part / 255).map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
        .reduce((sum, part, at) => sum + part * [0.2126, 0.7152, 0.0722][at], 0);
      const contrast = (one, two) => { const [low, high] = [light(one), light(two)].sort((a, b) => a - b); return (high + 0.05) / (low + 0.05); };
      const tint = getComputedStyle(shade).backgroundColor;
      return [".shade-heading", "[data-shade-switch]"].flatMap((selector) => ["#fff", "#000"].map((under) =>
        contrast(paint(getComputedStyle(shade.querySelector(selector)).color), paint(under, tint))));
    });
    for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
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
      await agentSelect(page).click();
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

it("picks a workspace agent over another project's task list or files by the Agents menu's rule", async () => {
  for (const [from, name, lands] of [[PROJECT, "Builder", PROJECT], [`${PROJECT}/files`, "Builder", PAYMENTS]]) {
    await onPage({ ...LAPTOP, hash: from }, async (page) => {
      await openChat(page, "Editor");
      await note(pageShade(page)).click();
      await agentSelect(page).click();
      await page.locator(".tb-picker .tb-agent-row", { hasText: name }).click();
      await settled(page);
      expect((await hashOf(page)).split("?")[0]).toBe(lands);
      await expectGreyed(page, null);
      await page.locator("#agent-rail").getByText(`${name} reporting`).waitFor();
      expect(await focusIn(page, "#conversation-host")).toBe(true);
    });
  }
}, 60_000);

it("takes the first press for itself, and only a press, typing or a tab turns to a side", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    const box = await pageShade(page).boundingBox();
    const [x, y] = [box.x + 12, box.y + 12];
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, 200);
    await settled(page);
    await expectGreyed(page, "page");
    await page.mouse.click(x, y);
    await settled(page);
    await expectGreyed(page, "chat");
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
    expect(await page.locator("#voice-mobile").isHidden()).toBe(true);
    const usable = await page.evaluate(() => [...document.querySelectorAll("#view > :not(.mismatch-shade, #status-tools), #status-tools > :not(#voice-mobile[hidden])")]
      .filter((node) => !node.inert).map((node) => node.id));
    expect(usable.sort()).toEqual(["connection-status", "view-head", "voice-desktop"]);
    expect(await pageShade(page).getAttribute("role")).toBe("group");
    await note(pageShade(page)).focus();
    await page.keyboard.press("Enter");
    await settled(page);
    await expectGreyed(page, "chat");
    expect(await focusIn(page, "#root")).toBe(true);
    expect(await page.evaluate(() => document.querySelectorAll("#view > [inert]:not(.mismatch-shade), #status-tools > [inert]").length)).toBe(0);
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
    expect(await chatShade(page).locator("[data-shade-choice]").allInnerTexts()).toEqual(["Agent"]);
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
    expect(await choice(pageShade(page), "Task").innerText()).toMatch(/#13 Nobody has this one/);
    expect(await taskSelect(page).count()).toBe(0);
    await choice(pageShade(page), "Task").click();
    await settled(page);
    expect(await hashOf(page)).toContain("spare");
    await expectGreyed(page, null);
  });
}, 60_000);

it("greys the page beside a floating panel only where both fit", async () => {
  await onPage({ ...IPAD_UPRIGHT, width: 740 }, async (page) => {
    await openChat(page, "Builder");
    await expectGreyed(page, "page");
    const card = await pageShade(page).locator(".shade-jump").boundingBox();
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

// In landscape a phone can show both sides. At 750px the connection menu
// spans the floating panel as well as the page beside it.
it.each([
  ["click", LAPTOP],
  ["tap", { width: 750, height: 390, layoutMode: "workspace", hasTouch: true }],
])("keeps the connection menu above either shade on the first %s", async (press, size) => {
  await onPage(size, async (page, mount) => {
    const mountRing = () => page.evaluate(() => { window.__layoutModules.ring.mountConnectionStatus(); });
    await mountRing();
    await openChat(page, "Builder");
    const button = page.locator("#connection-status-button");
    const device = page.locator('.connection-menu [data-device-overview="dev"]');
    await expectGreyed(page, "page");
    await button[press]();
    await device[press]({ trial: true });
    await expectGreyed(page, "page");

    // Let the menu restore from its own record over a standing shade.
    await page.reload();
    await mount();
    await openChat(page, "Builder");
    await mountRing();
    await device[press]({ trial: true });
    await expectGreyed(page, "page");
    await button.focus();
    await page.keyboard.press("ArrowDown");
    expect(await focusIn(page, ".connection-menu")).toBe(true);
    await page.keyboard.press("Escape");
    await device.waitFor({ state: "hidden" });
    expect(await focusIn(page, "#connection-status-button")).toBe(true);
    await expectGreyed(page, "page");

    await note(pageShade(page))[press]();
    await settled(page);
    await expectGreyed(page, "chat");
    await button[press]();
    await device.waitFor();
    await expectGreyed(page, "chat");
    await device[press]();
    await expect.poll(() => hashOf(page)).toBe("#/device/dev/overview");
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

const NARROW_PANEL = { width: 740, height: 1000, layoutMode: "workspace" };
it.each([...FORMS, ["narrow floating panel", NARROW_PANEL]])("leaves each side's nav clear and usable at %s", async (_form, size) => {
  await onPage(size, async (page) => {
    for (const [nav, open] of [["agent", () => openChat(page, "Builder")], ["task", () => openTask(page, "spare")]]) {
      await open();
      await expectGreyed(page, "page");
      await expectNavClear(page, "page", NAV.page);
      await note(pageShade(page)).click();
      await settled(page);
      await expectGreyed(page, "chat");
      await expectNavClear(page, "chat", NAV[nav]);
    }
  });
}, 60_000);

/** The bare middle of a nav: a point on it that no control takes. */
const bareSpot = (page, selector) => page.evaluate((at) => {
  const { left, right, top, bottom } = document.querySelector(at).getBoundingClientRect();
  for (let y = top + 3; y < bottom; y += 4) for (let x = right - 4; x > left; x -= 4) {
    const hit = document.elementFromPoint(x, y);
    if (hit?.closest(at) && !hit.closest("a, button, input, [tabindex]:not(#conversation-host)")) return { x, y };
  }
  return null;
}, selector);

it.each([["laptop", LAPTOP, false], ["ipad", IPAD, true], ["ipad upright", IPAD_UPRIGHT, true]])(
  "turns to a side on a press on its bare nav, on a %s", async (_form, size, hasTouch) => {
    await onPage({ ...size, hasTouch }, async (page) => {
      const press = async (selector) => {
        const { x, y } = await bareSpot(page, selector);
        await (hasTouch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
        await settled(page);
      };
      await openChat(page, "Builder");
      await press(NAV.page);
      await expectGreyed(page, "chat");
      await press(NAV.agent);
      await expectGreyed(page, "page");
      await openTask(page, "spare");
      await press(NAV.page);
      await expectGreyed(page, "chat");
      await press(NAV.task);
      await expectGreyed(page, "page");
    });
  }, 60_000);

it.each([["click", false], ["tap", true]])("answers a greyed nav's control with one %s, and turns to its side", async (press, hasTouch) => {
  await onPage({ ...LAPTOP, hasTouch }, async (page) => {
    await openChat(page, "Builder");
    // The press finds a draft with the focus in it, as it would while writing.
    await page.locator("#railinput").fill("half a thought");
    await page.locator('#toolbar [data-select="agents"]')[press]();
    await settled(page);
    expect(await page.locator(".tb-picker").isVisible()).toBe(true);
    await expectGreyed(page, "chat");
    await page.keyboard.press("Escape");
    await expectGreyed(page, "chat");
    await page.locator(`${NAV.agent} .rail-surface-menu .caret`)[press]();
    await settled(page);
    await expectGreyed(page, "page");
    expect(await page.locator(`${NAV.agent} .splitmenu`).isVisible()).toBe(true);
  });
  await onPage({ ...IPAD, hasTouch }, async (page) => {
    await openChat(page, "Builder");
    await note(pageShade(page)).click();
    await settled(page);
    await expectGreyed(page, "chat");
    await page.locator(`${NAV.agent} [data-chat-back]`)[press]();
    await settled(page);
    expect(await page.evaluate(() => document.body.dataset.panelFace)).toBe("list");
    await expectGreyed(page, null);
  });
}, 60_000);

it("opens the layout menu from a greyed chat, wherever it is offered", async () => {
  for (const [size, open, nav] of [[IPAD, () => openChat, "agent"], [IPAD_UPRIGHT, () => openTask, "task"]]) {
    await onPage(size, async (page) => {
      await open()(page, nav === "agent" ? "Builder" : "spare");
      await note(pageShade(page)).click();
      await settled(page);
      await expectGreyed(page, "chat");
      const button = page.locator(`${NAV[nav]} [data-layout-menu]`);
      await button.click();
      await settled(page);
      expect(await button.getAttribute("aria-expanded")).toBe("true");
      await expectGreyed(page, "page");
    });
  }
}, 60_000);

it("lets the keys pass through a greyed nav to the shade, and turns when a control is used", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    const reach = async (selector) => {
      for (let presses = 0; presses < 40; presses += 1) {
        await page.keyboard.press("Tab");
        if (await focusIn(page, selector)) return;
      }
      throw new Error(`Tab never reached ${selector}`);
    };
    await page.locator("#conversation-host").focus();
    await reach(NAV.page);
    await expectGreyed(page, "page");
    await reach("#view > .mismatch-shade");
    await expectGreyed(page, "page");
    await page.locator('#toolbar [data-select="agents"]').focus();
    await expectGreyed(page, "page");
    await page.keyboard.press("Enter");
    await settled(page);
    await expectGreyed(page, "chat");
    expect(await page.locator(".tb-picker").isVisible()).toBe(true);
  });
}, 60_000);

it("follows a nav that grows, or is drawn again, while its side is greyed", async () => {
  await onPage(LAPTOP, async (page) => {
    await openTask(page, "spare");
    await note(pageShade(page)).click();
    await settled(page);
    await page.locator(`${NAV.task} [data-task-chat-title]`).evaluate((title) => { title.textContent = "A long name that wraps ".repeat(20); });
    await settled(page);
    await expectNavClear(page, "chat", NAV.task);
    await openChat(page, "Builder");
    await note(pageShade(page)).click();
    await settled(page);
    await page.locator(NAV.agent).evaluate((head) => {
      const next = head.cloneNode(true);
      next.style.height = "160px";
      head.replaceWith(next);
      const late = document.createElement("div");
      late.innerHTML = "<button>Drawn late</button>";
      next.after(late);
    });
    await settled(page);
    await expectNavClear(page, "chat", NAV.agent);
    await note(chatShade(page)).click();
    await settled(page);
    expect(await page.evaluate(() => document.querySelectorAll("#conversation-host :is(#rail-panel, #rail-panel > *)[inert]").length)).toBe(0);
  });
}, 60_000);
