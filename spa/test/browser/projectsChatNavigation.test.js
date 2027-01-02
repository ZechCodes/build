import { expandInboxGroup, groupInboxBy, projectGroup, inboxTaskSelector } from "./inboxGrouping.mjs";
import { expect, it } from "vitest";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { expectCenteredHeaderIcon } from "./headerIconGeometry.mjs";
import { expectHeadNames, nameTakesPress } from "./headNames.mjs";
import { hostedShellHtml } from "./hostedChatShell.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";
import { installWindowControls, windowControlsModules } from "./windowControlsSeed.mjs";

const modules = { ...sidePanelModules, tracker: "src/core/trackerCache.js",
  filter: "src/core/deviceFilter.js", hostedHead: "src/core/hostedChatHead.js", taskChat: "src/core/taskChat.js" };
const session = await useLayoutSession([], [...chatOverviewModuleGroups(modules), windowControlsModules].map(Object.values));
const PAGE = "#/inbox";
const devices = [{ id: "goblin", name: "Goblin" }, { id: "beast", name: "the-beast" }];

async function seedProjects({ devices, preferred, path, fullHeader, ordering, unwatched = false, earlierReplies = 0, others = [] }) {
  const { app, cache, contexts, feed, layout, shell, tracker, ui } = window.__layoutModules;
  const now = new Date().toISOString();
  const account = [...devices, ...others];
  await cache.writeCached(cache.DEVICES_ADDRESS, account);
  for (const { id: deviceId, name } of devices) {
    const projectId = "build";
    const entityId = "project-run";
    const projectKey = `${deviceId}/${projectId}`;
    const project = { id: projectId, project_id: projectId, deviceId, projectKey, name: "Build", entity_id: entityId };
    const agent = { id: "coordinator", name: "Coordinator", topic: `Chat on ${name}`, ordinal: 1, provider: "codex", watched: !unwatched };
    if (fullHeader) Object.assign(agent, { name: `Coordinator for ${name}`, thread_id: "header-thread",
      topic: `Chat on ${name}`, project_role: "worker", has_terminal: true });
    const agents = ordering ? [
      { ...agent, unread_count: 1, last_message_at: new Date(Date.now() - 90_000).toISOString() },
      { ...agent, id: "draft", name: "Draft review", last_message_at: new Date(Date.now() - 3600_000).toISOString() },
      { ...agent, id: "quiet", name: "Quiet agent" },
    ] : [agent];
    const row = { kind: "project", project_id: projectId, entity_id: entityId, projectKey, deviceId,
      pinned_agent_id: fullHeader ? "pin" : agent.id, anchor: now, last_activity: now, agents };
    const write = (kind, value, entity = "", sub) => cache.writeCached({ deviceId, entityId: entity, kind, sub }, value);
    await write("projects", [project]);
    await write("workspaces", []);
    await write("feed", { items: [row], runs: [row], projects: [project], workspaces: [] });
    await write("row", row, entityId);
    if (fullHeader) {
      await write("project-agents-support", { projectWorkers: true });
      await write("project-agents", row, entityId);
    }
    await write("thread", { items: [{ type: "message", data: { sequence: 1, role: "agent", body: `Message from ${name}` } }],
      deliveredSequence: 1, ...(fullHeader ? { thread_id: agent.thread_id } : {}) }, entityId, agent.id);
    const task = { id: "same-task", project_id: projectId, number: 13, title: `Task on ${name}`,
      body: "", state: "open", status: "in_progress", watched: true, created_at: now, updated_at: now };
    if (fullHeader) Object.assign(task, { assignee: { kind: "agent", agent_id: agent.id },
      identities: { [agent.id]: { name: agent.name, provider: agent.provider } },
      links: { branches: [`feature/${name.toLowerCase().replaceAll(" ", "-")}`] } });
    if (ordering) task.last_comment_at = new Date(Date.now() - 7_200_000).toISOString();
    const backlog = Array.from({ length: ordering ? 0 : 16 }, (_, index) => ({
      ...task, id: `extra-${index}`, number: index + 20, title: `Follow-up ${index + 1}`,
    }));
    await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord([task, ...backlog], []));
    const replies = ["Please check the alignment.",
      ...Array.from({ length: earlierReplies }, (_, index) => `Earlier reply ${index + 1}, long enough to wrap in a narrow panel.`),
      "This is a continuation with enough text to wrap in a narrow panel.", "The transcript is aligned."];
    const timeline = replies.map((body, index) => ({
      type: "comment", id: `tc-${index}`, task_id: task.id, body,
      author: index === replies.length - 1 ? { kind: "agent", agent_id: agent.id, identity: { provider: agent.provider } } : { kind: "user" },
      created_at: new Date(Date.parse(now) - (replies.length - index) * 10_000 - (ordering ? 7_200_000 : 0)).toISOString(),
    }));
    await tracker.writeTaskRecord(deviceId, projectId, task.id, tracker.taskRecord(task, timeline));
    contexts.knownDeviceContext(deviceId);
  }
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: preferred });
  Object.assign(app.App, { devices: account, selectedDeviceId: devices[0].id, deviceFilter: null, gated: false });
  history.replaceState(null, "", path);
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  app.render();
  if (preferred === "workspace") layout.revealFace("list", { still: true });
}

