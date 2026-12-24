// #1725 evidence: the project Workspaces tab with the real toolbar and the real
// project page, at a phone and a desktop width, before and after the toolbar +
// went. Leaves the page for a workspace and comes back, then creates through
// the Workspaces picker to show the remaining path still opens the wizard.
//   node test/browser/captureProjectToolbarPlus.mjs before|after <directory>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

const phase = process.argv[2] || "after";
const output = process.argv[3] || "/tmp/project-toolbar-plus";
await mkdir(output, { recursive: true });
const beforeBody = phase === "before"
  ? execFileSync("git", ["show", "origin/dev:spa/src/views/projectView.js"], { encoding: "utf8" }) : null;
const baseline = { name: "project-toolbar-plus-baseline", enforce: "pre", load(id) {
  return beforeBody && id.split("?")[0].endsWith("/src/views/projectView.js") ? beforeBody : null;
} };
const modules = { ...projectFlowModules, toolbar: "src/core/toolbar.js" };
const session = await openLayoutSession({
  plugins: [deviceShim, flowTerminalShim, baseline],
  moduleGroups: chatOverviewModuleGroups(modules).map(Object.values),
});

const workspacesTab = { name: "project", deviceId: "flow-device", projectId: "p", tab: "settings", section: "workspaces" };
const childWorkspace = { name: "workspace", deviceId: "flow-device", projectId: "p", workspaceId: "child", tab: "files" };

async function toolbarFacts(page) {
  return page.evaluate(() => {
    const right = document.querySelector("#toolbar .tb-right");
    const focusable = [...document.querySelectorAll("#toolbar button, #toolbar a[href], #toolbar [tabindex]")]
      .filter((element) => element.offsetParent !== null).map((element) => element.getAttribute("aria-label") || element.textContent.trim());
    return {
      plus: document.querySelectorAll("[data-project-create]").length,
      rightShown: right ? getComputedStyle(right).display !== "none" : false,
      rightWidth: right ? right.getBoundingClientRect().width : 0,
      focusable,
    };
  });
}

async function closePanel(page) {
  const covers = await page.evaluate(() => document.body.classList.contains("panel-open") && document.body.dataset.layout === "workspace");
  if (!covers) return;
  // On a phone the panel fills the screen over its opener; its own X closes it.
  const fills = await page.evaluate(() => document.body.hasAttribute("data-panel-fills"));
  await page.locator(fills ? "#side-panel [data-panel-close]:visible" : "#inbox-open").click();
}

try {
  for (const width of [390, 1280]) {
    await session.withPage(async ({ page, basePath }) => {
      await mountProjectFlow(page, basePath, { modules });
      await page.evaluate(() => window.__layoutModules.toolbar.initToolbar());
      await page.evaluate((route) => window.__flowNavigate(route), workspacesTab);
      await page.evaluate(() => window.__layoutModules.toolbar.toolbarRouteChanged());
      await closePanel(page);
      await page.locator(".toolbar").waitFor();
      await page.locator("#project-pane").waitFor();
      const first = await toolbarFacts(page);
      await page.screenshot({ path: join(output, `${phase}-${width}-workspaces.png`) });

      await page.evaluate((route) => window.__flowNavigate(route), childWorkspace);
      await page.evaluate(() => window.__layoutModules.toolbar.toolbarRouteChanged());
      await page.evaluate((route) => window.__flowNavigate(route), workspacesTab);
      await page.evaluate(() => window.__layoutModules.toolbar.toolbarRouteChanged());
      await closePanel(page);
      await page.locator("#project-pane").waitFor();
      const returned = await toolbarFacts(page);
      await page.screenshot({ path: join(output, `${phase}-${width}-returned.png`) });
      console.log(JSON.stringify({ phase, width, first, returned }));

      if (phase === "after") {
        for (const facts of [first, returned]) {
          assert.equal(facts.plus, 0);
          assert.equal(facts.rightShown, false);
          assert.ok(!facts.focusable.some((label) => /^New workspace in/.test(label)), facts.focusable.join(", "));
        }
        // The picker's own create still opens the wizard in this project.
        await page.locator('#toolbar [data-select="agents"], #toolbar .tb-select').first().click();
        const create = page.locator('[data-create="workspace"]');
        await create.waitFor();
        assert.match(await create.getAttribute("aria-label"), /New workspace in Build/);
        await page.screenshot({ path: join(output, `${phase}-${width}-picker.png`) });
        await create.click();
        await page.getByRole("heading", { name: "New workspace in Build" }).waitFor();
        await page.screenshot({ path: join(output, `${phase}-${width}-wizard.png`) });
      } else {
        assert.equal(first.plus, 1);
        assert.equal(returned.plus, 1);
      }
    }, { width, height: width === 390 ? 844 : 800, hasTouch: width === 390 });
  }
} finally { await session.close(); }
console.log(`Project toolbar + ${phase}: captures and assertions passed at 390 and 1280.`);
