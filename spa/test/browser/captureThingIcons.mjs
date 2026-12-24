// Before and after evidence for #464: the small surfaces that name or create a
// thing, each drawn by its production renderer. Run from spa/:
//   CAPTURE_DIR=/some/dir node test/browser/captureThingIcons.mjs
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules, seedChatOverview } from "./chatOverviewSeed.mjs";

const directory = process.env.CAPTURE_DIR || "/tmp/thing-icons-evidence";
await mkdir(directory, { recursive: true });

const MODULES = {
  agentModes: "src/core/agentModes.js",
  roles: "src/core/agentRolesPanel.js",
  fallback: "src/core/defaultHarness.js",
  projectAgent: "src/core/projectAgentSetting.js",
  defaults: "src/core/harnessDefaults.js",
  lifecycle: "src/core/workspaceLifecycleSetting.js",
  isolation: "src/core/isolation.js",
  watching: "src/core/watchSetting.js",
  console: "src/core/console.js",
  search: "src/core/globalSearchRows.js",
  inbox: "src/core/inboxGroupView.js",
  review: "src/core/taskReviewSummaryRender.js",
  activity: "src/core/agentActivity.js",
  shade: "src/core/mismatchShadeRender.js",
};
// The app first: its module graph has a cycle that only resolves from there.
const APP = { app: "src/app.js" };
const VIEWPORTS = [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844, hasTouch: true }]];

/** Runs in the page. */
async function drawSurfaces() {
  const { agentModes, roles, fallback, projectAgent, defaults, lifecycle, isolation, watching, console: strip, search, inbox, review, activity, shade } = window.__layoutModules;
  const headings = [agentModes.agentModesPanelHtml(), roles.agentRolesPanelHtml(), fallback.defaultHarnessPanelHtml(),
    projectAgent.projectAgentPanelHtml(), defaults.harnessDefaultsPanelHtml(), lifecycle.workspaceLifecyclePanelHtml(),
    isolation.isolationPanelHtml(), watching.watchSettingPanelHtml()]
    .map((html) => new DOMParser().parseFromString(html, "text/html").querySelector("h3").outerHTML).join("");
  const rows = ["agent", "task", "project", "workspace"].map((kind) => search.entryHtml({ type: "row", key: kind,
    row: { kind, name: `A ${kind}`, hash: "#/", context: "Build", status: "", badge: { name: "Build", key: "p" } } })).join("");
  document.querySelector("#surfaces").innerHTML = `<div class="panel">${headings}</div>
    <div class="global-search">${rows}</div>
    <div class="console-tabs">${strip.consoleTabHtml({ id: "t", label: "Shell 1" }, "t")}${strip.consoleNewTerminalHtml()}</div>
    <p>${review.taskReviewSummaryHtml({ status: "open" })}</p>
    <div id="inbox-rail" style="position:static;width:280px;height:200px"><div id="inbox-add"></div></div>
    <div class="rail-chat"><header></header><div id="activity"></div></div>
    <div>${shade.shadeHtml({ heading: "This chat is about something else", note: "Stay here",
    choices: ["task", "project", "workspace", "agent", "pick"].map((act) => ({ act, kind: act, name: act === "pick" ? "" : `A ${act}` })) })}</div>`;
  inbox.mountInboxAdd(document.querySelector("#inbox-add"), () => {});
  document.querySelector("#inbox-add .caret").click();
  const pill = activity.mountAgentActivity(document.querySelector("#activity"), { key: "run:agent", onOpenThreadItem: () => {} });
  await pill.ready;
  pill.set({ subagents: [{ id: "s", label: "Sub-agent", state: "running" }], shells: [{ id: "sh", description: "cargo test", state: "running" }],
    tasks: [{ id: "t", number: 7, title: "Held task", state: "in_progress" }] });
}

/** One surface failing leaves the others to be drawn; the run still fails. */
async function attempt(name, draw) {
  try { await draw(); } catch (error) { process.exitCode = 1; console.error("%s failed:", name, error); }
}

const session = await openLayoutSession({ moduleGroups: [...chatOverviewModuleGroups(), MODULES].map(Object.values) });
try {
  for (const [label, viewport] of VIEWPORTS) {
    for (const theme of ["light", "dark"]) {
      await attempt(`surfaces ${label} ${theme}`, () => session.withPage(async ({ page, basePath }) => {
        await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
        await mountLayout(page, '<main id="surfaces"></main>', { basePath, styles: "#surfaces{padding:16px;display:grid;gap:16px}" });
        await loadBrowserModules(page, APP, basePath);
        await loadBrowserModules(page, MODULES, basePath);
        await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
        await page.evaluate(drawSurfaces);
        await page.screenshot({ path: join(directory, `surfaces-${label}-${theme}.png`), fullPage: true });
      }, viewport));
    }
    await attempt(`overview ${label}`, () => session.withPage(async ({ page, basePath }) => {
      const shell = `<div id="shell"><div id="view"><div id="view-head"><header id="toolbar"></header><nav id="dir-rail"></nav></div>
        <div id="view-body"><main id="root"></main><aside id="agent-rail" aria-label="Agents"></aside></div></div></div>`;
      await mountLayout(page, shell, { basePath });
      await loadChatOverviewModules(page, basePath);
      await page.evaluate(seedChatOverview);
      const toggle = page.locator(".rail-bubble-add + .rail-overview-toggle");
      await toggle.waitFor();
      await page.screenshot({ path: join(directory, `strip-${label}.png`) });
      await toggle.click();
      await page.locator(".rail-overview-add").first().waitFor();
      await page.screenshot({ path: join(directory, `overview-${label}.png`) });
    }, viewport));
  }
} finally { await session.close(); }
