import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";

const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", rail: "src/core/agentRail.js",
  motion: "src/core/motion.js", thread: "src/core/thread.js", detail: "src/core/conversationDetail.js", ...hostedLayoutModule,
};
const { withPage: withLayoutPage } = await useLayoutSession([], [Object.values(modules)]);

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
    notice(22, "commented"),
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
    kind: "project", deviceId, entityId, projectId, openAgentId: agentId, hosted: true,
    call: async (method) => method === "models.list" ? { providers: [] } : {},
  });

  const append = (...rows) => { items.push(...rows); return paint(items); };
  const post = (sequence, body = `Review post ${sequence}.`) => message(sequence, { body });
  const moved = (sequence) => taskAction(sequence, "moved", { to: "in_review" });
  const tall = (sequence) => post(sequence, "A paragraph with enough text to wrap on the phone.\n\n".repeat(5));
  function write(kind) {
    const tail = items.at(-1).data;
    const next = tail.sequence - history + 1;
    const hasFold = Boolean(tail.task_action || tail.task_notice);
    if (kind === "post") return append(post(next));
    if (kind === "tall post") return append(tall(next));
    if (kind === "post and action") return append(post(next), moved(next + 1));
    if (kind === "start fold" && hasFold) {
      return append(post(next), moved(next + 1));
    }
    if (kind === "grow fold" && !hasFold) return append(moved(next), moved(next + 1));
    return append(moved(next));
  }
  window.__lateTaskNotice = {
    action: () => append(taskAction(23, "commented_on", { task_id: "tracked-task", number: 1414, comment_id: "tc-late" })),
    mention: () => append(notice(24, "commented", { comment_id: "tc-late", mentions_user: true })),
    async read() {
      const { cache, thread, detail } = window.__layoutModules;
      const { items } = (await cache.readCached(address)).value;
      const scroller = document.querySelector("#rail-body");
      return {
        sourceSequences: items.slice(-2).map((item) => item.data.sequence),
        through: detail.readThroughHiddenItems(thread.readThroughSequence(scroller), items, { activity: false, otherAgents: false }),
      };
    },
  };
  window.__noticeFold = {
    latest: () => items.at(-1).data.sequence,
    write,
    grow: () => append(taskAction(23, "moved", { to: "done" })),
    speak: () => append(message(24, { body: "The review is ready." })),
    ask: () => append(notice(25, "commented", { comment_id: "comment-25", mentions_user: true })),
    restart: () => append(taskAction(26, "moved", { to: "in_review" })),
    pair: () => append(post(23), post(24)),
    mixed: () => append(post(23), moved(24)),
    fullAfterPost: () => append(post(23), ...Array.from({ length: 5 }, (_, index) => moved(24 + index))),
    catchUp: () => append(post(23), moved(24), post(25), post(26), moved(27)),
    shortPost: () => append(post(23)),
    longPost: () => append(tall(23)),
    latePost: () => append(post(24)),
    lateMove: () => append(moved(24)),
    growMixed: () => append(moved(25)),
  };
}