async function readPage(page) {
  return page.evaluate(() => ({ url: location.href, route: window.__layoutModules.app.App.route }));
}

async function expectTaskTranscript(page, titleX) {
  const messages = page.locator(".task-chat-message");
  await messages.nth(2).waitFor();
  const geometry = await messages.evaluateAll((rows) => rows.map((row) => {
    const text = new Range();
    text.selectNodeContents(row.querySelector(".task-chat-body p"));
    const avatar = row.querySelector(".task-avatar, .chat-avatar");
    const box = avatar?.getBoundingClientRect();
    const head = row.querySelector(".task-entry-head");
    return {
      cardX: row.querySelector(".task-comment-card").getBoundingClientRect().x,
      x: text.getBoundingClientRect().x,
      speaker: box ? { x: box.x, width: box.width, height: box.height, inline: head?.contains(avatar) } : null,
    };
  }));
  const x = titleX + 13;
  const speaker = { x, width: 18, height: 18, inline: true };
  expect(geometry).toEqual(Array.from({ length: 3 }, () => ({ cardX: titleX, x, speaker })));
}

async function roundTrip(page, row, heading, name, kind, before, split, { capture = true } = {}) {
  await row.waitFor();
  const scroll = () => page.locator("#inbox-list .inbox-scroll").evaluate((list) => list.scrollTop);
  await row.scrollIntoViewIfNeeded();
  const scrollBefore = await scroll();
  const trigger = row.locator("button[data-conversation-key]");
  await trigger.focus();
  await page.keyboard.press(kind === "agent" ? "Space" : "Enter");
  await page.locator(`#conversation-host[data-conversation="${kind}"]`).waitFor({ timeout: 4000 });
  expect(await readPage(page)).toEqual(before);
  await heading.waitFor({ timeout: 4000 });
  const title = await page.locator(kind === "agent" ? "#agent-rail .chat-head-title" : "#task-chat .task-chat-title").boundingBox();
  if (kind === "agent") expect((await heading.boundingBox()).x).toBe(title.x);
  else await expectTaskTranscript(page, title.x);
  const host = page.locator("#conversation-host");
  const back = host.getByRole("button", { name: "Back to Inbox" });
  const layout = host.getByRole("button", { name: "Inbox layout" });
  const close = host.getByRole("button", { name: "Close chat" });
  expect(await layout.isVisible()).toBe(false);
  if (split) {
    expect(await back.isVisible()).toBe(false);
    expect(await close.isVisible()).toBe(false);
    expect(await row.isVisible()).toBe(true);
    expect(await trigger.getAttribute("aria-current")).toBe("page");
  } else {
    await expectIconBack(back);
    const button = await back.boundingBox();
    expect(button.y + button.height).toBeLessThanOrEqual(title.y);
    await expectCenteredHeaderIcon(close);
    await back.hover();
    await expectIconBack(back);
  }
  if (capture) await captureLayout(page, `projects-${name}-${kind}-${split ? "two" : "narrow"}.png`);
  if (!split) {
    await back.press("Enter");
    await expect.poll(() => trigger.evaluate((element) => document.activeElement === element)).toBe(true);
  }
  expect(await readPage(page)).toEqual(before);
  expect(await scroll()).toBe(scrollBefore);
  expect(await page.locator("#inbox-list").getAttribute("data-view")).toBe("projects");
}

