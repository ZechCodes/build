import { beforeAll, afterAll, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession(); });
afterAll(async () => { await session?.close(); });

async function seedLeanThread({ warm, mixed, sparse, short, cachedPreview, previewFailure }) {
  const { App } = window.__layoutModules.app;
  const { readCached, writeCached } = window.__layoutModules.cache;
  const { threadWindow } = window.__layoutModules.sync;
  const { greetBridge } = window.__layoutModules.events;
  const { mountAgentRail } = window.__layoutModules.rail;
  const { startFeed } = window.__layoutModules.feed;
  const { stampWorkspace } = window.__layoutModules.merge;
  const deviceId = "lean-device";
  const entityId = "lean-run";
  const agentId = "lean-agent";
  const activity = (sequence) => ({ type: "event", data: { sequence, event: "tool_use", summary: `Read a${sequence}.js` } });
  const message = (sequence, body) => ({ type: "message", data: { sequence, role: "agent", body } });
  App.devices = [{ id: deviceId, name: "This computer" }];
  App.selectedDeviceId = deviceId;
  await greetBridge(async () => ({ api_version: "3.24.0", capabilities: ["threads.leanActivity"], push_events: false }), { deviceId });
  const threadAddress = { deviceId, entityId, kind: "thread", sub: agentId };
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "workspace", entity_id: entityId, project_id: "lean-project", workspace_id: "lean-workspace",
    agents: [{ id: agentId, ordinal: 1, topic: "Lean activity", provider: "codex_app_server", state: "idle", working: false, unread_count: 0 }],
  });
  const notice = { type: "message", data: {
    sequence: 101, role: "user", from_build: true,
    from_task: { task_id: "tracked", number: 1417, title: "Notice folds" },
    task_notice: { action: "moved", actor: { kind: "build" }, to: "in_review" },
  } };
  const closedThread = {
    items: [message(1, "Start"), activity(100), message(101, "Done")], deliveredSequence: 101,
    activityDigests: [{ from_sequence: 2, through_sequence: 100, rows: 99, tool_calls: 99 }],
  };
  const mixedThread = {
    items: [message(1, "Start"), activity(100), notice, activity(200)],
    deliveredSequence: 200,
    activityDigests: [...closedThread.activityDigests, { from_sequence: 102, through_sequence: 200, rows: 99, tool_calls: 99 }],
  };
  const sparseThread = { ...closedThread, items: closedThread.items.slice(0, 2), deliveredSequence: 100 };
  const shortThread = {
    items: [message(1, "Start"), activity(7)], deliveredSequence: 7,
    activityDigests: [{ from_sequence: 2, through_sequence: 7, rows: 6, tool_calls: 6 }],
  };
  const previewRows = (through, limit = 5) => Array.from({ length: limit }, (_, index) => activity(through - limit + 1 + index));
  if (cachedPreview) {
    const through = short ? 7 : 100;
    await writeCached({ ...threadAddress, kind: "activity", sub: `${agentId}:preview:2:${through}` }, { items: previewRows(through) });
  }
  await writeCached(threadAddress, short ? shortThread : sparse ? sparseThread : mixed ? mixedThread : warm ? {
    items: [message(1, "Start"), activity(2)], deliveredSequence: 2,
    activityDigests: [{ from_sequence: 2, through_sequence: 2, rows: 1, tool_calls: 1 }],
  } : closedThread);
  window.__leanCatchUp = async () => writeCached(threadAddress, threadWindow((await readCached(threadAddress)).value, {
    items: [activity(100), message(101, "Done")], thread_last_sequence: 101, has_more: true,
    activity_digests: closedThread.activityDigests,
  }, { newest: true, lean: true }));
  window.__updatedLeanTail = (finished = false) => writeCached(threadAddress, {
    items: [message(1, "Start"),
      { ...activity(2), data: { ...activity(2).data, updated_sequence: 101, outcome: "ok" } },
      { ...activity(100), data: { ...activity(100).data, ...(finished ? { updated_sequence: 102, outcome: "ok", summary: "Read a100.js\n→ Tool finished" } : {}) } },
    ], deliveredSequence: finished ? 102 : 101, activityDigests: closedThread.activityDigests,
  });
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: "lean-project", project_id: "lean-project", name: "Lean" }]);
  await writeCached({ deviceId, entityId: "", kind: "workspaces", sub: "" }, [
    stampWorkspace({ id: "lean-workspace", project_id: "lean-project", entity_id: entityId, name: "lean-thread" }, deviceId),
  ]);
  await startFeed();
  window.__activityCalls = [];
  window.__previewCalls = [];
  window.__pendingActivity = [];
  window.__answerActivity = (items, hasMore = false) => window.__pendingActivity.shift().resolve({
    items: items.map(activity), has_more: hasMore, oldest_sequence: items[0],
  });
  window.__refuseActivity = () => window.__pendingActivity.shift().reject(new Error("device could not answer"));
  // A cache announcement while the fetch is pending must retain its throbber.
  window.__repaintLeanThread = () => writeCached(threadAddress, {
    items: [message(1, "Start again"), activity(100), message(101, "Done")], deliveredSequence: 101,
    activityDigests: [{ from_sequence: 2, through_sequence: 100, rows: 99, tool_calls: 99 }],
  });
  window.__updateSparse = (sequence, revision) => writeCached(threadAddress, {
    ...sparseThread,
    items: [...(sequence === 100 ? sparseThread.items.slice(0, -1) : sparseThread.items), { type: "event", data: {
      ...activity(sequence).data, summary: `Updated activity ${revision}`, updated_sequence: revision,
    } }],
    deliveredSequence: revision,
  });
  window.__previewFrames = [];
  const observePreview = () => {
    const slot = document.querySelector(".thread-activity-run-preview");
    if (!slot?.children.length) return;
    window.__previewFrames.push({ rows: slot.children.length, animations: slot.getAnimations({ subtree: true }).length });
  };
  const watcher = new MutationObserver(observePreview);
  watcher.observe(document.querySelector("#agent-rail"), { childList: true, subtree: true, attributes: true });
  window.__stopPreviewFrames = () => watcher.disconnect();
  window.__mountLeanRail = () => mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "workspace", deviceId, entityId, projectId: "lean-project", workspaceId: "lean-workspace", openAgentId: agentId, hosted: true,
    // Seen while the panel shows the conversation, as the shell tells it.
    hostShown: () => window.__layoutModules.layout.paneShown("detail"),
    call: async (method, params) => {
      if (method === "models.list") return { providers: [] };
      if (method !== "thread.activity") return {};
      if (params.limit === 5 || params.limit === 6) {
        window.__previewCalls.push(params);
        if (previewFailure) throw new Error("Preview unavailable");
        return mixed || sparse || short ? { items: previewRows(params.through_sequence, params.limit) } : { items: [] };
      }
      window.__activityCalls.push(params);
      return new Promise((resolve, reject) => window.__pendingActivity.push({ resolve, reject }));
    },
  });
  window.__leanRail = window.__mountLeanRail();
  window.__layoutModules.layout.subscribeLayout(() => window.__leanRail.hostChanged());
}

