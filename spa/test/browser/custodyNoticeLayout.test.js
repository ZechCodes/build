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

it("keeps custody notices clear of the activity pill and the composer at rest, and under the pill when scrolled", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountLayout(page, shellHtml("phone"), { basePath, styles: SHELL_STYLES });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(standHostedLayout);
    await page.evaluate(seedProjectThread);
    const notices = page.locator(".thread-notice-more:not([open]) > summary");
    const pill = page.getByRole("button", { name: /^Tasks, / });
    await notices.last().waitFor({ timeout: 5000 });
    await pill.waitFor({ timeout: 5000 });
    await settled(page);
    expect(await notices.count()).toBe(2);
    const last = await notices.last().boundingBox();
    const composer = await page.locator(".rail-footer .composer").boundingBox();
    expect(last.y + last.height).toBeLessThan(composer.y);
    await captureLayout(page, "custody-notices-at-bottom.png");

    // The pill floats over the conversation. A notice passing behind it is
    // never drawn over it and never takes its press.
    const { overlap, pressable } = await page.locator("#rail-body").evaluate((scroller) => {
      const pill = document.querySelector(".floating-pill").getBoundingClientRect();
      const headline = document.querySelector(".thread-notice-more summary .thread-activity-text");
      // The last notices cannot reach the top of the conversation on their own.
      scroller.style.paddingBottom = "1200px";
      scroller.scrollTop += headline.getBoundingClientRect().top - pill.top;
      const notice = headline.getBoundingClientRect();
      const top = document.elementFromPoint(pill.left + pill.width / 2, pill.top + pill.height / 2);
      return {
        overlap: Math.min(pill.bottom, notice.bottom) - Math.max(pill.top, notice.top),
        pressable: !!top?.closest(".floating-pill"),
      };
    });
    expect(overlap).toBeGreaterThan(0);
    expect(pressable).toBe(true);
    await captureLayout(page, "custody-notices-scrolled.png");
  }, { width: 390, height: 844, hasTouch: true });
});
