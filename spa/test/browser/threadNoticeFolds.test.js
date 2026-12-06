import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";

async function seedThread(history = 0) {
  const { app: { App }, cache: { writeCached }, feed: { startFeed }, rail: { mountAgentRail } } = window.__layoutModules;
  const deviceId = "fold-device", entityId = "fold-run", projectId = "fold-project", agentId = "fold-agent";
  const address = { deviceId, entityId, kind: "thread", sub: agentId };
  const message = (sequence, data) => ({ type: "message", data: { sequence: sequence + history, role: "agent", ...data } });
  const notice = (sequence, action, detail) => message(sequence, {
    role: "user", from_build: true,
    from_task: { task_id: "tracked-task", number: 1414, title: "Review sign-in card" },
    task_notice: { action, actor: { kind: "agent", agent_id: "review-agent", name: "Review sign-in card Opus" }, ...detail },
  });
  const taskAction = (sequence, action, detail) => message(sequence, {
    task_action: { action, task_id: "work-task", number: 1336, ...detail },
  });
  const activity = { type: "event", data: { sequence: 19 + history, event: "tool_use", summary: "Read the review" } };
  const items = [
    ...Array.from({ length: history }, (_, index) => ({
      type: "message", data: { sequence: index + 1, role: "agent", body: `Earlier post ${index + 1}` },
    })),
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

async function mountNoticeThread(page, basePath, history = 0) {
  page.setDefaultTimeout(5000);
  await mountLayout(page, shellHtml("phone"), { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, {
    app: "src/app.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", rail: "src/core/agentRail.js",
  }, basePath);
  await page.evaluate(seedThread, history);
}

it("shows the latest five fold rows at 390px and collapses them when a post follows", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath);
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
    expect(await timeline.locator(".thread-activity-group-list").evaluate((list) => getComputedStyle(list).marginLeft)).toBe("17px");
    expect(await sequences(full)).toEqual(Array.from({ length: 23 }, (_, index) => index + 1).filter((sequence) => sequence !== 19));
    await head.click();
    await preview.first().waitFor();
    await page.evaluate(() => window.__noticeFold.speak());
    await timeline.getByText("The review is ready.").waitFor();
    await preview.first().waitFor({ state: "detached" });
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

it.each([
  { reducedMotion: "no-preference", pinned: true },
  { reducedMotion: "no-preference", pinned: false },
  { reducedMotion: "reduce", pinned: true },
])("collapses in place with $reducedMotion motion and pinned=$pinned", async ({ reducedMotion, pinned }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion });
    await mountNoticeThread(page, basePath, 16);
    await page.locator(".thread-activity-run-preview > article").first().waitFor();
    const measured = await page.evaluate(async (pinned) => {
      const scroller = document.querySelector("#rail-body");
      const run = scroller.querySelector(".thread-activity-run");
      const head = run.querySelector("summary");
      const preview = run.querySelector(".thread-activity-run-preview");
      const previewHeight = () => preview.getBoundingClientRect().height;
      scroller.scrollTop = pinned ? scroller.scrollHeight : 45;
      const initial = previewHeight();
      const headTop = head.getBoundingClientRect().top;
      const top = scroller.scrollTop;
      const initialAnimations = run.getAnimations({ subtree: true }).length;
      const update = new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          if (!scroller.textContent.includes("The review is ready.")) return;
          observer.disconnect();
          const animations = scroller.getAnimations({ subtree: true }).filter((animation) => animation.effect.getTiming().duration === 180);
          animations.forEach((animation) => animation.pause());
          resolve(animations);
        });
        observer.observe(scroller, { childList: true, subtree: true });
        window.__noticeFold.speak().catch(reject);
      });
      const animations = await update;
      const samples = [];
      // Advance the real animation at known times so a busy host cannot
      // skip the intermediate frames this assertion needs to inspect.
      for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
        animations.forEach((animation) => { animation.currentTime = animation.effect.getTiming().duration * fraction; });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        samples.push({
          height: previewHeight(),
          opacity: Number(getComputedStyle(preview).opacity),
          top: scroller.scrollTop,
          bottomGap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
          sameHead: run.querySelector("summary") === head,
          headTop: head.getBoundingClientRect().top,
          labelOpacity: Number(getComputedStyle(head.querySelector(".thread-activity-preview")).opacity),
        });
      }
      animations.forEach((animation) => animation.finish());
      return { initial, headTop, top, initialAnimations, samples };
    }, pinned);
    expect(measured.initial).toBeGreaterThan(50);
    expect(measured.initialAnimations).toBe(0);
    expect(measured.samples.every(({ sameHead }) => sameHead)).toBe(true);
    expect(measured.samples.at(-1).height).toBe(0);
    if (reducedMotion === "reduce") {
      expect(measured.samples.every(({ height, labelOpacity }) => height === 0 && labelOpacity === measured.samples.at(-1).labelOpacity)).toBe(true);
    } else {
      expect(measured.samples[0].height).toBeCloseTo(measured.initial, 0);
      if (pinned) {
        const positions = [measured.headTop, ...measured.samples.map(({ headTop }) => headTop)];
        expect(positions.at(-1)).toBeGreaterThan(positions[0] + 5);
        expect(positions.slice(1).every((position, index) => position >= positions[index] - 1)).toBe(true);
      }
      expect(measured.samples[0].labelOpacity).toBe(0);
      expect(measured.samples.some(({ labelOpacity }) => labelOpacity > 0 && labelOpacity < 1)).toBe(true);
      expect(measured.samples.some(({ height, opacity }) =>
        height > 0.5 && height < measured.initial - 0.5 && opacity > 0 && opacity < 1)).toBe(true);
    }
    if (pinned) expect(Math.max(...measured.samples.map(({ bottomGap }) => Math.abs(bottomGap)))).toBeLessThanOrEqual(2);
    else expect(Math.max(...measured.samples.map(({ top }) => Math.abs(top - measured.top)))).toBeLessThanOrEqual(2);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it("leaves a programmatic scroll where the reader put it during collapse", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath, 16);
    await page.locator(".thread-activity-run-preview > article").first().waitFor();
    const top = await page.evaluate(async () => {
      const scroller = document.querySelector("#rail-body");
      const preview = scroller.querySelector(".thread-activity-run-preview");
      scroller.scrollTop = scroller.scrollHeight;
      const animations = await new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          if (!scroller.textContent.includes("The review is ready.")) return;
          observer.disconnect();
          const active = scroller.getAnimations({ subtree: true }).filter((animation) => animation.effect.getTiming().duration === 180);
          active.forEach((animation) => animation.pause());
          resolve(active);
        });
        observer.observe(scroller, { childList: true, subtree: true });
        window.__noticeFold.speak().catch(reject);
      });
      scroller.scrollTop = 20;
      animations.forEach((animation) => { animation.currentTime = 90; });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      animations.forEach((animation) => animation.finish());
      await Promise.all(animations.map((animation) => animation.finished.catch(() => {})));
      await new Promise(requestAnimationFrame);
      return { top: scroller.scrollTop, height: preview.getBoundingClientRect().height };
    });
    expect(top).toEqual({ top: 20, height: 0 });
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
