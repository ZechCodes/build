// The grouped Inbox over cached fixture data: two projects, each with its own
// agent (the coordinator) beside two others, and a task with unread comments.
import { readFileSync } from "node:fs";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

export const groupedInboxModules = { app: "src/appState.js", feed: "src/core/taskFeed.js", cache: "src/core/localCache.js",
  rail: "src/core/inboxShell.js", theme: "src/core/theme.js", tracker: "src/core/trackerCache.js",
  layout: "src/core/layoutController.js" };
const body = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

export async function mountGroupedInbox(page, basePath, mobile, extraProjects = []) {
  await page.emulateMedia({ reducedMotion: mobile ? "reduce" : "no-preference" });
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, groupedInboxModules, basePath);
  await page.evaluate(async ({ mobile, extraProjects }) => {
    const { app, cache, feed, rail, theme, tracker } = window.__layoutModules;
    const deviceId = "device";
    const address = kind => ({ kind, deviceId, entityId: "" });
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: deviceId, name: "Laptop" }],
      deviceFilter: null, selectedDeviceId: deviceId });
    theme.applyTheme(mobile ? "dark" : "light");
    const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
    const projects = ["Build", "Notes", ...extraProjects].map(id => ({ id, name: id, project_id: id,
      projectKey: deviceId + "/" + id, deviceId, entity_id: "run-" + id }));
    const items = projects.map((project, i) => ({ kind: "branch", project_id: project.id,
      deviceId, projectKey: project.projectKey, run_id: project.entity_id,
      agents: [
        { id: "a" + i, watched: true, unread_count: i + 1, provider: i ? "claude_adk" : "codex_app_server",
          name: i ? "Designer" : null, project_role: "coordinator",
          topic: i ? "Design review" : "Ship dev changes", last_message_at: ago(8 + i) },
        { id: "w" + i, watched: true, working: true, provider: i ? "pi" : "opencode",
          name: i ? "Timeline" : "File previews", last_message_at: ago(24) },
        { id: "i" + i, watched: true, name: "Drafts", last_message_at: ago(31) },
      ] }));
    await cache.writeCached(address("feed"), { items, runs: [], projects, workspaces: [] });
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("workspaces"), []);
    const task = { id: "test", number: 12, title: "Fix inbox ordering on devices with long project names",
      project_id: "Build", state: "open", status: "ready", watched: true,
      unread_count: 3, created_at: ago(50), updated_at: ago(2), last_comment_at: ago(2) };
    await tracker.writeTasksRecord(deviceId, "Build", tracker.tasksRecord([task], []));
    await rail.initInboxRail();
    await feed.startFeed();
  }, { mobile, extraProjects });
  // A phone is too narrow to dock the inbox: it floats, closed until its
  // button is pressed (#1667).
  if (mobile) await page.locator("#inbox-open").click();
  await page.locator(".conversation-row").nth(2).waitFor({ state: "visible", timeout: 5000 });
}
