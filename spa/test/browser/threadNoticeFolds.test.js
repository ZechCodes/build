import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";

async function seedThread() {
  const { app: { App }, cache: { writeCached }, feed: { startFeed }, rail: { mountAgentRail } } = window.__layoutModules;
  const deviceId = "fold-device", entityId = "fold-run", projectId = "fold-project", agentId = "fold-agent";
  const address = { deviceId, entityId, kind: "thread", sub: agentId };
  const message = (sequence, data) => ({ type: "message", data: { sequence, role: "agent", ...data } });
  const notice = (sequence, action, detail) => message(sequence, {
    role: "user", from_build: true,
    from_task: { task_id: "tracked-task", number: 1414, title: "Review sign-in card" },
    task_notice: { action, actor: { kind: "agent", agent_id: "review-agent", name: "Review sign-in card Opus" }, ...detail },
  });
  const taskAction = (sequence, action, detail) => message(sequence, {
    task_action: { action, task_id: "work-task", number: 1336, ...detail },
  });
  const activity = { type: "event", data: { sequence: 19, event: "tool_use", summary: "Read the review" } };
  const items = [
    ...Array.from({ length: 15 }, (_, index) => {
      const sequence = index + 1;
      return index % 2 ? notice(sequence, "moved", { to: "in_review" }) : taskAction(sequence, "moved", { to: "in_progress" });
    }),
    notice(16, "moved", { to: "in_review" }), taskAction(17, "commented_on", { comment_id: "comment-17" }),
    taskAction(18, "moved", { to: "in_progress" }), activity,
    notice(20, "commented", { comment_id: "comment-20" }),
    taskAction(21, "assigned", { assignee: { kind: "agent", agent_id: "agent-01M9" } }),
    notice(22, "moved", { to: "done" }),
  ];
  const paint = (rows) => writeCached(address, { items: rows, deliveredSequence: rows.at(-1).data.sequence });
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "project", entity_id: entityId, run_id: entityId, project_id: projectId,
    agents: [{ id: agentId, ordinal: 1, topic: "Project review", provider: "claude_adk", state: "idle", unread_count: 0 }],
  });
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: projectId, project_id: projectId, name: "Build fixture" }]);
  await paint(items);
  await startFeed();
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, entityId, projectId, openAgentId: agentId, panelOpen: true,
    call: async (method) => method === "models.list" ? { providers: [] } : {},
  });

  const append = (row) => { items.push(row); return paint(items); };
  window.__noticeFold = {
    grow: () => append(taskAction(23, "moved", { to: "done" })),
    speak: () => append(message(24, { body: "The review is ready." })),
    ask: () => append(notice(25, "commented", { comment_id: "comment-25", mentions_user: true })),
    restart: () => append(taskAction(26, "moved", { to: "in_review" })),
  };
}

it("shows the latest five fold rows at 390px and collapses them when a post follows", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountLayout(page, shellHtml("phone"), { basePath, styles: SHELL_STYLES });
    await loadBrowserModules(page, {
      app: "src/app.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", rail: "src/core/agentRail.js",
    }, basePath);
    await page.evaluate(seedThread);
    const timeline = page.locator(".thread-items");
    await timeline.locator('[data-sequence="22"]').waitFor();
    await captureLayout(page, "notice-folds-390.png");

    const head = timeline.locator(".thread-activity-group-head");
    const preview = timeline.locator(".thread-activity-run-preview > [data-sequence]");
    const full = timeline.locator(".thread-activity-group-list > [data-sequence]");
    const sequences = (rows) => rows.evaluateAll((nodes) => nodes.map((row) => Number(row.dataset.sequence)));

    expect(await sequences(preview)).toEqual([17, 18, 20, 21, 22]);
    expect(await head.count()).toBe(1);
    expect(await preview.locator('[data-task-notice="tracked-task"]').first().getAttribute("href")).toContain("#comment-comment-20");
    expect(await preview.last().isVisible()).toBe(true);

    await page.evaluate(() => window.__noticeFold.grow());
    await timeline.locator('.thread-activity-run-preview > [data-sequence="23"]').waitFor();
    expect(await sequences(preview)).toEqual([18, 20, 21, 22, 23]);
    await head.click();
    await full.first().waitFor();
    expect(await sequences(full)).toEqual(Array.from({ length: 23 }, (_, index) => index + 1).filter((sequence) => sequence !== 19));
    await head.click();
    await preview.first().waitFor();
    await page.evaluate(() => window.__noticeFold.speak());
    await timeline.getByText("The review is ready.").waitFor();
    expect(await preview.count()).toBe(0);
    expect(await head.count()).toBe(1);
    await captureLayout(page, "notice-folds-390-after-post.png");

    await head.click();
    await full.first().waitFor();
    await page.evaluate(() => window.__noticeFold.ask());
    await timeline.locator(':scope > [data-sequence="25"]').waitFor();
    await page.evaluate(() => window.__noticeFold.restart());
    await preview.first().waitFor();
    expect(await sequences(preview)).toEqual([26]);
    expect(await sequences(full)).toEqual(Array.from({ length: 23 }, (_, index) => index + 1).filter((sequence) => sequence !== 19));
    expect(await head.count()).toBe(2);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
