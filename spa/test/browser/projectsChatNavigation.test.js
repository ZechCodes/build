import { expect, it } from "vitest";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { hostedShellHtml } from "./hostedChatShell.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";
import { installWindowControls, windowControlsModules } from "./windowControlsSeed.mjs";

const modules = { ...sidePanelModules, tracker: "src/core/trackerCache.js",
  filter: "src/core/deviceFilter.js", hostedHead: "src/core/hostedChatHead.js", taskChat: "src/core/taskChat.js" };
const session = await useLayoutSession([], [...chatOverviewModuleGroups(modules), windowControlsModules].map(Object.values));
const PAGE = "#/inbox";
const devices = [{ id: "goblin", name: "Goblin" }, { id: "beast", name: "the-beast" }];

async function seedProjects({ devices, preferred, path, fullHeader }) {
  const { app, cache, contexts, feed, layout, shell, tracker, ui } = window.__layoutModules;
  const now = new Date().toISOString();
  await cache.writeCached(cache.DEVICES_ADDRESS, devices);
  for (const { id: deviceId, name } of devices) {
    const projectId = "build";
    const entityId = "project-run";
    const projectKey = `${deviceId}/${projectId}`;
    const project = { id: projectId, project_id: projectId, deviceId, projectKey, name: "Build", entity_id: entityId };
    const agent = { id: "coordinator", name: "Coordinator", topic: `Chat on ${name}`, ordinal: 1, provider: "codex", watched: true };
    if (fullHeader) Object.assign(agent, { name: `Coordinator for ${name}`, thread_id: "header-thread",
      topic: `Chat on ${name}`, project_role: "worker", has_terminal: true });
    const row = { kind: "project", project_id: projectId, entity_id: entityId, projectKey, deviceId,
      pinned_agent_id: fullHeader ? "pin" : agent.id, anchor: now, last_activity: now, agents: [agent] };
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
    const backlog = Array.from({ length: 16 }, (_, index) => ({
      ...task, id: `extra-${index}`, number: index + 20, title: `Follow-up ${index + 1}`,
    }));
    await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord([task, ...backlog], []));
    const timeline = ["Please check the alignment.", "This is a continuation with enough text to wrap in a narrow panel.", "The transcript is aligned."].map((body, index) => ({
      type: "comment", id: `tc-${index}`, task_id: task.id, body,
      author: index === 2 ? { kind: "agent", agent_id: agent.id, identity: { provider: agent.provider } } : { kind: "user" },
      created_at: new Date(Date.parse(now) - (3 - index) * 10_000).toISOString(),
    }));
    await tracker.writeTaskRecord(deviceId, projectId, task.id, tracker.taskRecord(task, timeline));
    contexts.knownDeviceContext(deviceId);
  }
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: preferred });
  Object.assign(app.App, { devices, selectedDeviceId: devices[0].id, deviceFilter: null, gated: false });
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
  const scroll = () => page.locator("#inbox-list").evaluate((list) => list.scrollTop);
  await row.scrollIntoViewIfNeeded();
  const scrollBefore = await scroll();
  const trigger = kind === "agent" ? row : row.locator("[data-project-conversation]");
  await trigger.focus();
  await page.keyboard.press(kind === "agent" ? "Space" : "Enter");
  await page.locator(`#conversation-host[data-conversation="${kind}"]`).waitFor({ timeout: 4000 });
  expect(await readPage(page)).toEqual(before);
  await heading.waitFor({ timeout: 4000 });
  const title = await page.locator(kind === "agent" ? "#agent-rail .chat-head-title" : "#task-chat .task-chat-title").boundingBox();
  if (kind === "agent") expect((await heading.boundingBox()).x).toBe(title.x);
  else await expectTaskTranscript(page, title.x);
  const back = page.getByRole("button", { name: "Back to Projects" });
  await back.waitFor({ timeout: 4000 });
  expect(await back.locator("svg.lucide-chevron-left").count()).toBe(1);
  const button = await back.boundingBox();
  expect(button.y + button.height).toBeLessThanOrEqual(title.y);
  if (split) {
    expect(await row.isVisible()).toBe(true);
    expect(await row.getAttribute("aria-current")).toBe("true");
  }
  if (capture) await captureLayout(page, `projects-${name}-${kind}-${split ? "two" : "narrow"}.png`);
  if (split && kind === "agent" && !capture) {
    await page.locator('[data-inbox-view="inbox"]').click();
    await page.locator("#inbox-list[data-view=inbox]").waitFor();
  }
  await back.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.closest('.inbox-entry[aria-current="true"]'));
  expect(await row.evaluate((element) => element === document.activeElement.closest(".inbox-entry"))).toBe(true);
  expect(await readPage(page)).toEqual(before);
  expect(await scroll()).toBe(scrollBefore);
  expect(await page.locator("#inbox-list").getAttribute("data-view")).toBe("projects");
}

