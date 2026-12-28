import { afterAll, beforeAll, expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { hostedShellHtml } from "./hostedChatShell.mjs";
import { captureLayout, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = {
  contexts: "src/core/deviceContexts.js", inbox: "src/core/inboxShell.js", shell: "src/core/shell.js",
  router: "src/core/router.js", tracker: "src/core/trackerCache.js",
};
let session;
beforeAll(async () => {
  session = await openLayoutSession({ moduleGroups: chatOverviewModuleGroups(modules).map(Object.values) });
}, 30_000);
afterAll(async () => { await session?.close(); });

async function startTask({ fixture, surface, authorKind }) {
  const { app, cache, tracker, contexts, feed, inbox, router, shell, merge } = window.__layoutModules;
  const projectId = "proj-1";
  const deviceId = "task-device";
  const otherDevice = "other-device";
  const workspaceId = "author-workspace";
  const project = { id: projectId, project_id: projectId, entity_id: "project-run", name: "Build" };
  const workspace = { id: workspaceId, project_id: projectId, entity_id: "workspace-run", name: "Author workspace" };
  const coordinator = { id: "project-coordinator", name: "Coordinator", project_role: "coordinator", ordinal: 1 };
  const reviewer = { id: "project-reviewer", name: "Project reviewer", project_role: "worker", ordinal: 2 };
  const worker = { id: "agent-workspace", name: "Workspace author", ordinal: 1, workspace_id: workspaceId };
  const authors = { project: reviewer, workspace: worker };
  const author = authors[authorKind];
  const now = "2026-12-18T20:00:00Z";
  const devices = [{ id: otherDevice, name: "Other computer" }, { id: deviceId, name: "Task computer" }];
  await cache.writeCached(cache.DEVICES_ADDRESS, devices);
  for (const device of devices) {
    const id = device.id;
    const projects = [{ ...project, deviceId: id, projectKey: `${id}/${projectId}` }];
    const workspaces = [merge.stampWorkspace(workspace, id)];
    const rows = [
      { entity_id: project.entity_id, kind: "project", pinned_agent_id: coordinator.id, agents: [coordinator, reviewer] },
      { entity_id: workspace.entity_id, kind: "workspace", workspace_id: workspaceId, agents: [worker] },
    ].map(row => ({ ...row, project_id: projectId, deviceId: id, projectKey: `${id}/${projectId}`, anchor: now,
      agents: row.agents.map(agent => ({ ...agent, provider: "codex", watched: true, state: "live" })) }));
    await cache.writeCached({ deviceId: id, entityId: "", kind: "projects" }, projects);
    await cache.writeCached({ deviceId: id, entityId: "", kind: "workspaces" }, workspaces);
    await cache.writeCached({ deviceId: id, entityId: "", kind: "feed" }, { projects, workspaces, items: rows, runs: rows });
    for (const row of rows) {
      await cache.writeCached({ deviceId: id, entityId: row.entity_id, kind: "row" }, row);
      for (const agent of row.agents) {
        await cache.writeCached({ deviceId: id, entityId: row.entity_id, kind: "thread", sub: agent.id }, { items: [
          { type: "message", data: { sequence: 1, role: "agent", created_at: now, body: `${id} reply from ${agent.name}.` } },
        ], deliveredSequence: 1 });
      }
    }
    contexts.knownDeviceContext(id);
  }
  const taskId = "task-author-chat";
  const task = {
    ...fixture, id: taskId, number: 42, title: "Retain the task while reading", body: "Task description.", status: "in_progress",
    assignee: { kind: "agent", agent_id: worker.id }, links: { workspace_ids: [workspaceId] },
    identities: Object.fromEntries([...Object.values(authors), coordinator, { id: "agent-removed", name: "Removed author" }]
      .map(({ id, workspace_id, ...agent }) => [id, { ...agent, agent_id: id, workspace_id, available: id !== "agent-removed" }])),
  };
  const timeline = Array.from({ length: 30 }, (_, index) => ({
    type: "comment", id: `tc-author-${index}`, created_at: now,
    author: {
      13: { kind: "agent", agent_id: coordinator.id },
      14: { kind: "agent", agent_id: author.id },
      15: { kind: "agent", agent_id: "agent-removed" },
    }[index] || { kind: "user" },
    body: `Task comment ${index}. ${"Context for this discussion. ".repeat(6)}`,
  }));
  await tracker.writeTaskRecord(deviceId, projectId, taskId, tracker.taskRecord(task, timeline));
  await tracker.writeTasksRecord(deviceId, projectId, { tasks: [task], columns: [] });
  app.App.devices = devices;
  app.App.selectedDeviceId = otherDevice;
  app.App.gated = false;
  const route = surface === "workspace"
    ? { name: "workspace", workspaceId, tab: "tasks", agent: worker.id }
    : { name: "trackerTask", commentId: "tc-author-14", agent: coordinator.id };
  history.replaceState(null, "", router.hashFromRoute({ ...route, deviceId, projectId, taskId }));
  await inbox.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  await app.render();
  // A cached task can accept Send before its device has a session (#683).
  window.__connectDevices = () => devices.forEach(({ id }) => {
    const call = (method, params) => {
      if (method !== "tasks.comment") return new Promise(() => {});
      window.__commentCalls = [...(window.__commentCalls || []), { deviceId: id, ...params }];
      return Promise.resolve({ comment: { type: "comment", id: "tc-sent", author: { kind: "user" }, created_at: now, ...params } });
    };
    contexts.adoptDeviceSession({ deviceId: id, call });
  });
  window.__authorChatState = () => ({ route: app.App.route, chat: shell.chosenChat() });
}

/** This fixture paints no toolbar. The page and the console keep the rows they have under one. */
const STANDING_ROWS = "#view-body { grid-row:2; } #console-region { grid-row:3; }";

/** Whether every control of the focused composer is the thing a tap on it reaches. */
const composerUncovered = (page) => page.evaluate(() =>
  [...document.querySelectorAll("[data-task-comment-bar] .composer :is(textarea, button)")].filter((control) => control.checkVisibility())
    .every((control) => {
      const { left, right, top, bottom } = control.getBoundingClientRect();
      return control.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
    }));

/** On a phone, Back lands on the Inbox, which covers the page and makes it inert. */
const closeInbox = (page) => page.locator("#side-panel").getByRole("button", { name: "Close Inbox" }).click();

const AUTHOR = "#comment-tc-author-14 .task-comment-author a";
const DRAFT = "Unsent task comment";
async function parkOnAuthor(page, selector = AUTHOR) {
  return page.evaluate((selector) => {
    const pane = document.querySelector("#task-pane");
    const link = document.querySelector(selector);
    pane.scrollTop += link.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 3;
    window.__retainedTask = { pane, link, input: pane.querySelector("[data-task-comment-bar] textarea") };
  }, selector);
}

async function clearStickyHeader(page) {
  // Parking deep in the timeline queues a header collapse. Wait for its
  // ResizeObserver to update scroll padding before placing the click target.
  await page.waitForFunction(() => {
    const { pane } = window.__retainedTask;
    const head = pane.querySelector(".task-page-head[data-collapsed]");
    return head && pane.style.getPropertyValue("--task-page-head-height") === `${head.getBoundingClientRect().height}px`;
  });
  await page.evaluate(() => {
    const { pane, link } = window.__retainedTask;
    const head = pane.querySelector(".task-page-head");
    pane.scrollTop += link.getBoundingClientRect().top - head.getBoundingClientRect().bottom - 12;
  });
  await page.waitForFunction(() => {
    const { link } = window.__retainedTask;
    const { left, right, top, bottom } = link.getBoundingClientRect();
    return [left + 1, right - 1].every((x) => [top + 1, bottom - 1].every((y) =>
      link.contains(document.elementFromPoint(x, y))));
  });
}

const chatReply = (page, name) =>
  page.locator("#agent-rail").getByText(`task-device reply from ${name}.`, { exact: true });

const readTask = (page) => page.evaluate(() => {
  const { pane, link, input } = window.__retainedTask;
  const draft = pane.querySelector("[data-task-comment-bar] textarea");
  return {
    mounted: pane === document.querySelector("#task-pane") && link.isConnected && draft === input,
    hash: location.hash, route: window.__authorChatState().route,
    scroll: pane.scrollTop,
    draft: draft?.value,
  };
});

it.each([
  { surface: "workspace", authorKind: "project", name: "Project reviewer", width: 1280, activation: "click" },
  { surface: "task", authorKind: "project", name: "Project reviewer", width: 1280, activation: "Enter" },
  { surface: "workspace", authorKind: "workspace", name: "Workspace author", width: 390, activation: "Enter" },
  { surface: "workspace", authorKind: "workspace", name: "Workspace author", width: 1280, activation: "click" },
])("opens $authorKind chat with $activation from $surface at $width px and keeps the task", async ({
  surface, authorKind, name, width, activation,
}) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5_000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), {
      basePath, styles: STANDING_ROWS,
    });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(startTask, { fixture: answer.result.task, surface, authorKind });
    // The fixture enters with a URL-bound chat. Close its panel before using the task.
    const back = page.locator("#rail-panel [data-chat-back]");
    await back.waitFor();
    await back.click();
    if (width === 390) await closeInbox(page);
    const author = page.locator(AUTHOR);
    await author.waitFor();
    await page.locator("#task-pane [data-task-comment-bar] textarea").fill(DRAFT);
    await parkOnAuthor(page);
    if (activation === "click") await clearStickyHeader(page);
    else await author.focus();
    const before = await readTask(page);
    expect(before.scroll).toBeGreaterThan(0);
    expect(before.draft).toBe(DRAFT);
    expect(await page.locator("#comment-tc-author-15 .task-comment-author").innerText()).toContain("Removed author");
    expect(await page.locator("#comment-tc-author-15 .task-comment-author a").count()).toBe(0);
    const destination = await author.getAttribute("href");
    expect(destination).toMatch(/^#\/device\/task-device\/project\/proj-1/);
    if (activation === "click") await author.click();
    else await author.press("Enter");

    await chatReply(page, name).waitFor();
    await captureLayout(page, `author-chat-${surface}-${authorKind}-${width}.png`);
    expect(await readTask(page)).toEqual(before);
    expect(await page.evaluate(() => window.__authorChatState().chat.route.deviceId)).toBe("task-device");
    expect(await page.locator("#conversation-host").getAttribute("data-from-projects")).toBeNull();

    if (surface === "task") {
      const second = "#comment-tc-author-13 .task-comment-author a";
      await parkOnAuthor(page, second);
      await page.locator(second).scrollIntoViewIfNeeded();
      const beforeSwitch = await readTask(page);
      await page.locator(second).click();
      await chatReply(page, "Coordinator").waitFor();
      expect(await readTask(page)).toEqual(beforeSwitch);
      expect(await page.evaluate(() => window.__authorChatState().chat.agentId)).toBe("project-coordinator");
      expect(await page.locator("#conversation-host").getAttribute("data-from-projects")).toBeNull();
      await captureLayout(page, "author-chat-same-host-switch.png");
    }
    if (width === 390) {
      await page.keyboard.press("Escape");
      await author.waitFor();
      expect(await readTask(page)).toEqual(before);
      await captureLayout(page, "author-chat-narrow-return.png");
    }
    if (surface === "workspace" && authorKind === "project") {
      await back.click();
      await page.evaluate((selector) => {
        document.addEventListener("click", (event) => {
          if (event.target.closest(selector)) window.__modifiedActivation = {
            control: event.ctrlKey, prevented: event.defaultPrevented, hash: event.target.closest(selector).hash,
          };
        });
      }, AUTHOR);
      await author.click({ modifiers: ["Control"] });
      expect(await page.evaluate(() => window.__modifiedActivation))
        .toEqual({ control: true, prevented: false, hash: destination });
      expect(await readTask(page)).toEqual(before);
      await author.click();
      const project = page.locator("#conversation-host .rail-head").getByRole("link", { name: "Go to project Build" });
      const projectPage = "#/device/task-device/project/proj-1";
      expect(await project.getAttribute("href")).toBe(projectPage);
      await project.locator("svg").click();
      await page.waitForFunction((hash) => location.hash === hash, projectPage);
    }
  }, { width, height: 844 });
}, 45_000);

