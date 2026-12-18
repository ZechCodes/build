import { expect, it } from "vitest";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { hostedShellHtml } from "./hostedChatShell.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const modules = { ...sidePanelModules, tracker: "src/core/trackerCache.js",
  filter: "src/core/deviceFilter.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));
const PAGE = "#/inbox";
const devices = [{ id: "goblin", name: "Goblin" }, { id: "beast", name: "the-beast" }];

async function seedProjects({ devices, preferred, path }) {
  const { app, cache, contexts, feed, layout, shell, tracker, ui } = window.__layoutModules;
  const now = new Date().toISOString();
  await cache.writeCached(cache.DEVICES_ADDRESS, devices);
  for (const { id: deviceId, name } of devices) {
    const projectId = "build";
    const entityId = "project-run";
    const projectKey = `${deviceId}/${projectId}`;
    const project = { id: projectId, project_id: projectId, deviceId, projectKey, name: "Build", entity_id: entityId };
    const agent = { id: "coordinator", name: "Coordinator", topic: `Chat on ${name}`, ordinal: 1, provider: "codex", watched: true };
    const row = { kind: "project", project_id: projectId, entity_id: entityId, projectKey, deviceId,
      pinned_agent_id: agent.id, anchor: now, last_activity: now, agents: [agent] };
    const write = (kind, value, entity = "", sub) => cache.writeCached({ deviceId, entityId: entity, kind, sub }, value);
    await write("projects", [project]);
    await write("workspaces", []);
    await write("feed", { items: [row], runs: [row], projects: [project], workspaces: [] });
    await write("row", row, entityId);
    await write("thread", { items: [{ type: "message", data: { sequence: 1, role: "agent", body: `Message from ${name}` } }],
      deliveredSequence: 1 }, entityId, agent.id);
    const task = { id: "same-task", project_id: projectId, number: 13, title: `Task on ${name}`,
      body: "", state: "open", status: "in_progress", watched: true, created_at: now, updated_at: now };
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
  const up = page.getByRole("button", { name: "Back to Projects" });
  await up.waitFor({ timeout: 4000 });
  expect(await up.locator("svg.lucide-arrow-up").count()).toBe(1);
  const arrow = await up.boundingBox();
  if (split) expect(arrow.x).toBeGreaterThanOrEqual(title.x + title.width);
  else expect(arrow.y + arrow.height).toBeLessThanOrEqual(title.y);
  if (split) {
    expect(await row.isVisible()).toBe(true);
    expect(await row.getAttribute("aria-current")).toBe("true");
  }
  if (capture) await captureLayout(page, `projects-${name}-${kind}-${split ? "two" : "narrow"}.png`);
  if (split && kind === "agent" && !capture) {
    await page.locator('[data-inbox-view="inbox"]').click();
    await page.locator("#inbox-list[data-view=inbox]").waitFor();
  }
  await up.focus();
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