async function mountLeanThread(page, basePath, options = {}) {
  page.setDefaultTimeout(5000);
  await mountLayout(page, shellHtml(page.viewportSize().width <= 760 ? "phone" : "desktop"), { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, {
    app: "src/app.js", rail: "src/core/agentRail.js", cache: "src/core/localCache.js", events: "src/core/changeEvents.js",
    feed: "src/core/taskFeed.js", merge: "src/core/feedMerge.js",
    sync: "src/core/threadSync.js", ...hostedLayoutModule,
  }, basePath);
  await page.evaluate(standHostedLayout);
  await page.evaluate(seedLeanThread, options);
  await page.locator(".thread-activity-run").waitFor();
}

it.each([{ width: 1180, height: 840 }, { width: 390, height: 844 }])("opens a lean run behind the existing throbber at $width pixels", async (viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLeanThread(page, basePath);
    const toggle = page.locator(".thread-activity-group-toggle");
    const spinner = page.locator('.thread-activity-group [role="status"] .throbber');
    expect(await toggle.textContent()).toBe("See 99 past actions");
    // Measure in the same DOM turn as the click, before fold persistence.
    expect(await toggle.evaluate((node) => { node.click(); return !!document.querySelector('[role="status"] .throbber'); })).toBe(true);
    await page.waitForFunction(() => window.__activityCalls.length === 1);
    expect(await spinner.isVisible()).toBe(true);
    expect(await spinner.evaluate((node) => getComputedStyle(node).animationName)).toBe("throb");
    await page.evaluate(() => window.__repaintLeanThread());
    expect(await spinner.isVisible()).toBe(true);
    await captureLayout(page, `lean-activity-loading-${viewport.width}.png`);

    // Close and reopen while loading: one shared fetch and one pending state.
    await toggle.click();
    await page.waitForFunction(() => document.querySelector(".thread-activity-group-toggle")?.getAttribute("aria-expanded") === "false");
    await toggle.click();
    await spinner.waitFor();
    expect(await page.evaluate(() => window.__activityCalls.length)).toBe(1);
    await page.evaluate(() => window.__answerActivity([50, 100], true));
    await page.waitForFunction(() => window.__activityCalls.length === 2);
    expect(await spinner.isVisible()).toBe(true);
    expect(await page.evaluate(() => window.__activityCalls[1].before_sequence)).toBe(50);
    await page.evaluate(() => window.__answerActivity([2, 3]));
    await spinner.waitFor({ state: "detached" });
    expect(await page.locator(".thread-activity-group-list > .thread-activity").evaluateAll((rows) => rows.map((row) => row.dataset.sequence))).toEqual(["2", "3", "50", "100"]);
    expect(await page.locator('.thread-activity-group-list [data-sequence="100"] .thread-activity-preview').textContent()).toBe("Read a100.js");
    await captureLayout(page, `lean-activity-open-${viewport.width}.png`);
    await toggle.click();
    await page.waitForFunction(() => document.querySelector(".thread-activity-group-toggle")?.getAttribute("aria-expanded") === "false");
    await toggle.click();
    await page.waitForFunction(() => document.querySelectorAll(".thread-activity-group-list > .thread-activity").length === 4);
    expect(await page.evaluate(() => window.__activityCalls.length)).toBe(2);
  }, viewport);
}, 30_000);