it.each([
  { preferred: "two", width: 1440, height: 840 },
  { preferred: "workspace", width: 390, height: 760 },
])("keeps the exact Projects row and conversation on both devices in $preferred", async ({ preferred, width, height }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seedProjects, { devices, preferred, path: PAGE });
    await groupInboxBy(page, "projects");
    await page.locator("#inbox-list[data-view=projects]").waitFor();
    const before = await readPage(page);
    expect(before.url.endsWith(PAGE)).toBe(true);
    const block = id => projectGroup(page, `${id}/build`);
    const beastFold = block("beast").locator(".conversation-heading");
    await expandInboxGroup(block("goblin"));
    if (await beastFold.getAttribute("aria-expanded") === "true") await beastFold.click();
    for (const { id, name } of devices) {
      const project = block(id);
      await expandInboxGroup(project);
      await roundTrip(page, project.locator(".conversation-row[data-kind=chat]"), page.getByText(`Message from ${name}`, { exact: true }),
        id, "agent", before, preferred === "two");
      await roundTrip(page, project.locator(inboxTaskSelector("same-task")),
        page.locator("#task-chat h2").getByText(`Task on ${name}`, { exact: true }), id, "task", before, preferred === "two");
      expect(await beastFold.getAttribute("aria-expanded")).toBe(String(id === "beast"));
    }

    await page.evaluate(() => window.__layoutModules.filter.rememberDeviceFilter(["beast"]));
    await block("goblin").waitFor({ state: "detached" });
    await roundTrip(page, block("beast").locator(".conversation-row[data-kind=chat]"),
      page.getByText("Message from the-beast", { exact: true }), "beast", "agent", before, preferred === "two", { capture: false });
    expect(await page.evaluate(() => window.__layoutModules.app.App.deviceFilter)).toEqual(["beast"]);
    expect(await block("goblin").count()).toBe(0);
    await captureLayout(page, `projects-filter-return-${preferred}.png`);
    await block("beast").locator("[data-project-action=open]").press("Enter");
    await expect.poll(() => page.evaluate(() => window.__layoutModules.app.App.route)).toMatchObject({
      name: "project", deviceId: "beast", projectId: "build", tab: "tasks",
    });
  }, { width, height });
}, 60_000);

it.each([
  { preferred: "workspace", width: 390 },
  { preferred: "one", width: 1180 },
  { preferred: "two", width: 1440 },
])("opens the task's own project from the $preferred chat header at $width px", async ({ preferred, width }) => {
  const phone = width === 390;
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seedProjects, { devices, preferred, path: PAGE });
    await groupInboxBy(page, "projects");
    // Both devices have the same project and task IDs. Goblin is selected.
    const project = projectGroup(page, "beast/build");
    await expandInboxGroup(project);
    await project.locator(`${inboxTaskSelector("same-task")} .conversation-name`).click();
    const head = page.locator("#conversation-host .task-chat-header");
    await head.getByText("Task on the-beast", { exact: true }).waitFor();
    const name = head.getByText("Build", { exact: true });
    await name.waitFor();
    expect.soft(await head.getByRole("link", { name: "Go to project Build", exact: true }).count()).toBe(1);
    if (phone) await name.tap();
    else await name.click();
    await expect.poll(async () => (await readPage(page)).route).toMatchObject({
      name: "project", deviceId: "beast", projectId: "build", tab: "tasks",
    });
    await expect.poll(() => page.locator("#side-panel").evaluate(panel => panel.inert)).toBe(preferred === "workspace");
  }, { width, height: 800, hasTouch: phone });
}, 30_000);