it("sends a comment from the focused composer at 390px once the Inbox is closed", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5_000);
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath, styles: STANDING_ROWS });
    await loadChatOverviewModules(page, basePath, modules);
    await page.evaluate(startTask, { fixture: answer.result.task, surface: "task", authorKind: "project" });
    await page.locator("#rail-panel [data-chat-back]").click();
    await closeInbox(page);
    const field = page.locator("#task-pane [data-task-comment-bar] textarea");
    await field.tap();
    await page.keyboard.type("First line");
    await page.keyboard.press("Enter");
    await page.keyboard.type("second line");
    expect(await field.evaluate((input) => input === document.activeElement)).toBe(true);
    expect(await field.inputValue()).toBe("First line\nsecond line");
    expect(await page.evaluate(() => window.__commentCalls)).toBeUndefined();
    await expect.poll(() => composerUncovered(page)).toBe(true);
    await captureLayout(page, "task-composer-focused-390.png");
    await page.keyboard.press("Control+Enter");
    await expect.poll(() => field.inputValue()).toBe("");
    expect(await page.evaluate(() => window.__commentCalls)).toBeUndefined();
    await page.evaluate(() => window.__connectDevices());
    await page.waitForFunction(() => window.__commentCalls?.length);
    expect(await page.evaluate(() => window.__commentCalls)).toMatchObject([
      { deviceId: "task-device", task_id: "task-author-chat", body: "First line\nsecond line" },
    ]);
  }, { width: 390, height: 844, hasTouch: true });
}, 45_000);