it("fetches missing interior rows after a warm lean catch-up closes the run", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLeanThread(page, basePath, { warm: true });
    await page.evaluate(() => window.__leanCatchUp());
    await page.waitForFunction(() => document.querySelector(".thread-activity-group-toggle")?.textContent === "See 99 past actions");
    const toggle = page.locator(".thread-activity-group-toggle");
    expect(await toggle.evaluate((node) => { node.click(); return !!document.querySelector('[role="status"] .throbber'); })).toBe(true);
    await page.waitForFunction(() => window.__activityCalls.length === 1);
    expect(await page.evaluate(() => window.__activityCalls[0])).toMatchObject({ from_sequence: 2, through_sequence: 100 });
    await page.evaluate(() => window.__answerActivity(Array.from({ length: 99 }, (_, index) => index + 2)));
    await page.locator('.thread-activity-group [role="status"] .throbber').waitFor({ state: "detached" });
    expect(await page.locator(".thread-activity-group-list > .thread-activity").evaluateAll((rows) => rows.map((row) => Number(row.dataset.sequence))))
      .toEqual(Array.from({ length: 99 }, (_, index) => index + 2));
  }, { width: 390, height: 844 });
}, 30_000);

it("keeps an updated warm live tail window-backed and paints its later tool result", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLeanThread(page, basePath, { warm: true });
    await page.evaluate(() => window.__updatedLeanTail());
    await page.waitForFunction(() => document.querySelector(".thread-activity-group-toggle")?.textContent === "See 97 past actions");
    const toggle = page.locator(".thread-activity-group-toggle");
    expect(await toggle.evaluate((node) => { node.click(); return !!document.querySelector('[role="status"] .throbber'); })).toBe(false);
    await page.waitForFunction(() => document.querySelectorAll(".thread-activity-group-list > .thread-activity").length === 2);
    expect(await page.locator(".thread-activity-group-list > .thread-activity").evaluateAll((rows) => rows.map((row) => row.dataset.sequence))).toEqual(["2", "100"]);
    expect(await page.evaluate(() => window.__activityCalls.length)).toBe(0);
    await page.evaluate(() => window.__updatedLeanTail(true));
    await page.waitForFunction(() => document.querySelector('.thread-activity-group-list [data-sequence="100"] .thread-activity-outcome')?.dataset.outcome === "ok");
    expect(await page.locator('.thread-activity-group-list [data-sequence="100"]').textContent()).toContain("Tool finished");
    expect(await page.evaluate(() => window.__activityCalls.length)).toBe(0);
  }, { width: 390, height: 844 });
}, 30_000);

it("retries a failed lean run inline in Chromium", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLeanThread(page, basePath);
    await page.locator(".thread-activity-group-toggle").click();
    await page.waitForFunction(() => window.__pendingActivity.length === 1);
    await page.evaluate(() => window.__refuseActivity());
    const retry = page.locator("[data-activity-retry]");
    await retry.waitFor();
    expect(await page.locator('.thread-activity-group [role="alert"]').textContent()).toContain("Could not load this activity");
    await retry.click();
    await page.waitForFunction(() => window.__pendingActivity.length === 1);
    expect(await page.locator('.thread-activity-group [role="status"] .throbber').isVisible()).toBe(true);
    await page.evaluate(() => window.__answerActivity([2, 100]));
    await retry.waitFor({ state: "detached" });
    await page.locator('.thread-activity-group [role="status"] .throbber').waitFor({ state: "detached" });
    expect(await page.locator(".thread-activity-group-list > .thread-activity").count()).toBe(2);
  });
}, 30_000);