it.each([
  { preferred: "two", width: 1440, height: 840 },
  { preferred: "workspace", width: 390, height: 760 },
])("returns to the exact Projects row on both devices in $preferred", async ({ preferred, width, height }) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(seedProjects, { devices, preferred, path: PAGE });
    await page.locator('[data-inbox-view="projects"]').click();
    await page.locator("#inbox-list[data-view=projects]").waitFor();
    const before = await readPage(page);
    expect(before.url.endsWith(PAGE)).toBe(true);
    const block = (id) => page.locator(`.inbox-project[data-project="${id}/build"]`);
    const beastFold = block("beast").locator(".inbox-project-name");
    await beastFold.click();
    await page.waitForFunction(() => document.querySelector('[data-project="beast/build"]').classList.contains("inbox-folded"));
    for (const { id, name } of devices) {
      const project = block(id);
      if (id === "beast") await beastFold.click();
      await project.getByText(name, { exact: true }).waitFor();
      await roundTrip(page, project.locator(".inbox-project-agent"), page.getByText(`Message from ${name}`, { exact: true }),
        id, "agent", before, preferred === "two");
      await roundTrip(page, project.locator('[data-key="tracker_task:same-task"]'),
        page.locator("#task-chat h2").getByText(`Task on ${name}`, { exact: true }), id, "task", before, preferred === "two");
      expect(await beastFold.getAttribute("aria-expanded")).toBe(String(id === "beast"));
    }

    await page.evaluate(() => window.__layoutModules.filter.rememberDeviceFilter("beast"));
    await block("goblin").waitFor({ state: "detached" });
    await roundTrip(page, block("beast").locator(".inbox-project-agent"),
      page.getByText("Message from the-beast", { exact: true }), "beast", "agent", before, preferred === "two", { capture: false });
    expect(await page.evaluate(() => window.__layoutModules.app.App.deviceFilter)).toBe("beast");
    expect(await block("goblin").count()).toBe(0);
    await captureLayout(page, `projects-filter-return-${preferred}.png`);
  }, { width, height });
}, 60_000);

