import { expect, it } from "vitest";
import { openAgentsMenu } from "./agentsMenuAccess.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

// The real wizard submission and progress are covered in createProject.test.js.
// Begin at its result here, reached through the normal Inbox button.
const finishWizard = {
  name: "finish-inbox-project-wizard",
  enforce: "pre",
  resolveId(source, importer) {
    return source === "./createWorkspaceWizard.js" && importer?.endsWith("/inboxCreateProject.js")
      ? "\0finish-inbox-project-wizard" : null;
  },
  load(id) {
    if (id === "\0finish-inbox-project-wizard") {
      return "export const openCreateWorkspaceWizard = options => ({ ready: window.__finishProject(options) });";
    }
  },
};

const modules = { created: "src/core/createdProjectConversation.js", layout: "src/core/layoutController.js" };
const session = await useLayoutSession([deviceShim, flowTerminalShim, finishWizard],
  chatOverviewModuleGroups({ ...projectFlowModules, ...modules }).map(Object.values));

async function inboxBeforeCreation(page, basePath, theme) {
  await mountProjectFlow(page, basePath, { theme, modules });
  await page.evaluate(async () => {
    const { app, cache, created, layout, toolbar } = window.__layoutModules;
    const deviceId = "flow-device";
    const project = { project_id: "spring", name: "Spring release", environment_id: "web", environment_name: "Web app",
      sources: [{ id: "web", name: "Web app", path: "/fixture/web", is_git: true }] };
    const agent = { id: "spring-pin", project_role: "coordinator", conversation_id: "spring-chat", thread_id: "spring-thread",
      thread_generation_revision: 1, ordinal: 1, provider: "codex_app_server", model: "gpt-6-astra", state: "idle",
      watched: true, level: "messages", unread_count: 0 };
    const conversation = { project_id: "spring", entity_id: "spring-owner", run_id: "spring-owner", pinned_agent_id: agent.id, agents: [agent] };
    window.__finishProject = async ({ projectOnly, navigate }) => {
      if (!projectOnly) throw new Error("Expected project-only creation");
      await created.cacheCreatedProjectConversation(deviceId, project, conversation);
      await navigate(created.createdProjectRoute(deviceId, project, conversation), project);
    };
    window.__flowCalls.length = 0;
    const call = window.__flowCall;
    window.__flowCall = (id, method, params) => {
      if (method === "agent.list" && params.entity_id === conversation.entity_id) return Promise.resolve(conversation);
      return call(id, method, params);
    };
    app.App.devices = [{ id: deviceId, name: "Laptop" }];
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    for (const id of [deviceId, "other-device"]) {
      const seed = (kind, value) => cache.writeCached({ deviceId: id, entityId: "", kind }, value);
      await seed("projects", []);
      await seed("workspaces", []);
      await seed("feed", { items: [], runs: [] });
    }
    await layout.setLayoutPreference("two");
    history.replaceState(null, "", "#/inbox");
    app.initRouter();
    app.render();
    await toolbar.initToolbar();
    toolbar.toolbarRouteChanged();
    layout.revealFace("list", { still: true });
  });
}

const views = [320, 390, 1280].flatMap(width => ["light", "dark"].map(theme => ({ width, theme })));
it.each(views)("opens the silent coordinator and shows Tasks without a workspace prompt at $width px in $theme", async ({ width, theme }) => {
  const phone = width < 1280;
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await inboxBeforeCreation(page, basePath, theme);
    await page.locator("#inbox-add button").first().click();
    await page.locator('[data-inbox-create="project"]').click();
    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 5000 })
      .toBe("#/device/flow-device/project/spring?agent=spring-pin");

    // The draft box also appears while the rail is still looking up the agent.
    const composer = page.locator('#agent-rail #rail-panel[data-conversation="spring-owner:spring-pin:spring-thread"] #railinput');
    await composer.waitFor();
    expect(await page.locator("#agent-rail .rail-who-name").textContent()).toBe("Spring release Builder");
    expect(await composer.inputValue()).toBe("");
    expect(await composer.isEditable()).toBe(true);
    if (!phone) {
      await expect.poll(() => composer.evaluate(el => el === document.activeElement), { timeout: 5000 }).toBe(true);
    }
    await captureLayout(page, `new-project-conversation-${width}-${theme}.png`);

    // On a phone the conversation fills the panel, with Back taking the list again.
    if (phone) await page.locator("#side-panel [data-chat-back]:visible").click();
    const row = page.locator('[data-inbox-group="idle"] [data-conversation-key]').filter({ hasText: "Spring release" });
    await row.waitFor();
    expect(await row.textContent()).toContain("Spring release Builder");
    if (phone) await captureLayout(page, `new-project-inbox-${width}-${theme}.png`);

    await clearFlowPage(page);
    const tasks = page.locator("#project-pane");
    await tasks.getByRole("searchbox", { name: "Search tasks" }).waitFor();
    expect(await tasks.getByText("No workspaces yet").count()).toBe(0);
    expect(await tasks.locator(".task-head:first-child").count()).toBe(1);
    expect(await tasks.getByRole("button", { name: "New task" }).evaluate(button => {
      const box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
    })).toBe(true);
    await captureLayout(page, `new-project-page-${width}-${theme}.png`);

    await openAgentsMenu(page);
    await page.getByRole("button", { name: "New workspace in Spring release" }).click();
    await page.locator("#create-scrim h3", { hasText: "New workspace in Spring release" }).waitFor();
    await page.locator("#create-scrim [data-create-cancel]").click();
    await page.locator("#create-scrim").waitFor({ state: "detached" });
    const sent = await page.evaluate(() => window.__flowCalls.filter(call =>
      ["workspace.create", "thread.post", "project.ensure_conversation"].includes(call.method)));
    expect(sent).toEqual([]);
  }, { width, height: phone ? 680 : 800, hasTouch: phone });
}, 60_000);