it("fills a sparse mixed tail preview and pages the closed activity beside the notice", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLeanThread(page, basePath, { mixed: true });
    const run = page.locator(".thread-activity-run");
    const preview = run.locator(".thread-activity-run-preview > [data-sequence]");
    const full = run.locator(".thread-activity-group-list > [data-sequence]");
    const sequences = (rows) => rows.evaluateAll((nodes) => nodes.map((node) => Number(node.dataset.sequence)));
    await run.locator('.thread-activity-run-preview > [data-sequence="196"]').waitFor();
    expect(await sequences(preview)).toEqual([196, 197, 198, 199, 200]);
    expect(await run.count()).toBe(1);
    expect(await run.getAttribute("data-activity-from")).toBe("2");
    expect(await run.getAttribute("data-activity-through")).toBe("200");
    expect(await run.locator(".thread-activity-group-toggle").textContent()).toBe("See 194 past actions");
    expect(await page.evaluate(() => window.__previewCalls.map(({ limit }) => limit))).toEqual([5, 5]);
    await run.locator(".thread-activity-group-toggle").click();
    await page.waitForFunction(() => window.__activityCalls.length === 1);
    expect(await page.evaluate(() => window.__activityCalls[0])).toMatchObject({ from_sequence: 2, through_sequence: 100, limit: 200 });
    await page.evaluate(() => window.__answerActivity([2, 3, 100]));
    await run.locator('.thread-activity-group-list > [data-sequence="2"]').waitFor();
    expect(await sequences(full)).toEqual([2, 3, 100, 101, 196, 197, 198, 199, 200]);
    expect(await full.locator("a[data-task-notice]").count()).toBe(1);
  }, { width: 390, height: 844 });
}, 30_000);

it.each([false, true])("paints a sparse opening without replaying preview motion, cached=%s", async (cachedPreview) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLeanThread(page, basePath, { sparse: true, cachedPreview });
    const rows = page.locator(".thread-activity-run-preview > [data-sequence]");
    await rows.first().waitFor();
    await page.waitForFunction(() => document.querySelector(".thread-activity-run-preview").children.length === 5);
    const opening = await page.evaluate(() => ({ frames: window.__previewFrames, calls: window.__previewCalls.length }));
    expect(opening.frames.at(0).rows).toBe(cachedPreview ? 5 : 1);
    expect(opening.frames.every(({ animations }) => animations === 0)).toBe(true);
    expect(opening.calls).toBe(cachedPreview ? 0 : 1);

    await page.evaluate(() => {
      window.__leanRail.dispose();
      document.querySelector("#agent-rail").replaceChildren();
      window.__previewFrames.length = 0;
      window.__leanRail = window.__mountLeanRail();
    });
    await rows.first().waitFor();
    await page.waitForFunction(() => document.querySelector(".thread-activity-run-preview").children.length === 5);
    const returned = await page.evaluate(() => {
      window.__stopPreviewFrames();
      return { first: window.__previewFrames.at(0), calls: window.__previewCalls.length };
    });
    expect(returned).toEqual({ first: { rows: 5, animations: 0 }, calls: opening.calls });
  }, { width: 390, height: 844 });
}, 30_000);

it("fills a six-action group even when an older five-row preview is cached", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLeanThread(page, basePath, { short: true, cachedPreview: true });
    const group = page.locator(".thread-activity-run");
    expect(await group.locator(".thread-activity-group-toggle").count()).toBe(0);
    await group.locator('.thread-activity-run-preview > [data-sequence="2"]').waitFor();
    expect(await group.locator(".thread-activity-run-preview > [data-sequence]").count()).toBe(6);
    expect(await page.evaluate(() => window.__previewCalls.map(({ limit }) => limit))).toEqual([6]);
  }, { width: 390, height: 844 });
}, 30_000);

it("tries a failed preview once per newest row or visit", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLeanThread(page, basePath, { sparse: true, previewFailure: true });
    await page.waitForFunction(() => window.__previewCalls.length === 1);
    for (const revision of [101, 102, 103]) {
      await page.evaluate((revision) => window.__updateSparse(100, revision), revision);
      await page.locator(".thread-activity-run-preview")
        .getByText(`Updated activity ${revision}`, { exact: true }).first().waitFor();
    }
    expect(await page.evaluate(() => window.__previewCalls.length)).toBe(1);

    await page.evaluate(() => window.__updateSparse(104, 104));
    await page.waitForFunction(() => window.__previewCalls.length === 2);
    // A visit ends when the reader turns the panel back to the inbox and
    // begins again when they return to the conversation (#1667).
    await page.evaluate(() => window.__layoutModules.layout.revealFace("list", { still: true }));
    await page.locator("#rail-panel").waitFor({ state: "hidden" });
    expect(await page.evaluate(() => window.__previewCalls.length)).toBe(2);
    await page.evaluate(() => window.__layoutModules.layout.revealFace("detail", { still: true }));
    await page.waitForFunction(() => window.__previewCalls.length === 3);
  }, { width: 390, height: 844 });
}, 30_000);