async function chooseLayoutWithKeyboard(page, mode) {
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Inbox layout" });
  await menu.waitFor();
  await page.keyboard.press(mode === "one" ? "Home" : "End");
  if (mode === "one") await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.locator(`body[data-layout="${mode}"]`).waitFor();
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
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, modules);
    const fixture = [{ id: "goblin", name: "A deliberately long device and conversation name for narrow panels" }];
    await page.evaluate(seedProjects, { devices: fixture, preferred, path: PAGE, fullHeader: true });
    if (inset) {
      await page.evaluate((x) => {
        const overlay = new EventTarget();
        overlay.visible = true;
        overlay.getTitlebarAreaRect = () => new DOMRect(x, 0, innerWidth - x, 44);
        Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: overlay });
      }, inset);
      await installWindowControls(page, basePath);
    }
    await page.locator(`[data-inbox-view="${view}"]`).click();
    const list = page.locator(`#inbox-list[data-view="${view}"]`);
    await list.waitFor();
    if (view === "inbox") {
      const idle = list.getByRole("button", { name: /^Idle/ });
      if (await idle.getAttribute("aria-expanded") === "false") await idle.click();
    }
    const listLayout = page.locator("#inbox-header [aria-label='Inbox layout']");
    const icon = await listLayout.locator("svg").evaluate((svg) => svg.outerHTML);
    const size = await listLayout.boundingBox();
    expect(await listLayout.evaluate((button) => button.parentElement === button.closest(".inbox-head").lastElementChild)).toBe(true);
    const capturePrefix = `controls-${width}-${view}-inset-${inset}`;
    await captureLayout(page, `${capturePrefix}-list.png`);
    const taskKey = '[data-key="tracker_task:same-task"]';
    const rows = view === "projects"
      ? [list.locator(".inbox-project-agent"), list.locator(`${taskKey} [data-project-conversation]`)]
      : [list.locator(".conversation-row").filter({ hasText: "Coordinator for " }).locator("button[data-conversation-key]"),
        list.locator(`${taskKey} button[data-conversation-key]`)];
    const backLabel = view === "projects" ? "Back to Projects" : "Back to Inbox";
    for (const [kind, row, header, title] of [
      ["agent", rows[0], ".rail-head", ".rail-who"],
      ["task", rows[1], ".task-chat-header", ".task-chat-heading"],
    ]) {
      if (view === "inbox" && kind === "task" && !(await row.isVisible())) {
        await list.getByRole("button", { name: /^Unread/ }).click();
      }
      await row.click();
      const host = page.locator(`#conversation-host[data-conversation="${kind}"]`);
      const head = host.locator(`${header}:visible`);
      const open = head.getByRole("link", { name: "Open in project" }).or(head.getByRole("button", { name: "Open in project" }));
      await open.waitFor();
      const loadedTitle = kind === "agent" ? `Chat on ${fixture[0].name}` : `Task on ${fixture[0].name}`;
      await head.getByText(loadedTitle, { exact: true }).waitFor();
      const back = head.getByRole("button", { name: backLabel });
      await expectChevronBack(back);
      const phone = width <= 520;
      const endLabel = phone ? "Close chat" : "Inbox layout";
      const layout = head.getByRole("button", { name: "Inbox layout" });
      const end = head.getByRole("button", { name: endLabel });
      await captureLayout(page, `${capturePrefix}-${kind}.png`);
      const measured = await head.evaluate((el, title) => {
        const box = (node) => node.getBoundingClientRect().toJSON();
        const controls = [...el.querySelectorAll("button, a[href]")].filter((node) => node.getClientRects().length);
        return { header: box(el), title: box(el.querySelector(title)), endPadding: parseFloat(getComputedStyle(el).paddingRight),
          controls: controls.map((node) => {
            const bounds = box(node);
            const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
            return { ...bounds, hit: node.contains(hit), label: node.getAttribute("aria-label") || node.textContent.trim() };
          }) };
      }, title);
      if (process.env.BUILD_LAYOUT_SCREENSHOTS) console.info(JSON.stringify({ width, view, inset, kind, ...measured }));
      expect(await layout.isVisible()).toBe(!phone);
      expect(await end.count()).toBe(1);
      if (!phone) expect(await layout.locator("svg").evaluate((svg) => svg.outerHTML)).toBe(icon);
      const bounds = await end.boundingBox();
      expect([bounds.width, bounds.height]).toEqual([size.width, size.height]);
      const labels = measured.controls.map(({ label }) => label);
      expect(labels.slice(-2)).toEqual(["Open in project", endLabel]);
      expect(measured.controls.at(-1).right).toBeLessThanOrEqual(measured.header.right - measured.endPadding + 0.5);
      if (kind === "agent") expect(labels).toEqual([
        backLabel, "Secrets this agent can use", "TUI", expect.stringContaining("Remove "),
        "Watching", "Conversation menu", "Open in project", endLabel,
      ]);
      for (const [index, control] of measured.controls.entries()) {
        expect(control.hit, control.label).toBe(true);
        expect(control.right).toBeLessThanOrEqual(measured.header.right);
        expect(control.left).toBeGreaterThanOrEqual(control.top < 44 ? inset : measured.header.left);
        expect(control.bottom).toBeLessThanOrEqual(measured.title.top + 1);
        const previous = measured.controls[index - 1];
        if (previous && control.top < previous.bottom) expect(control.left).toBeGreaterThanOrEqual(previous.right);
        if (previous) expect(control.top).toBeGreaterThanOrEqual(previous.top - 4);
      }
      if (preferred !== "two") {
        const otherView = view === "inbox" ? "projects" : "inbox";
        const otherLabel = otherView === "projects" ? "Back to Projects" : "Back to Inbox";
        const geometry = await backGeometry(back);
        await host.evaluate((element, fromProjects) => element.toggleAttribute("data-from-projects", fromProjects),
          otherView === "projects");
        const otherBack = head.getByRole("button", { name: otherLabel });
        await expectChevronBack(otherBack);
        expect(await backGeometry(otherBack)).toEqual(geometry);
        await host.evaluate((element, fromProjects) => element.toggleAttribute("data-from-projects", fromProjects),
          view === "projects");
      }
      if (kind === "task" && width === 320) {
        const dot = await head.locator(".task-chat-identity-dot").boundingBox();
        const branch = await head.locator(".task-chat-identity-branch").boundingBox();
        expect(dot.y).toBeGreaterThanOrEqual(branch.y);
        expect(dot.y + dot.height).toBeLessThanOrEqual(branch.y + branch.height);
      }
      if (preferred === "one") {
        const firstMessage = kind === "agent" ? host.getByText(`Message from ${fixture[0].name}`, { exact: true })
          : host.locator(".task-chat-message").first();
        await firstMessage.waitFor();
        expect((await firstMessage.boundingBox()).y).toBeGreaterThanOrEqual(measured.header.bottom);
        await back.focus();
        await page.keyboard.press("Tab");
        const next = kind === "agent" ? head.getByRole("button", { name: "Secrets this agent can use" }) : open;
        expect(await next.evaluate((node) => node === document.activeElement)).toBe(true);
      }
      const layoutFocused = () => layout.evaluate((node) => node === document.activeElement);
      await open.focus();
      await page.keyboard.press("Tab");
      expect(await end.evaluate((node) => node === document.activeElement)).toBe(true);
      if (!phone) await page.keyboard.press("Enter");
      if (!phone) {
        await page.getByRole("menu", { name: "Inbox layout" }).waitFor();
        await page.keyboard.press("Escape");
        expect(await layoutFocused()).toBe(true);
      }
      if (preferred === "two") {
        const original = await layout.elementHandle();
        for (const mode of ["one", "two"]) {
          await chooseLayoutWithKeyboard(page, mode);
          expect(await layoutFocused()).toBe(true);
          expect(await original.evaluate((node) => node === document.activeElement)).toBe(true);
        }
        await original.dispose();
      }
      await back.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => row.evaluate((node) => node.contains(document.activeElement))).toBe(true);
      expect(await list.isVisible()).toBe(true);
    }
  }, { width, height: 760 });
}, 60_000);

