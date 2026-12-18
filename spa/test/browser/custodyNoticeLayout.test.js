import { expect, it } from "vitest";
import { shellHtml, SHELL_STYLES, settled } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", rail: "src/core/agentRail.js",
  ...hostedLayoutModule,
};
const { withPage } = await useLayoutSession([], [Object.values(modules)]);

async function seedProjectThread() {
  const { app: { App }, cache: { writeCached }, feed: { startFeed }, rail: { mountAgentRail } } = window.__layoutModules;
  const deviceId = "custody-device", entityId = "custody-run", projectId = "custody-project", agentId = "coordinator";
  document.documentElement.dataset.theme = "dark";
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  const items = Array.from({ length: 20 }, (_, index) => ({
    type: "message",
    data: { sequence: index + 1, role: "agent", body: `Earlier message ${index + 1}` },
  }));
  for (const number of [123, 124]) {
    items.push({
      type: "message",
      data: {
        sequence: items.length + 1, role: "user", from_build: true,
        body: `Build task custody\n\n#${number} Follow up (In progress) — no assigned agent.\n\nThis notice is from Build.`,
      },
    });
  }
  await writeCached({ deviceId, entityId, kind: "row" }, {
    kind: "project", entity_id: entityId, project_id: projectId, pinned_agent_id: agentId,
    agents: [{ id: agentId, ordinal: 1, provider: "claude_adk", state: "idle", unread_count: 0 }],
  });
  await writeCached({ deviceId, entityId: "", kind: "projects" }, [{ id: projectId, name: "Build" }]);
  await writeCached({ deviceId, entityId, kind: "thread", sub: agentId }, { items, deliveredSequence: items.length });
  await writeCached({ deviceId, entityId: projectId, kind: "tracker-tasks" }, {
    columns: [],
    tasks: [{
      id: "tracked-task", number: 123, title: "Follow up", state: "open", status: "in_progress",
      trackers: [agentId],
    }],
  });
  await startFeed();
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, projectId, entityId, openAgentId: agentId, hosted: true,
    call: async (method) => method === "models.list" ? { providers: [] } : {},
  });
}

it("keeps the Tasks label readable above the composer when custody notices scroll underneath", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountLayout(page, shellHtml("phone"), { basePath, styles: SHELL_STYLES });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(standHostedLayout);
    await page.evaluate(seedProjectThread);
    const notices = page.locator(".thread-notice-more:not([open]) > summary");
    const status = page.locator(".rail-status");
    await notices.last().waitFor({ timeout: 5000 });
    await status.getByText("Tasks", { exact: true }).waitFor({ timeout: 5000 });
    await settled(page);
    expect(await notices.count()).toBe(2);
    const last = await notices.last().boundingBox();
    const strip = await status.boundingBox();
    expect(last.y + last.height).toBeLessThan(strip.y);
    await captureLayout(page, "custody-notices-at-bottom.png");

    // Notices now start at the message gutter. Scroll the notice behind
    // the status strip at the label's height, then compare the whole strip.
    const overlap = await page.locator("#rail-body").evaluate((scroller) => {
      const label = document.querySelector(".rail-status .surface-pill-label");
      const headline = document.querySelector(".thread-notice-more summary .thread-task-said");
      function textRect(element) {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect();
      }
      const task = textRect(label);
      scroller.scrollTop += textRect(headline).top - task.top;
      const notice = textRect(headline);
      const statusBox = label.closest(".rail-status").getBoundingClientRect();
      return {
        x: Math.min(statusBox.right, notice.right) - Math.max(statusBox.left, notice.left),
        y: Math.min(task.bottom, notice.bottom) - Math.max(task.top, notice.top),
      };
    });
    expect(overlap.x).toBeGreaterThan(0);
    expect(overlap.y).toBeGreaterThan(0);
    await captureLayout(page, "custody-notices-scrolled.png");

    // The notice is behind the status strip. Hiding its text should leave
    // every pixel in that strip unchanged.
    const withNotice = await status.screenshot();
    await notices.first().evaluate((summary) => { summary.style.visibility = "hidden"; });
    const withoutNotice = await status.screenshot();
    expect(withNotice.equals(withoutNotice)).toBe(true);
  }, { width: 390, height: 844, hasTouch: true });
});