it.each([1440, 390])("keeps projects in registration order as messages arrive at %spx", async width => {
  const mobile = width < 900;
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seedProjects, { devices, preferred: mobile ? "workspace" : "two", path: PAGE, ordering: true });
    const list = page.locator("#inbox-list");
    await list.locator(".conversation-row").nth(1).waitFor();
    await captureLayout(page, `inbox-${width}-by-status.png`);

    const filter = page.locator("[data-inbox-filter-open]");
    await groupInboxBy(page, "projects");
    expect(await filter.getAttribute("aria-expanded")).toBe("false");
    expect(await filter.locator(".inbox-filter-count").isVisible()).toBe(false);
    expect(await page.locator("#inbox-header .inbox-title").textContent()).toBe("Projects");

    const keys = () => list.locator("[data-inbox-group]").evaluateAll(nodes => nodes.map(node => node.dataset.inboxGroup));
    const order = devices.map(device => `project:${device.id}/build`);
    await expect.poll(keys).toEqual(order);
    for (const device of devices) await expandInboxGroup(projectGroup(page, `${device.id}/build`));
    expect(await list.locator("[data-recent-toggle]").count()).toBe(0);
    expect(await keys()).toEqual(order);

    const beast = projectGroup(page, "beast/build");
    const names = () => beast.locator(".conversation-name").allTextContents();
    await expect.poll(names).toEqual(["Coordinator", "Draft review", "Task on the-beast", "Quiet agent"]);
    await captureLayout(page, `inbox-${width}-by-project.png`);

    const coordinator = beast.locator("button[data-conversation-key]").filter({ hasText: "Coordinator" });
    await coordinator.focus();
    const focused = await coordinator.elementHandle();
    // Another agent's message starts the draft agent working. The roster's
    // message date stays put until that agent replies in its own chat.
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const scope = { deviceId: "beast", entityId: "project-run" };
      const address = { ...scope, kind: "row" };
      const { value } = await cache.readCached(address);
      const draft = value.agents.find(agent => agent.id === "draft");
      const stamp = new Date().toISOString();
      await cache.writeCached({ ...scope, kind: "thread", sub: draft.id }, { deliveredSequence: 2, items: [
        { type: "message", data: { sequence: 1, role: "agent", body: "Draft ready", created_at: draft.last_message_at } },
        { type: "message", data: { sequence: 2, role: "user", from_agent: { id: "coordinator" },
          body: "Check the edits", created_at: stamp } },
      ] });
      draft.working = true;
      await cache.writeCached(address, { ...value, last_activity: stamp, last_activity_ms: Date.parse(stamp) });
    });
    await beast.locator(".conversation-row").filter({ hasText: "Draft review" }).locator(".conversation-working").waitFor();
    expect(await names()).toEqual(["Coordinator", "Draft review", "Task on the-beast", "Quiet agent"]);

    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const deviceId = "beast";
      const address = { deviceId, entityId: "project-run", kind: "row" };
      const { value } = await cache.readCached(address);
      const stamp = new Date().toISOString();
      const agents = value.agents.map(agent => agent.id === "draft" ? { ...agent, working: false, last_message_at: stamp } : agent);
      await cache.writeCached(address, { ...value, last_activity: stamp, agents });
    });
    await expect.poll(names).toEqual(["Draft review", "Coordinator", "Task on the-beast", "Quiet agent"]);
    expect(await keys()).toEqual(order);
    expect(await focused.evaluate(button => document.activeElement === button)).toBe(true);
    await focused.dispose();
  }, { width, height: 800, hasTouch: mobile });
}, 30_000);

async function chooseLayoutWithKeyboard(page, mode) {
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Inbox layout" });
  await menu.waitFor();
  await page.keyboard.press(mode === "one" ? "Home" : "End");
  if (mode === "one") await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.locator(`body[data-layout="${mode}"]`).waitFor();
}

