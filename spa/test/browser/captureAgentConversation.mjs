// Capture the agent conversation's head, transcript and composer (#1664) with
// the production rail over cached fixture data: no device session, no bridge.
// Run from spa/: node test/browser/captureAgentConversation.mjs [directory]
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadBrowserModules, openLayoutSession } from "./layoutHarness.mjs";
import { mountNavigationBreadcrumbs, navigationAppShim } from "./navigationBreadcrumbSeed.mjs";

const directory = process.argv[2] || "/tmp/build-agent-conversation-1664";
await mkdir(directory, { recursive: true });

/** Runs in the page. `layout` is what the shell's `headerLayout()` would say,
 *  or null for a rail no conversation host has mounted. */
async function seedConversation({ layout, kind }) {
  Object.assign(window.__layoutModules, window.__headerNavigation);
  const { rail, cache, inbox } = window.__layoutModules;
  await inbox.setInboxCollapsed(true, { animate: false, persist: false, reveal: false });
  const deviceId = "nav-device";
  const entityId = kind === "workspace" ? "current" : "build";
  const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  if (kind === "workspace") {
    const address = { deviceId, entityId: "", kind: "workspaces" };
    const workspaces = (await cache.readCached(address)).value;
    await cache.writeCached(address, workspaces.map((workspace) => workspace.id === "current"
      ? { ...workspace, entity_id: entityId } : workspace));
  }
  await cache.writeCached({ deviceId, entityId, kind: "row" }, {
    kind, entity_id: entityId, project_id: "build", workspace_id: kind === "workspace" ? "current" : null, agents: [{
      id: "header-agent", ordinal: 1, provider: "claude_adk", state: "live",
      name: "Reviewer", topic: "Care reconciliation rules", model: "claude-opus-5",
      watched: true, working: false, unread_count: 0, has_terminal: false,
    }],
  });
  const message = (sequence, role, body, minutesAgo, extra = {}) =>
    ({ type: "message", data: { id: `m${sequence}`, sequence, role, body, created_at: at(minutesAgo), ...extra } });
  const tool = (sequence, summary, minutesAgo) =>
    ({ type: "event", data: { sequence, event: "tool_use", summary, created_at: at(minutesAgo) } });
  await cache.writeCached({ deviceId, entityId, kind: "thread", sub: "header-agent" }, { items: [
    message(1, "user", "Can you check how the reconciliation rules treat a visit that was rescheduled twice?", 26 * 60),
    message(2, "agent", "Yes. I will read the rule table and the two migrations that touch it, then say what happens to the second reschedule.", 26 * 60 - 1),
    tool(3, "Read rules/reconcile.py", 26 * 60 - 2),
    tool(4, "Read migrations/0042_reschedule.py", 26 * 60 - 2),
    tool(5, "Ran pytest tests/rules -q", 26 * 60 - 3),
    message(6, "agent", "The second reschedule keeps the **first** visit's reconciliation key, so both land on one care row. That is the behaviour the table documents:\n\n- one row per care episode\n- the latest start time wins\n- the earlier slot is kept as history", 26 * 60 - 4),
    message(7, "user", "Good. Does anything still read the old `slot_id` column?", 12),
    message(8, "agent", "Two readers do: the export job and the weekly digest. Neither writes to it.", 11),
    message(9, "agent", "I can move both to `care_row_id` in one change. The digest has a snapshot test that will need a new fixture.", 3),
  ] });
  window.__headerRail = rail.mountAgentRail(document.querySelector("#agent-rail"), {
    kind, deviceId, projectId: "build", entityId, projectName: "Build",
    workspaceId: kind === "workspace" ? "current" : null,
    openAgentId: "header-agent", panelOpen: true,
    ...(layout ? { headerLayout: () => layout } : null),
    call: async (method) => method === "models.list" ? { providers: [] } : { items: [] },
  });
}

const session = await openLayoutSession({ plugins: [navigationAppShim] });
try {
  for (const { width, layout, kind, name } of [
    { width: 1280, layout: "two-column", kind: "project", name: "compact-project" },
    { width: 1280, layout: "two-column", kind: "workspace", name: "compact-workspace" },
    { width: 1280, layout: "single", kind: "workspace", name: "single-workspace" },
    { width: 390, layout: "single", kind: "project", name: "single-phone" },
    { width: 1280, layout: null, kind: "workspace", name: "page-rail" },
  ]) {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountNavigationBreadcrumbs(page, basePath, { theme: "light", kind, inboxHeader: true });
      await page.evaluate(() => { window.__headerNavigation = window.__layoutModules; });
      await loadBrowserModules(page, { rail: "src/core/agentRail.js" }, basePath);
      await page.evaluate(seedConversation, { layout, kind });
      await page.waitForSelector('.rail-head [data-harness-icon="claude_adk"]');
      await page.waitForFunction(() => document.querySelector(".rail-who-work")?.textContent === "Care reconciliation rules");
      await page.evaluate(() => document.fonts.ready);
      for (const theme of ["light", "dark"]) {
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          for (const animation of document.getAnimations()) {
            if (animation instanceof CSSTransition) animation.finish();
          }
        }, theme);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.screenshot({ path: join(directory, `${name}-${theme}.png`) });
      }
    }, { width, height: 844 });
  }
} finally {
  await session.close();
}
console.log(directory);