async function mountNoticeThread(page, basePath, history = 0) {
  await mountLayout(page, shellHtml("phone"), { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(standHostedLayout);
  await page.evaluate(seedThread, history);
  page.setDefaultTimeout(5000);
}

it("shows the latest five fold rows at 390px and collapses them when a post follows", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath);
    const timeline = page.locator(".thread-items");
    await timeline.locator('[data-sequence="22"]').waitFor();
    await captureLayout(page, "notice-folds-390.png");

    const head = timeline.locator(".thread-activity-group-toggle");
    const preview = timeline.locator(".thread-activity-run-preview > [data-sequence]:not([data-exiting])");
    const full = timeline.locator(".thread-activity-group-list > [data-sequence]");
    const sequences = (rows) => rows.evaluateAll((nodes) => nodes.map((row) => Number(row.dataset.sequence)));

    expect(await sequences(preview)).toEqual([17, 18, 20, 21, 22]);
    expect(await head.count()).toBe(1);
    const taskHref = "#/device/fold-device/project/fold-project/tasks/tracked-task";
    const comment = (rows, sequence) => rows.and(page.locator(`[data-sequence="${sequence}"]`))
      .getByRole("link", { name: "Review sign-in card Opus commented on #1414" });
    expect(await comment(preview, 20).getAttribute("href")).toBe(`${taskHref}#comment-comment-20`);
    expect(await comment(preview, 22).getAttribute("href")).toBe(taskHref);
    expect(await preview.last().isVisible()).toBe(true);

    await page.evaluate(() => window.__noticeFold.grow());
    await timeline.locator('.thread-activity-run-preview > [data-sequence="23"]').waitFor();
    expect(await sequences(preview)).toEqual([18, 20, 21, 22, 23]);
    await head.click();
    await full.first().waitFor();
    expect(await comment(full, 22).getAttribute("href")).toBe(taskHref);
    expect(await timeline.locator(".thread-activity-group-list").evaluate((list) => getComputedStyle(list).marginLeft)).toBe("0px");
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
    await timeline.locator('.thread-activity-run-preview > [data-sequence="25"]').waitFor();
    await page.evaluate(() => window.__noticeFold.restart());
    await preview.first().waitFor();
    expect(await sequences(preview)).toEqual([25, 26]);
    expect(await sequences(full)).toEqual(Array.from({ length: 23 }, (_, index) => index + 1).filter((sequence) => sequence !== 19));
    expect(await head.count()).toBe(1);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it("keeps one comment link and reads the later sequence when a mention arrives after the action", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountNoticeThread(page, basePath);
    await page.locator('.thread-activity-run-preview [data-sequence="22"]').waitFor();
    const comment = page.locator('.thread-items a:is([href$="/c/tc-late"], [href$="#comment-tc-late"])');
    await page.evaluate(() => window.__lateTaskNotice.action());
    await comment.waitFor();
    expect(await comment.innerText()).toBe("Commented on #1414");
    await page.evaluate(() => window.__lateTaskNotice.mention());
    const inline = page.locator('.thread-activity-run-preview > [data-sequence="23"]');
    await inline.waitFor();
    expect(await comment.count()).toBe(1);
    expect(await inline.locator('a[href$="#comment-tc-late"]').innerText()).toContain("Review sign-in card Opus commented on #1414");
    await page.locator("#rail-body").evaluate((node) => { node.scrollTop = node.scrollHeight; });
    expect(await page.evaluate(() => window.__lateTaskNotice.read())).toEqual({ sourceSequences: [23, 24], through: 24 });
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

async function measureArrivals(page, firstArrival, lateArrival, { join = 70, prelude = null, preludeTime = 45, trackRows = false, trackPreviews = false } = {}) {
  if (process.env.BUILD_LAYOUT_SCREENSHOTS && !trackRows) {
    await page.exposeFunction("captureNoticeFrame", (phase) => captureLayout(page, `${lateArrival || firstArrival}-${phase}.png`));
  }
  return page.evaluate(async ({ firstArrival, lateArrival, join, prelude, preludeTime, trackRows, trackPreviews }) => {
    const { MOTION_DURATION_MS: duration, MOTION_EASING: easing } = window.__layoutModules.motion;
    const scroller = document.querySelector("#rail-body");
    const run = scroller.querySelector(".thread-activity-run");
    const head = run.querySelector(".thread-activity-group-head");
    const preview = run.querySelector(".thread-activity-run-preview");
    function following() {
      const rows = [...run.parentElement.children];
      return rows.slice(rows.indexOf(run) + 1);
    }
    scroller.scrollTop = scroller.scrollHeight;

    function arrival(action, continuing = []) {
      const times = new Map(continuing.map(({ animation }) => [animation, animation.currentTime]));
      return new Promise((resolve, reject) => {
        let sequence;
        const observer = new MutationObserver(() => {
          if (!scroller.querySelector(`.thread-items [data-sequence="${sequence}"]`)) return;
          observer.disconnect();
          const animations = scroller.getAnimations({ subtree: true }).filter((animation) => animation.effect.getTiming().duration === duration);
          animations.forEach((animation) => animation.pause());
          resolve(animations.map((animation) => ({ animation, offset: times.get(animation) ?? 0 })));
        });
        observer.observe(scroller, { childList: true, subtree: true });
        const fixture = window.__noticeFold;
        (fixture[action] ? fixture[action]() : fixture.write(action)).catch(reject);
        sequence = window.__noticeFold.latest();
      });
    }

    function clipTop(row, bounds) {
      const inset = getComputedStyle(row).clipPath.match(/^inset\(([-.\d]+)(%|px)?/);
      return inset ? Number(inset[1]) * (inset[2] === "%" ? bounds.height / 100 : 1) : 0;
    }

    function visibleBounds(row, viewport) {
      const bounds = row.getBoundingClientRect();
      let top = Math.max(viewport.top, bounds.top);
      let bottom = Math.min(viewport.bottom, bounds.bottom);
      for (let node = row; node !== scroller; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.opacity === "0" || style.visibility === "hidden") return null;
        const box = node.getBoundingClientRect();
        if (style.clipPath !== "none") top = Math.max(top, box.top + clipTop(node, box));
        if (style.overflowY === "clip" || style.overflowY === "hidden") {
          top = Math.max(top, box.top);
          bottom = Math.min(bottom, box.bottom);
        }
      }
      return bottom - top > 0.5 ? { top, bottom } : null;
    }

    function visibleRows() {
      const viewport = scroller.getBoundingClientRect();
      const entries = [...run.parentElement.children].flatMap((row) => {
        const key = row.dataset.key;
        const head = row.querySelector(":scope > .thread-activity-group-head");
        const children = [...row.querySelectorAll(":scope > .thread-activity-run-preview > *")];
        if (!head && !children.length) return [[key, row]];
        return [...(head ? [[key, head]] : []), ...children.map((child) => [`${key}/${child.dataset.sequence}`, child])];
      });
      return Object.fromEntries(entries.flatMap(([key, row]) => {
        const visible = visibleBounds(row, viewport);
        if (!visible) return [];
        return [[key, {
          label: row.textContent.trim().slice(0, 70), y: row.getBoundingClientRect().top,
          opacity: Number(getComputedStyle(row).opacity),
        }]];
      }));
    }

    function previewOverlap() {
      const viewport = scroller.getBoundingClientRect();
      let overlap = 0;
      for (const slot of scroller.querySelectorAll(".thread-activity-run-preview")) {
        const rows = [...slot.children].map((row) => visibleBounds(row, viewport)).filter(Boolean);
        rows.sort((a, b) => a.top - b.top);
        for (let index = 1; index < rows.length; index += 1) {
          overlap = Math.max(overlap, Math.min(rows[index - 1].bottom, rows[index].bottom) - rows[index].top);
        }
      }
      return overlap;
    }

    function sample() {
      const previewBottom = preview.getBoundingClientRect().bottom;
      const rows = following();
      const overlaps = rows.map((row) => {
        const bounds = row.getBoundingClientRect();
        // Insets are relative to the border box. An inset past its bottom
        // leaves no visible pixels to intersect the preview.
        const visibleTop = bounds.top + Math.max(clipTop(row, bounds), 0);
        return Math.min(bounds.bottom, previewBottom) - visibleTop;
      });
      return {
        head: head.getBoundingClientRect().top,
        firstRowTop: rows[0]?.getBoundingClientRect().top,
        overlap: Math.max(0, ...overlaps),
        bottomGap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        visible: trackRows ? visibleRows() : null,
        previewOverlap: trackPreviews ? previewOverlap() : null,
      };
    }

    const clock = new Animation(new KeyframeEffect(null, [], { duration, easing, fill: "both" }));
    const nextPaint = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    async function step(animations, times, { captureAt = -1, phase } = {}) {
      const frames = [];
      for (const time of times) {
        animations.forEach(({ animation, offset }) => { animation.currentTime = time + offset; });
        clock.currentTime = time;
        await nextPaint();
        frames.push({ ...sample(), progress: clock.effect.getComputedTiming().progress });
        if (time === captureAt) await window.captureNoticeFrame?.(phase);
      }
      return frames;
    }

    const preludeAnimations = prelude ? await arrival(prelude) : [];
    if (prelude) await step(preludeAnimations, [preludeTime]);
    const start = sample();
    const initial = await arrival(firstArrival, preludeAnimations);
    const times = Array.from({ length: 11 }, (_, index) => duration * index / 10);
    const before = await step(initial, lateArrival ? [...times.filter((time) => time < join), join] : times, {
      captureAt: lateArrival ? join : 54, phase: lateArrival ? "before-join" : "54ms",
    });
    if (!lateArrival) return { start, before };
    const active = await arrival(lateArrival, initial);
    const after = await step(active, times, { captureAt: 0, phase: "join" });
    active.forEach(({ animation }) => { if (animation.playState !== "idle") animation.finish(); });
    await nextPaint();
    return { start, before, after, settled: sample() };
  }, { firstArrival, lateArrival, join, prelude, preludeTime, trackRows, trackPreviews });
}

function expectNoOverlap(frames) {
  const overlaps = frames.map(({ overlap }) => overlap);
  expect(Math.max(...overlaps), `overlap across frames: ${overlaps.join(", ")}`).toBeLessThan(0.5);
  expect(Math.max(...frames.map(({ bottomGap }) => Math.abs(bottomGap)))).toBeLessThanOrEqual(2);
}

it("keeps the head and post steady as a revealing tail fold grows at 390px", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath, 16);
    await page.locator(".thread-activity-run-preview > article").first().waitFor();
    const { start, before, after, settled } = await measureArrivals(page, "mixed", "growMixed");
    expect(Math.abs(after[0].head - before.at(-1).head), "head across join").toBeLessThanOrEqual(1);
    expect(Math.abs(after[0].firstRowTop - before.at(-1).firstRowTop), "first post across grow").toBeLessThanOrEqual(1);
    expectNoOverlap([start, ...before, ...after, settled]);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

const writes = ["post", "tall post", "start fold", "grow fold", "post and action"];
const joins = writes.flatMap((first) => writes.flatMap((late) => [30, 120].map((join) => ({ first, late, join }))));

function expectVisibleRowsSteady(before, after) {
  const jumps = Object.entries(before.visible).flatMap(([key, row]) => {
    const next = after.visible[key];
    if (!next) return [`${row.label} disappeared`];
    const displacement = Math.abs(next.y - row.y);
    return displacement > 1 ? [`${row.label} moved ${displacement.toFixed(2)} px`] : [];
  });
  expect(jumps).toEqual([]);
}

function expectPreviewsDisjoint(frames) {
  const overlaps = frames.map(({ previewOverlap }) => previewOverlap);
  expect(Math.max(...overlaps), `overlap within previews across frames: ${overlaps.join(", ")}`).toBeLessThan(0.5);
}

it("slides the oldest row out and the newest row in without overlap on a full preview", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath, 16);
    await page.locator(".thread-activity-run-preview > article").first().waitFor();
    const { start, before } = await measureArrivals(page, "grow fold", null, { trackRows: true, trackPreviews: true });
    expectPreviewsDisjoint(before);
    expectVisibleRowsSteady(start, before[0]);
    const oldest = Object.keys(start.visible).find((key) => key.endsWith("/33"));
    expect(oldest).toBeDefined();
    expect(before[1].visible[oldest].y).toBeLessThan(start.visible[oldest].y);
    expect(before.at(-1).visible[oldest]).toBeUndefined();
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

const fullPreviewJoins = [false, true].flatMap((revealing) => ["grow fold", "post"].flatMap((late) =>
  [20, 30, 50, 100].map((join) => ({ revealing, late, join })),
));

it.each(fullPreviewJoins)("continues a full preview slide with $late at $join ms (revealing=$revealing)", async ({ revealing, late, join }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath, 16);
    await page.locator(".thread-activity-run-preview > article").first().waitFor();
    const { start, before, after, settled } = await measureArrivals(page, "grow fold", late, {
      join, prelude: revealing ? "fullAfterPost" : null, preludeTime: 65, trackRows: true, trackPreviews: true,
    });
    const prior = before.at(-1);
    expectVisibleRowsSteady(prior, after[0]);
    const previewRows = Object.entries(prior.visible).filter(([key]) => key.includes("/"));
    expect(previewRows.length).toBeGreaterThan(0);
    for (const [key, row] of previewRows) {
      expect(after[0].visible[key].opacity, row.label).toBeCloseTo(row.opacity, 2);
    }
    expectPreviewsDisjoint([start, ...before, ...after, settled]);
    expectNoOverlap([start, ...before, ...after, settled]);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it.each(joins)("keeps visible rows steady for $first then $late at $join ms on a 390px screen", async ({ first, late, join }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath, 16);
    await page.locator(".thread-activity-run-preview > article").first().waitFor();
    // Growing a fold requires a tail fold, so start its reveal before that first write.
    const prelude = first === "grow fold" ? "mixed" : null;
    const { start, before, after, settled } = await measureArrivals(page, first, late, { join, prelude, trackRows: true });
    expectVisibleRowsSteady(start, before[0]);
    expectVisibleRowsSteady(before.at(-1), after[0]);
    expectNoOverlap([start, ...before, ...after, settled]);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it.each(["pair", "mixed", "catchUp"])("reveals a %s arrival below the entire closing preview at 390px", async (action) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath, 16);
    await page.locator(".thread-activity-run-preview > article").first().waitFor();
    const { start, before } = await measureArrivals(page, action);
    expectNoOverlap([start, ...before]);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it.each([
  { first: "shortPost", late: "latePost", turns: true },
  { first: "longPost", late: "lateMove", turns: false },
])("joins $late at the current preview position at 390px (turns=$turns)", async ({ first, late, turns }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountNoticeThread(page, basePath, 16);
    await page.locator(".thread-activity-run-preview > article").first().waitFor();
    const { start, before, after, settled } = await measureArrivals(page, first, late);
    const atJoin = before.at(-1).head;
    const originalDirection = Math.sign(atJoin - start.head);
    const remaining = settled.head - atJoin;
    expect(Math.abs(remaining)).toBeGreaterThan(5);
    expect(Math.sign(remaining)).toBe(originalDirection * (turns ? -1 : 1));
    expect(Math.abs(after[0].head - atJoin), `head across join: ${atJoin} → ${after[0].head}`).toBeLessThanOrEqual(1);
    expect(Math.abs(after[0].firstRowTop - before.at(-1).firstRowTop), "first post across join").toBeLessThanOrEqual(1);
    for (const { head, progress } of after) {
      expect(Math.abs(head - (atJoin + remaining * progress)), `head at ${progress}: ${head}`).toBeLessThanOrEqual(1.5);
    }
    const heads = [atJoin, ...after.map(({ head }) => head), settled.head];
    expect(heads.slice(1).every((head, index) => (head - heads[index]) * Math.sign(remaining) >= -0.5)).toBe(true);
    expectNoOverlap([start, ...before, ...after, settled]);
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
      const head = run.querySelector(".thread-activity-group-toggle");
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
          sameHead: run.querySelector(".thread-activity-group-toggle") === head,
          headTop: head.getBoundingClientRect().top,
          labelOpacity: Number(getComputedStyle(head).opacity),
        });
      }
      animations.forEach((animation) => animation.finish());
      return { initial, headTop, top, initialAnimations, samples };
    }, pinned);
    expect(measured.initial).toBeGreaterThan(50);
    expect(measured.initialAnimations).toBe(0);
    expect(measured.samples.every(({ sameHead }) => sameHead)).toBe(true);
    expect(measured.samples.every(({ labelOpacity }) => labelOpacity === 1)).toBe(true);
    expect(measured.samples.at(-1).height).toBe(0);
    if (reducedMotion === "reduce") {
      expect(measured.samples.every(({ height }) => height === 0)).toBe(true);
    } else {
      expect(measured.samples[0].height).toBeCloseTo(measured.initial, 0);
      if (pinned) {
        const positions = [measured.headTop, ...measured.samples.map(({ headTop }) => headTop)];
        expect(positions.at(-1)).toBeGreaterThan(positions[0] + 5);
        expect(positions.slice(1).every((position, index) => position >= positions[index] - 1)).toBe(true);
      }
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