it("keeps project and task identity while hiding redundant controls as the layout changes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seedProjects, { devices, preferred: "two", path: PAGE, fullHeader: true });
    await groupInboxBy(page, "projects");
    const project = projectGroup(page, "goblin/build");
    await expandInboxGroup(project);
    const inboxLayout = page.locator("#inbox-header [data-layout-menu]");
    for (const [kind, row, title, header] of [
      ["agent", project.locator("button[data-conversation-key]").filter({ hasText: "Coordinator for Goblin" }),
        "Chat on Goblin", ".rail-head"],
      ["task", project.locator(`${inboxTaskSelector("same-task")} button[data-conversation-key]`),
        "Task on Goblin", ".task-chat-header"],
    ]) {
      await row.locator(".conversation-name").click();
      const head = page.locator(`#conversation-host[data-conversation="${kind}"] ${header}`);
      await head.getByText(title, { exact: true }).waitFor();
      const back = head.getByRole("button", { name: "Back to Inbox" });
      const layout = head.getByRole("button", { name: "Inbox layout" });
      // In split view a project agent's last tab stop is the menu in the bar.
      // A task's last stop is the last of its chips (#548).
      const open = kind === "agent" ? head.locator("a.chat-head-project")
        : head.getByRole("link", { name: "Open #13 in project" });
      const last = kind === "agent" ? head.getByRole("button", { name: "Conversation menu" })
        : head.locator("[data-task-chat-details] button:visible").last();
      await open.waitFor();
      await last.waitFor();
      const split = async () => {
        expect.soft(await back.isVisible()).toBe(false);
        expect.soft(await layout.isVisible()).toBe(false);
        expect.soft(await inboxLayout.isVisible()).toBe(true);
        expect.soft(await head.getByText("Build", { exact: true }).isVisible()).toBe(true);
        if (kind === "task") {
          expect.soft(await head.getByText("#13", { exact: true }).isVisible()).toBe(true);
          expect.soft(await head.locator("[data-task-chat-header-slot]").isVisible()).toBe(false);
        } else {
          expect(await head.getByRole("button", { name: "Secrets this agent can use" }).count()).toBe(0);
        }
        // Three columns leave room for every short name, whole.
        expect(await head.locator(".chat-head-device").innerText()).toBe("Goblin");
        await expectHeadNames(head, { whole: ["project", "device", ...(kind === "agent" ? ["agent"] : [])] });
        await last.focus();
        await page.keyboard.press("Tab");
        expect.soft(await head.evaluate(node => !node.contains(document.activeElement))).toBe(true);
      };
      await captureLayout(page, `three-column-${kind}.png`);
      await split();

      await last.focus();
      await page.setViewportSize({ width: 1279, height: 760 });
      await page.locator('body[data-layout="one"][data-layout-pref="two"]').waitFor();
      await back.waitFor();
      await layout.waitFor();
      await captureLayout(page, `three-column-fallback-${kind}.png`);
      await layout.focus();
      await page.setViewportSize({ width: 1440, height: 760 });
      await page.locator('body[data-layout="two"]').waitFor();
      expect.soft(await inboxLayout.evaluate(node => node === document.activeElement)).toBe(true);
      await split();

      await inboxLayout.focus();
      await chooseLayoutWithKeyboard(page, "one");
      await back.waitFor();
      expect(await row.isVisible()).toBe(false);
      expect(await head.getByText(title, { exact: true }).isVisible()).toBe(true);
      expect(await page.locator("#conversation-host").evaluate(node => node === document.activeElement)).toBe(true);
      await layout.focus();
      await chooseLayoutWithKeyboard(page, "two");
      expect.soft(await inboxLayout.evaluate(node => node === document.activeElement)).toBe(true);
      await captureLayout(page, `three-column-inbox-focus-${kind}.png`);
      await split();
    }
  }, { width: 1440, height: 760 });
}, 60_000);

const longNames = [{ id: "goblin", name: "A deliberately long device and conversation name for narrow panels" }];
// A project names its device only on an account with more than one (#482).
const others = [{ id: "beast", name: "the-beast" }];

async function openLongNamedList(page, basePath, { preferred, view, inset, earlierReplies = 0 }) {
  page.setDefaultTimeout(8000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
  await loadChatOverviewModules(page, basePath, modules);
  await page.evaluate(seedProjects, { devices: longNames, others, preferred, path: PAGE, fullHeader: true, earlierReplies });
  if (inset) {
    await page.evaluate((x) => {
      const overlay = new EventTarget();
      overlay.visible = true;
      overlay.getTitlebarAreaRect = () => new DOMRect(x, 0, innerWidth - x, 44);
      Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: overlay });
    }, inset);
    await installWindowControls(page, basePath);
  }
  if (view === "projects") await groupInboxBy(page, view);
  const list = page.locator(`#inbox-list[data-view="${view}"]`);
  await list.waitFor();
  return list;
}

