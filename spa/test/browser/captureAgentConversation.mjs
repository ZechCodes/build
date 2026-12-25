// Capture the agent conversation's head, transcript and composer (#1664) with
// the production conversation host over cached fixture data: no device session, no bridge.
// Run from spa/: node test/browser/captureAgentConversation.mjs [directory]
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadBrowserModules, openLayoutSession } from "./layoutHarness.mjs";
import { agentHeaderModules } from "./agentHeaderSeed.mjs";
import { mountNavigationBreadcrumbs, navigationAppShim } from "./navigationBreadcrumbSeed.mjs";

const directory = process.argv[2] || "/tmp/build-agent-conversation-1664";
await mkdir(directory, { recursive: true });

async function seedConversation(kind) {
  Object.assign(window.__layoutModules, window.__headerNavigation);
  const { app, shell, contexts, cache } = window.__layoutModules;
  const deviceId = "nav-device";
  const entityId = kind === "workspace" ? "current" : "build";
  const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const address = { deviceId, entityId: "", kind: kind === "workspace" ? "workspaces" : "projects" };
  const owners = (await cache.readCached(address)).value;
  await cache.writeCached(address, owners.map(owner => owner.id === entityId
    ? { ...owner, entity_id: entityId, project_id: "build" } : owner));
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
  contexts.knownDeviceContext(deviceId);
  shell.standShell({ ...app.App.route, agent: "header-agent" });
}

const session = await openLayoutSession({ plugins: [navigationAppShim] });
try {
  for (const { width, layout, kind, name } of [
    { width: 1280, layout: "two", kind: "project", name: "compact-project" },
    { width: 1280, layout: "two", kind: "workspace", name: "compact-workspace" },
    { width: 1280, layout: "one", kind: "workspace", name: "single-workspace" },
    { width: 390, layout: "one", kind: "project", name: "single-phone" },
    { width: 390, layout: "one", kind: "workspace", name: "single-phone-workspace" },
    { width: 1280, layout: "workspace", kind: "workspace", name: "floating-workspace" },
  ]) {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountNavigationBreadcrumbs(page, basePath, { theme: "light", kind, layout, inboxHeader: true });
      await page.evaluate(() => { window.__headerNavigation = window.__layoutModules; });
      await loadBrowserModules(page, agentHeaderModules, basePath);
      await page.evaluate(seedConversation, kind);
      await page.waitForSelector(`.rail-head [data-harness-icon="${kind === "workspace" ? "claude_adk" : "project"}"]`);
      await page.waitForFunction(() => document.querySelector(".rail-who-work")?.textContent === "Care reconciliation rules");
      await page.evaluate(() => document.fonts.ready);
      for (const theme of ["light", "dark"]) {
        await page.evaluate((theme) => {
          window.__layoutModules.appearance.applyTheme(theme);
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