async function expectChevronBack(back) {
  await back.waitFor();
  expect((await back.textContent()).trim()).toBe("");
  expect(await back.locator("svg.lucide-chevron-left").count()).toBe(1);
}

function backGeometry(back) {
  return back.evaluate((button) => {
    const head = button.closest(".rail-head, .task-chat-header");
    const box = (element) => element.getBoundingClientRect().toJSON();
    const divider = head.querySelector(".chat-head-rule, .task-chat-rule");
    const crumb = head.querySelector(".chat-head-crumbs, .task-chat-crumb");
    const buttonStyle = getComputedStyle(button);
    return { button: box(button), glyph: box(button.querySelector("svg")), color: buttonStyle.color,
      crumb: crumb && box(crumb), divider: divider && { box: box(divider), color: getComputedStyle(divider).backgroundColor } };
  });
}

it.each([
  { width: 390, preferred: "workspace" },
  { width: 901, preferred: "one" },
])("matches the Inbox and Projects loading headers at $width px", async ({ width, preferred }) => {
  await session.withPage(async ({ page, basePath }) => {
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
      await expectChevronBack(inboxBack);
      const geometry = await backGeometry(inboxBack);
      await captureLayout(page, `back-loading-${width}-${kind}-inbox.png`);
      await host.evaluate((element) => element.setAttribute("data-from-projects", ""));
      const projectsBack = head.getByRole("button", { name: "Back to Projects" });
      await expectChevronBack(projectsBack);
      expect(await backGeometry(projectsBack)).toEqual(geometry);
      await captureLayout(page, `back-loading-${width}-${kind}-projects.png`);
    }
  }, { width, height: 760 });
});