it.each([
  { preferred: "workspace", width: 320, view: "projects", inset: 0 },
  ...["inbox", "projects"].map((view) => ({ preferred: "workspace", width: 390, view, inset: 0 })),
  { preferred: "two", width: 1440, view: "projects", inset: 0 },
  ...["inbox", "projects"].flatMap((view) => [0, 84].map((inset) => ({ preferred: "one", width: 901, view, inset }))),
  // One column is 34vw here. Subtracting the 84px inset and 9px end padding
  // puts 1332px and 1333px on opposite sides of a 360px header container.
  ...[1245, 1332, 1333].map((width) => ({ preferred: "one", width, view: "inbox", inset: 84 })),
])("aligns the $view and conversation controls at $width px with $inset px native inset", async ({ preferred, width, view, inset }) => {
  await session.withPage(async ({ page, basePath }) => {
    const fixture = longNames;
    const list = await openLongNamedList(page, basePath, { preferred, view, inset });
    if (view === "inbox") {
      const idle = list.getByRole("button", { name: /^Idle/ });
      if (await idle.getAttribute("aria-expanded") === "false") await idle.click();
    }
    // The list ends its head as its chats do: with the X on a phone (#236).
    const phone = width <= 520;
    const listEnd = page.locator("#inbox-header").getByRole("button", { name: phone ? "Close Inbox" : "Inbox layout" });
    const icon = await listEnd.locator("svg").evaluate((svg) => svg.outerHTML);
    const size = await listEnd.boundingBox();
    expect(await listEnd.evaluate((button) => button.parentElement === button.closest(".inbox-head").lastElementChild)).toBe(true);
    const capturePrefix = `controls-${width}-${view}-inset-${inset}`;
    await captureLayout(page, `${capturePrefix}-list.png`);
    if (view === "projects") await expandInboxGroup(projectGroup(page, "goblin/build"));
    const taskKey = inboxTaskSelector("same-task");
    const rows = [
      list.locator(".conversation-row").filter({ hasText: "Coordinator for " }).locator("button[data-conversation-key]"),
      list.locator(`${taskKey} button[data-conversation-key]`),
    ];
    // The seeded chats leave unread conversations, which Back counts (#303).
    const backLabel = /^Back to Inbox(, \d+ unread conversations?)?$/;
    for (const [kind, row, header, title] of [
      ["agent", rows[0], ".rail-head", ".rail-who"],
      ["task", rows[1], ".task-chat-header", ".task-chat-heading"],
    ]) {
      if (view === "inbox" && kind === "task" && !(await row.isVisible())) {
        await list.getByRole("button", { name: /^Unread/ }).click();
      }
      await row.locator(".conversation-name").click();
      const host = page.locator(`#conversation-host[data-conversation="${kind}"]`);
      const head = host.locator(`${header}:visible`);
      const open = kind === "agent" ? head.locator("a.chat-head-project")
        : head.getByRole("link", { name: "Open #13 in project" });
      const last = kind === "agent" ? head.getByRole("button", { name: "Conversation menu" }) : head.getByRole("button", { name: "More task actions" });
      await open.waitFor();
      const loadedTitle = kind === "agent" ? `Chat on ${fixture[0].name}` : `Task on ${fixture[0].name}`;
      await head.getByText(loadedTitle, { exact: true }).waitFor();
      const back = head.getByRole("button", { name: backLabel });
      const split = preferred === "two";
      if (split) expect(await back.isVisible()).toBe(false);
      else await expectIconBack(back);
      const endLabel = phone ? "Close chat" : "Inbox layout";
      const layout = head.getByRole("button", { name: "Inbox layout" });
      const end = head.getByRole("button", { name: endLabel });
      await captureLayout(page, `${capturePrefix}-${kind}.png`);
      // The project's short name stays whole beside a long device name.
      if (phone || split) {
        const long = kind === "agent" ? ["device", "agent"] : ["device"];
        await expectHeadNames(head, { whole: ["project"], cut: phone ? long : [] });
        if (kind === "agent") expect(await nameTakesPress(open)).toBe(true);
      } else if (kind === "agent") {
        // The bell takes its room from the controls, never from the project.
        await expectHeadNames(head, { whole: ["project"] });
      }
      const measured = await head.evaluate((el, title) => {
        const box = (node) => node.getBoundingClientRect().toJSON();
        // Measure only the bar's controls.
        const controls = [...el.querySelectorAll("button, a[href]")]
          .filter((node) => node.getClientRects().length && !el.querySelector(title).contains(node));
        return { header: box(el), title: box(el.querySelector(title)), endPadding: parseFloat(getComputedStyle(el).paddingRight),
          controls: controls.map((node) => {
            const bounds = box(node);
            const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
            return { ...bounds, hit: node.contains(hit), label: node.getAttribute("aria-label") || node.textContent.trim() };
          }) };
      }, title);
      if (process.env.BUILD_LAYOUT_SCREENSHOTS) console.info(JSON.stringify({ width, view, inset, kind, ...measured }));
      expect(await layout.isVisible()).toBe(!phone && !split);
      if (!split) {
        expect(await end.locator("svg").evaluate((svg) => svg.outerHTML)).toBe(icon);
        const bounds = await end.boundingBox();
        expect([bounds.width, bounds.height]).toEqual([size.width, size.height]);
      }
      const labels = measured.controls.map(({ label }) => label);
      expect(labels.at(-1)).toBe(split ? (kind === "agent" ? "Conversation menu" : "More task actions") : endLabel);
      expect(measured.controls.at(-1).right).toBeLessThanOrEqual(measured.header.right - measured.endPadding + 0.5);
      if (kind === "agent") expect(labels).toEqual([
        ...(split ? [] : [expect.stringMatching(backLabel)]), expect.stringMatching(/^Go to project /), expect.stringContaining("Remove "),
        "Watching", "Conversation menu", ...(split ? [] : [endLabel]),
      ]);
      // The names stop short of the controls instead of running under them.
      if (kind === "agent") {
        const names = await head.locator(".chat-head-crumbs > *").evaluateAll((parts) => parts
          .filter((part) => part.getClientRects().length).map((part) => part.getBoundingClientRect().right));
        expect(Math.max(...names)).toBeLessThanOrEqual(measured.controls.find(({ label }) => label.startsWith("Remove ")).left);
      }
      for (const [index, control] of measured.controls.entries()) {
        expect(control.hit, control.label).toBe(true);
        expect(control.right).toBeLessThanOrEqual(measured.header.right);
        expect(control.left).toBeGreaterThanOrEqual(control.top < 44 ? inset : measured.header.left);
        expect(control.bottom).toBeLessThanOrEqual(measured.title.top + 1);
        const previous = measured.controls[index - 1];
        if (previous && control.top < previous.bottom) expect(control.left).toBeGreaterThanOrEqual(previous.right);
        if (previous) expect(control.top).toBeGreaterThanOrEqual(previous.top - 4);
      }
      if (kind === "task" && width === 320) {
        // The branch stands alone beside the controls, so no dot leads it.
        expect(await head.locator(".task-chat-identity-dot").isVisible()).toBe(false);
        const branch = await head.locator(".task-chat-identity-branch").boundingBox();
        expect(branch.x + branch.width).toBeLessThanOrEqual(measured.header.right);
      }
      if (preferred === "one") {
        const firstMessage = kind === "agent" ? host.getByText(`Message from ${fixture[0].name}`, { exact: true })
          : host.locator(".task-chat-message").first();
        await firstMessage.waitFor();
        // Task chats open at Unread. Measure the first row at the top of the transcript.
        if (kind === "task") await host.locator("[data-task-chat-scroll]").evaluate((scroll) => { scroll.scrollTop = 0; });
        expect((await firstMessage.boundingBox()).y).toBeGreaterThanOrEqual(measured.header.bottom);
        if (kind === "task") {
          // Only the bar shares the native controls' row: the title starts
          // below it, in line with the messages.
          const name = await head.locator(".task-chat-title").boundingBox();
          expect(name.x).toBe((await firstMessage.boundingBox()).x);
          expect(name.y).toBeGreaterThanOrEqual(44);
        }
        await back.focus();
        await page.keyboard.press("Tab");
        const project = head.getByRole("link", { name: "Go to project Build", exact: true });
        expect(await project.evaluate((node) => node === document.activeElement)).toBe(true);
        if (kind === "task") {
          // This device has no bell, so More follows the task number.
          await page.keyboard.press("Tab");
          expect(await open.evaluate((node) => node === document.activeElement)).toBe(true);
          await page.keyboard.press("Tab");
          const more = head.getByRole("button", { name: "More task actions" });
          expect(await more.evaluate((node) => node === document.activeElement)).toBe(true);
        }
      }
      if (split) continue;
      await last.focus();
      await page.keyboard.press("Tab");
      expect(await end.evaluate((node) => node === document.activeElement)).toBe(true);
      if (!phone) {
        await page.keyboard.press("Enter");
        await page.getByRole("menu", { name: "Inbox layout" }).waitFor();
        await page.keyboard.press("Escape");
        expect(await layout.evaluate((node) => node === document.activeElement)).toBe(true);
      }
      await back.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => row.evaluate((node) => node.contains(document.activeElement))).toBe(true);
      expect(await list.isVisible()).toBe(true);
    }
  }, { width, height: 760 });
}, 60_000);

it.each(["inbox", "projects"])("opens a long task chat from %s at its latest message and scrolls back to its first", async (view) => {
  await session.withPage(async ({ page, basePath }) => {
    const list = await openLongNamedList(page, basePath, { preferred: "one", view, inset: 84, earlierReplies: 10 });
    if (view === "projects") await expandInboxGroup(projectGroup(page, "goblin/build"));
    const row = list.locator(`${inboxTaskSelector("same-task")} button[data-conversation-key]`);
    if (!(await row.isVisible())) await list.getByRole("button", { name: /^Unread/ }).click();
    await row.locator(".conversation-name").click();
    const host = page.locator('#conversation-host[data-conversation="task"]');
    const messages = host.locator(".task-chat-message");
    await messages.nth(12).waitFor();
    const scroll = host.locator("[data-task-chat-scroll]");
    const place = () => scroll.evaluate((el) => ({ top: el.scrollTop, left: el.scrollHeight - el.clientHeight - el.scrollTop }));
    await expect.poll(async () => (await place()).left).toBeLessThanOrEqual(1);
    expect((await place()).top).toBeGreaterThan(400);
    const viewport = await scroll.boundingBox();
    const latest = await messages.last().boundingBox();
    expect(latest.y).toBeGreaterThanOrEqual(viewport.y);
    expect(latest.y + latest.height).toBeLessThanOrEqual(viewport.y + viewport.height);
    expect(await host.locator("[data-task-chat-meta] [data-task-status-menu]").isVisible()).toBe(true);
    await captureLayout(page, `long-901-${view}-inset-84-opened.png`);

    await scroll.hover();
    await page.mouse.wheel(0, -10_000);
    await expect.poll(async () => (await place()).top).toBe(0);
    const header = await host.locator(".task-chat-header").boundingBox();
    const first = await messages.first().boundingBox();
    expect(await messages.first().textContent()).toContain("Please check the alignment.");
    expect(first.y).toBeGreaterThanOrEqual(header.y + header.height);
    expect(first.y + first.height).toBeLessThanOrEqual(viewport.y + viewport.height);
    await captureLayout(page, `long-901-${view}-inset-84-first.png`);
  }, { width: 901, height: 760 });
}, 60_000);

async function expectIconBack(back) {
  await back.waitFor();
  // No words: a chevron, or the number of unread conversations (#303).
  expect((await back.textContent()).trim()).toMatch(/^\d{0,2}$/);
  const offset = await back.evaluate((button) => {
    const centre = (node) => { const { x, y, width, height } = node.getBoundingClientRect(); return [x + width / 2, y + height / 2]; };
    const [own, badge] = [centre(button), centre(button.querySelector(".back-badge"))];
    return Math.hypot(own[0] - badge[0], own[1] - badge[1]);
  });
  expect(offset).toBeLessThanOrEqual(0.5);
}

it.each([
  { width: 390, preferred: "workspace" },
  { width: 901, preferred: "one" },
])("keeps the Inbox return control on loading chats at $width px", async ({ width, preferred }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seedProjects, { devices, preferred, path: PAGE });
    await page.evaluate(() => {
      const { hostedHead, layout, taskChat } = window.__layoutModules;
      const host = document.querySelector("#conversation-host");
      host.dataset.header = "single";
      host.querySelector("#agent-rail").innerHTML = hostedHead.waitingHeadHtml();
      taskChat.mountTaskChat(host.querySelector("#task-chat"), {
        deviceId: "goblin", projectId: "build", projectKey: "goblin/build", taskId: "loading",
        hosted: true, header: "single", callRpc: () => new Promise(() => {}),
      });
      layout.revealFace("detail", { still: true });
    });
    const host = page.locator("#conversation-host");
    for (const [kind, selector] of [["agent", "[data-chat-waiting]"], ["task", ".task-chat-header"]]) {
      await host.evaluate((element, kind) => {
        element.dataset.conversation = kind;
        element.removeAttribute("data-from-projects");
      }, kind);
      const head = host.locator(selector);
      if (kind === "task") expect(await head.locator("h2").textContent()).toBe("");
      const inboxBack = head.getByRole("button", { name: "Back to Inbox" });
      await expectIconBack(inboxBack);
      await captureLayout(page, `back-loading-${width}-${kind}-inbox.png`);
    }
  }, { width, height: 760 });
});

it("opens the project page for a project whose agent is unwatched and has no row", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seedProjects, { devices, preferred: "workspace", path: PAGE, unwatched: true });
    await groupInboxBy(page, "projects");
    const project = projectGroup(page, "beast/build");
    const open = project.getByRole("button", { name: "Open project Build · the-beast" });
    await open.waitFor({ state: "attached" });
    expect(await project.locator('.conversation-row[data-kind="chat"]').count()).toBe(0);
    await open.press("Enter");
    await expect.poll(() => page.evaluate(() => window.__layoutModules.app.App.route)).toMatchObject({ name: "project", deviceId: "beast", projectId: "build" });
  }, { width: 390, height: 760 });
});
