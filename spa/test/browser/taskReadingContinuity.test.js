// #410: metadata and cache repainting must leave a reader inside a long
// comment. These checks run production mounts, cache subscribers and styles
// in Chromium; a row which was detached and reinserted also fails identity.
import { afterAll, beforeAll, expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

let session;
const readingModules = {
  cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js",
  references: "src/core/referenceIndexFeed.js", review: "src/core/taskReviewCache.js",
  ui: "src/core/localUiState.js", uiStore: "src/core/localUiStore.js",
  local: "src/core/localCache.js", support: "src/core/taskReviewSupport.js",
  reviewFiles: "src/core/taskReviewFiles.js", pages: "src/core/bodyPages.js",
};
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [deviceShim], moduleGroups: [Object.values(readingModules)] });
}, 30_000);
afterAll(async () => { await session?.close(); });

const READING_ROW = "comment-tc-reading18";
const SHELL = '<div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div>';
const styles = (basePath) => `@import url("${basePath}src/styles/tasks.css");
  @import url("${basePath}src/styles/surfaces.css");
  html,body{height:100%;margin:0} body{display:block} #tabbody{height:100%}`;

function longRecord(review = true) {
  const task = structuredClone(answer.result.task);
  task.watched = true;
  task.read_through = "tc-reading35";
  if (review) task.review_summary = { status: "open", version: 1 };
  else delete task.review_summary;
  const paragraph = "The reader is halfway through this detailed comment, following a long explanation of the change and its consequences. ".repeat(9);
  // A resolved named reference is wider than its bare #411 text. Its own
  // paragraph avoids legitimate wrapping in the narrower Comments column;
  // reference updates still exercise the same row, body and reading anchor.
  return { task, timeline: Array.from({ length: 36 }, (_, index) => ({
    type: "comment", id: `tc-reading${String(index).padStart(2, "0")}`, author: task.assignee,
    body: index % 3 ? `Short comment ${index}.` : `#411\n\nComment ${index}.\n\n${Array.from({ length: 8 }, () => paragraph).join("\n\n")}`,
    created_at: "2026-10-07T12:00:00Z",
    author_context: { tokens: 12345, window: 1000000, compact_at: 200000, at: "2026-10-07T12:00:00Z" },
    attachments: index % 3 ? [] : [{ name: `shot-${index}.png`, path: `/store/shot-${index}.png`, mime: "image/png", size: 1 }],
    ...(index === 18 ? { opinion: { snapshot_id: "snapshot-reading", verdict: "approve" } } : {}),
  })) };
}

async function mountReadingPage(page, basePath, commentId = null, omitTarget = false, { review: savedReview = true } = {}) {
  page.setDefaultTimeout(5_000);
  await mountLayout(page, SHELL, { basePath, styles: styles(basePath) });
  await loadBrowserModules(page, readingModules, basePath);
  await page.evaluate(async ({ record, commentId, omitTarget, savedReview }) => {
    const { cache, taskPage, references, review, support } = window.__layoutModules;
    const errors = [];
    window.addEventListener("error", (event) => errors.push(event.message));
    window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason)));
    const fullRecord = structuredClone(record);
    if (omitTarget) record.timeline = record.timeline.filter((entry) => entry.id !== commentId);
    const scope = { deviceId: "reading-device", projectId: "proj-1", taskId: record.task.id };
    const feed = { projects: [{ id: scope.projectId, deviceId: scope.deviceId,
      projectKey: `${scope.deviceId}/${scope.projectId}`, name: "Build" }], workspaces: [], items: [] };
    await cache.writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [record.task], columns: [] });
    await cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
    // Already-review and first-review arrival cases share this real mount.
    await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true } });
    if (savedReview) await review.writeReviewRecord(scope, { task_id: scope.taskId, workspace_id: "ws-reading", state: "open", version: 1,
      snapshots: [{ id: "snapshot-other", number: 6, created_at: "2026-10-07T12:00:00Z", author: record.task.assignee, directories: [] }],
      actions: [], destinations: [], completion: null,
    }, 1);
    const stopIndex = references.feedReferenceIndex({ subscribeFeed: (listener) => { listener(feed); return () => {}; } });
    // Only attachment bytes use this stand-in RPC. Task records, reference
    // lists, reviews and drafts reach the page through their real stores.
    const canvas = new OffscreenCanvas(300, 180);
    canvas.getContext("2d").fillRect(0, 0, 300, 180);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
    const attachment = { mime: "image/png", size: bytes.length, offset: 0, content_b64: btoa(String.fromCharCode(...bytes)) };
    const host = document.querySelector("#task-pane");
    const scrollCalls = [];
    const scrollTo = host.scrollTo.bind(host);
    host.scrollTo = (...args) => { scrollCalls.push(args[0]); scrollTo(...args); };
    const mounted = taskPage.mountTaskPage(host, {
      ...scope, projectKey: `${scope.deviceId}/${scope.projectId}`, commentId, feed: () => feed,
      reviewRoute: savedReview ? { revision: 6, mode: "all", view: "comments" } : null,
      callRpc: (method, params) => {
        if (method === "tasks.review.diff" && params.paths?.includes("file0.js")) window.__reading.requestedPatch = true;
        if (method === "tasks.attachment") return Promise.resolve(attachment);
        if (method === "tasks.review.close") return new Promise((resolve, reject) => { window.__reading.rejectClose = reject; });
        return new Promise(() => {});
      },
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate: () => {},
    });
    window.__reading = { record, fullRecord, scope, mounted, stopIndex, errors, scrollCalls };
    // These are the real mounted boxes. Content in a hidden tab must
    // contribute zero geometry at all viewport sizes.
    window.__reading.reviewGeometry = () => {
      const height = (selector) => host.querySelector(selector)?.getBoundingClientRect().height || 0;
      return { content: height("[data-review-content]"), header: height(".task-review-header"),
        feedback: height("[data-review-open-drafts]"), failure: height("[data-review-lifecycle-error]") };
    };
  }, { record: longRecord(savedReview), commentId, omitTarget, savedReview });
  await page.waitForFunction(() => {
    const images = [...document.querySelectorAll("#task-pane img.thread-attachment-image")];
    return document.querySelectorAll("#task-pane .task-comment").length >= 35 &&
      images.length >= 11 && images.every((image) => image.complete && image.naturalHeight === 180);
  });
  await settle(page);
}

async function settle(page) {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.waitForTimeout(100);
}

async function parkReader(page, fraction = 0.5, attachment = false) {
  await page.evaluate(({ id, fraction, attachment }) => {
    const host = document.querySelector("#task-pane");
    const row = document.getElementById(id);
    const body = row.querySelector(".task-comment-body");
    const reading = attachment ? row.querySelector("img.thread-attachment-image") : body;
    host.scrollTop += reading.getBoundingClientRect().top + reading.offsetHeight * fraction - host.getBoundingClientRect().top - host.clientHeight / 2;
  }, { id: READING_ROW, fraction, attachment });
  await settle(page);
  return page.evaluate(({ id, attachment }) => {
    const host = document.querySelector("#task-pane");
    const row = document.getElementById(id);
    const viewport = host.getBoundingClientRect();
    const readingTop = Math.max(viewport.top, (host.querySelector(".task-review-views") || host.querySelector(".task-page-head")).getBoundingClientRect().bottom);
    const body = row.querySelector(".task-comment-body");
    const content = attachment ? row.querySelector("img.thread-attachment-image") : [...body.querySelectorAll("p, pre, li, td, th, h1, h2, h3, h4, h5, h6")].find((element) => {
      const box = element.getBoundingClientRect();
      return box.top < viewport.bottom && box.bottom > readingTop;
    }) || body;
    window.__reading.saved = { row, body, image: row.querySelector("img"), content, contentTop: content.getBoundingClientRect().top };
    window.__reading.scrolls = [];
    window.__reading.contentScrolls = [];
    if (!window.__reading.scrollListener) {
      window.__reading.scrollListener = () => {
        window.__reading.scrolls.push(host.scrollTop);
        window.__reading.contentScrolls.push(window.__reading.saved.content.getBoundingClientRect().top - window.__reading.saved.contentTop);
      };
      host.addEventListener("scroll", window.__reading.scrollListener);
    }
    const topRow = [...host.querySelectorAll(".task-comment")].find((entry) => {
      const box = entry.getBoundingClientRect();
      return box.top <= host.getBoundingClientRect().top + 1 && box.bottom > host.getBoundingClientRect().top + 1;
    });
    window.__reading.saved.topRow = topRow;
    window.__reading.saved.reviewGeometry = window.__reading.reviewGeometry();
    window.__reading.saved.rowTop = row.getBoundingClientRect().top;
    window.__reading.saved.entryHeadHeight = row.querySelector(".task-entry-head").getBoundingClientRect().height;
    return host.scrollTop;
  }, { id: READING_ROW, attachment });
}

async function measure(page, before, label) {
  await settle(page);
  const result = await page.evaluate(({ id, before }) => {
    const host = document.querySelector("#task-pane");
    const row = document.getElementById(id);
    const saved = window.__reading.saved;
    const topRow = [...host.querySelectorAll(".task-comment")].find((entry) => {
      const box = entry.getBoundingClientRect();
      return box.top <= host.getBoundingClientRect().top + 1 && box.bottom > host.getBoundingClientRect().top + 1;
    });
    return { before, after: host.scrollTop, delta: host.scrollTop - before,
      sameRow: saved.row === row, sameBody: saved.body === row.querySelector(".task-comment-body"),
      sameImage: saved.image === row.querySelector("img"), sameTopRow: saved.topRow === topRow,
      rootTopDelta: row.getBoundingClientRect().top - saved.rowTop,
      entryHeadHeight: row.querySelector(".task-entry-head").getBoundingClientRect().height, previousEntryHeadHeight: saved.entryHeadHeight,
      anchor: saved.content.tagName.toLowerCase(),
      contentTopDelta: saved.content.getBoundingClientRect().top - saved.contentTop,
      sameContent: saved.content.isConnected && row.contains(saved.content),
      reviewGeometry: window.__reading.reviewGeometry(), previousReviewGeometry: saved.reviewGeometry,
      conversation: host.querySelector(".review-task-template")?.dataset.reviewView === "comments",
      scrolls: window.__reading.scrolls, contentScrolls: window.__reading.contentScrolls };
  }, { id: READING_ROW, before });
  console.log(`${label}: ${JSON.stringify(result)}`);
  expect.soft(Math.abs(result.contentTopDelta), `${label}: visible content moved`).toBeLessThanOrEqual(1);
  expect.soft(result.contentScrolls.every((delta) => Math.abs(delta) <= 1), `${label}: transient content jump`).toBe(true);
  expect.soft(result.sameContent, `${label}: reading content replaced`).toBe(true);
  if (/delayed-(listing|patch|blob|tree|page-first|page-next|failure)$/.test(label)) {
    expect.soft(result.conversation, `${label}: still on Conversation`).toBe(true);
    expect.soft(result.previousReviewGeometry.content, `${label}: hidden pane previously contributed geometry`).toBe(0);
    expect.soft(result.reviewGeometry.content, `${label}: hidden pane now contributes geometry`).toBe(0);
  }
  if (label.endsWith("feedback-draft")) expect.soft(result.reviewGeometry.feedback - result.previousReviewGeometry.feedback, `${label}: pending draft action appeared`).toBeGreaterThan(1);
  if (label.endsWith("controls-failure")) expect.soft(result.reviewGeometry.failure - result.previousReviewGeometry.failure, `${label}: real control error grew`).toBeGreaterThan(1);
  if (!label.includes("metadata-")) expect.soft(Math.abs(result.rootTopDelta), `${label}: row geometry moved`).toBeLessThanOrEqual(1);
  if (label.endsWith("first-review")) {
    expect.soft(Math.abs(result.entryHeadHeight - result.previousEntryHeadHeight), `${label}: comment header footprint changed`).toBeLessThanOrEqual(1);
  }
  if (label.endsWith("review-label")) {
    expect.soft(Math.abs(result.reviewGeometry.header - result.previousReviewGeometry.header), `${label}: review header footprint changed`).toBeLessThanOrEqual(1);
  }
  expect.soft(result.sameTopRow, `${label}: comment under viewport top changed`).toBe(true);
  expect.soft(result.sameRow, `${label}: reading row replaced`).toBe(true);
  expect.soft(result.sameBody, `${label}: reading body replaced`).toBe(true);
  expect.soft(result.sameImage, `${label}: loaded attachment replaced`).toBe(true);
}

async function updateRecord(page, action) {
  await page.evaluate(async (action) => {
    const { cache } = window.__layoutModules;
    const { record, scope } = window.__reading;
    if (action === "tokens") record.timeline.forEach((entry) => { entry.author_context.tokens += 1000; });
    if (action === "append") record.timeline.push({ type: "comment", id: "tc-reading36", author: record.task.assignee,
      body: "An agent appended a new comment while the reader was in old history.", created_at: "2026-10-07T12:01:00Z" });
    await cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
  }, action);
  if (action === "append") await page.locator("#comment-tc-reading36").waitFor();
}

async function updateMetadata(page, action) {
  await page.evaluate(async (action) => {
    const { cache, review, ui, uiStore } = window.__layoutModules;
    const { record, scope } = window.__reading;
    if (action === "references") await cache.writeTasksRecord(scope.deviceId, scope.projectId, {
      tasks: [record.task, { ...record.task, id: "task-referenced", number: 411, title: "Referenced task" }], columns: [],
    });
    if (action.startsWith("review")) {
      const snapshot = (id, number) => ({ id, number, created_at: "2026-10-07T12:00:00Z", author: record.task.assignee, directories: [] });
      const snapshots = [snapshot("snapshot-other", 6)];
      if (action === "review-label") snapshots.push(snapshot("snapshot-reading", 7));
      await review.writeReviewRecord(scope, {
        task_id: scope.taskId, workspace_id: "ws-reading", state: "open", version: action === "review-label" ? 3 : 2,
        snapshots, actions: [], destinations: [], completion: null,
      }, action === "review-label" ? 3 : 2);
    }
    if (action.startsWith("metadata-")) {
      const entry = record.timeline.find((row) => row.id === "tc-reading18");
      entry.opinion = action === "metadata-add" ? { snapshot_id: "snapshot-reading", verdict: "approve" } : null;
      await cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
    }
    if (action === "draft") await uiStore.writeUiRecord(ui.uiAddress({
      deviceId: scope.deviceId, entityId: scope.taskId, view: "tracker-task", kind: "draft", sub: scope.projectId,
    }), { body: "Restored draft from another tab" });
    if (action === "age") {
      const now = Date.now();
      Date.now = () => now + 86400000;
      await cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
    }
  }, action);
}

for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  it(`keeps the ${label} reader and existing comment nodes when the first review arrives`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountReadingPage(page, basePath, null, false, { review: false });
      expect(await page.locator(".review-task-template").count()).toBe(0);
      const before = await parkReader(page);
      const bodyWidth = await page.locator(`#${READING_ROW} .task-comment-body`).evaluate((node) => node.getBoundingClientRect().width);
      const ordinaryHeaders = await page.evaluate(() => ["comment-tc-reading17", "comment-tc-reading19"].map((id) => {
        const head = document.querySelector(`#${id} .task-entry-head`);
        return { id, height: head.getBoundingClientRect().height, cardHeight: head.closest(".task-comment-card").getBoundingClientRect().height, reply: Boolean(head.querySelector('[data-review-reply]')) };
      }));
      expect(ordinaryHeaders.every((head) => !head.reply)).toBe(true);
      await updateMetadata(page, "review");
      await page.locator(".review-task-template").waitFor({ state: "attached" });
      await measure(page, before, `${label}/first-review`);
      const unchangedHeaders = await page.evaluate((headers) => headers.map((entry) => {
        const head = document.querySelector(`#${entry.id} .task-entry-head`);
        return { ...entry, after: head.getBoundingClientRect().height, afterCardHeight: head.closest(".task-comment-card").getBoundingClientRect().height, reserved: head.hasAttribute('data-review-reply-footprint') };
      }), ordinaryHeaders);
      console.log(`${label}/ordinary-never-reply-headers: ${JSON.stringify(unchangedHeaders)}`);
      for (const head of unchangedHeaders) {
        expect(head.after).toBe(head.height);
        expect(head.afterCardHeight).toBe(head.cardHeight);
        expect(head.reserved).toBe(false);
      }
      expect(await page.locator(`#${READING_ROW} .task-comment-body`).evaluate((node) => node.getBoundingClientRect().width)).toBe(bodyWidth);
      if (width <= 640) expect(await page.locator(".review-task-template").getAttribute("data-review-view")).toBe("comments");
      expect(await page.locator(".review-task-template").getAttribute("class")).toContain("task-review-reading");
      await page.locator('button[data-review-view="changes"]').click();
      expect(await page.locator(".review-task-template").getAttribute("class")).not.toContain("task-review-reading");
      expect(await page.locator(".review-task-template").getAttribute("data-review-view")).toBe("changes");
      expect(await page.locator('button[data-review-view="changes"]').getAttribute("aria-pressed")).toBe("true");
      expect(await page.locator('button[data-review-view="changes"]').isVisible()).toBe(true);
      expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
      await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
    }, { width, height });
  }, 45_000);
}

it("keeps the reader at exact scroll zero after jumping to the task header and late header growth", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountReadingPage(page, basePath, null, false, { review: false });
    await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop = 0; });
    const before = await page.locator(".task-page-head").evaluate((node) => node.getBoundingClientRect().height);
    expect(await page.locator("#task-pane").evaluate((host) => host.scrollTop)).toBe(0);
    expect(await page.evaluate(() => window.__reading.scrollCalls)).toEqual([]);
    await page.evaluate(async () => {
      const { record, scope } = window.__reading;
      record.task.title += ` ${"Late task header metadata expands the title across several lines. ".repeat(20)}`;
      await window.__layoutModules.cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
    });
    await page.waitForFunction((before) => document.querySelector(".task-page-head").getBoundingClientRect().height > before + 1, before);
    await settle(page);
    expect(await page.locator("#task-pane").evaluate((host) => host.scrollTop)).toBe(0);
    expect(await page.evaluate(() => window.__reading.scrollCalls)).toEqual([]);
    expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
    await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
  });
}, 30_000);

for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  it(`keeps the ${label} reader inside a long comment through cache and metadata changes`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountReadingPage(page, basePath);
      for (const action of ["tokens", "append", "references", "review", "review-label", "metadata-remove", "metadata-add", "draft", "age"]) {
        const before = await parkReader(page);
        expect(before).toBeGreaterThan(1000);
        if (["tokens", "append"].includes(action)) await updateRecord(page, action);
        else await updateMetadata(page, action);
        if (action === "references") await page.locator(`#${READING_ROW} a[href*="task-referenced"]`).waitFor();
        if (action === "review-label") await page.waitForFunction((id) => document.getElementById(id).textContent.includes("Revision 7"), READING_ROW);
        if (action === "draft") await page.waitForFunction(() => document.querySelector("#task-comment").value === "Restored draft from another tab");
        await measure(page, before, `${label}/${action}`);
      }
      expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
      await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
    }, { width, height });
  }, 60_000);
}

it.each([false, true])("scrolls to a routed task comment once (late arrival: %s)", async (late) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountReadingPage(page, basePath, "tc-reading18", late);
    if (late) {
      expect(await page.locator("#task-pane").evaluate((host) => host.scrollTop)).toBe(0);
      await page.evaluate(async () => {
        const { cache } = window.__layoutModules;
        const state = window.__reading;
        state.record = state.fullRecord;
        await cache.writeTaskRecord(state.scope.deviceId, state.scope.projectId, state.scope.taskId, state.record);
      });
      await page.locator(`#${READING_ROW}.task-comment-target`).waitFor();
      await settle(page);
    }
    expect(await page.locator(`#${READING_ROW}`).getAttribute("class")).toContain("task-comment-target");
    await page.waitForFunction((id) => {
      const host = document.querySelector("#task-pane");
      const row = document.getElementById(id).getBoundingClientRect();
      const viewport = host.getBoundingClientRect();
      return row.top < viewport.bottom && row.bottom > viewport.top;
    }, READING_ROW);
    expect(await page.evaluate(() => window.__reading.scrollCalls.length)).toBe(1);
    const routedTop = await page.locator("#task-pane").evaluate((host) => host.scrollTop);
    expect(routedTop).toBeGreaterThan(1000);
    for (const action of ["tokens", "references", "review", "review-label", "age", "append"]) {
      const before = await parkReader(page, 0.7);
      expect(Math.abs(before - routedTop)).toBeGreaterThan(100);
      if (["tokens", "append"].includes(action)) await updateRecord(page, action);
      else await updateMetadata(page, action);
      await measure(page, before, `routed/${late}/${action}`);
      expect(await page.locator(`#${READING_ROW}`).getAttribute("class")).toContain("task-comment-target");
      expect(await page.evaluate(() => window.__reading.scrollCalls.length)).toBe(1);
    }
    expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
    await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
  });
}, 60_000);

it("shows unread appended activity without moving history until the reader presses the pill", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountReadingPage(page, basePath);
    const before = await parkReader(page);
    await updateRecord(page, "append");
    await measure(page, before, "unread/append");
    const pill = page.getByRole("button", { name: "Jump to unread (1)" });
    await pill.waitFor();
    expect(await pill.getAttribute("data-unread")).toBe("1");
    expect(await page.locator(".task-unread-line + .task-comment").getAttribute("id")).toBe("comment-tc-reading36");
    await pill.click();
    await page.waitForFunction(() => document.querySelector("#comment-tc-reading36").getBoundingClientRect().top <
      document.querySelector("[data-task-comment-bar]").getBoundingClientRect().top);
    await settle(page);
    const after = await page.locator("#task-pane").evaluate((host) => host.scrollTop);
    expect(after).toBeGreaterThan(before + 1000);
    expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
    await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
  });
}, 60_000);

it("keeps history still after scrolling away from a focused composer", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountReadingPage(page, basePath);
    await page.locator("#task-comment").evaluate((field) => field.focus({ preventScroll: true }));
    const before = await parkReader(page);
    await updateMetadata(page, "review");
    await measure(page, before, "focused-history/review");
    expect(await page.locator("#task-comment").evaluate((field) => document.activeElement === field)).toBe(true);
    expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
    await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
  });
}, 60_000);

it("leaves scroll writes to the reader during touch motion", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountReadingPage(page, basePath);
    const before = await parkReader(page);
    await page.evaluate(() => {
      const host = document.querySelector("#task-pane");
      const property = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      window.__reading.scrollWrites = [];
      Object.defineProperty(host, "scrollTop", {
        configurable: true, get: () => property.get.call(host),
        set: (value) => { window.__reading.scrollWrites.push(value); property.set.call(host, value); },
      });
      host.dispatchEvent(new Event("touchstart"));
    });
    await updateRecord(page, "append");
    await measure(page, before, "motion/append");
    expect(await page.evaluate(() => window.__reading.scrollWrites)).toEqual([]);
    await page.evaluate(() => {
      const host = document.querySelector("#task-pane");
      host.dispatchEvent(new Event("touchend"));
      delete host.scrollTop;
      window.__reading.mounted.dispose(); window.__reading.stopIndex();
    });
  });
}, 60_000);

it("keeps the reader at the bottom when a task comment is appended there", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountReadingPage(page, basePath);
    await page.locator("#task-pane").evaluate((host) => { host.scrollTop = host.scrollHeight; });
    await settle(page);
    await updateRecord(page, "append");
    await settle(page);
    const gap = await page.locator("#task-pane").evaluate((host) => host.scrollHeight - host.clientHeight - host.scrollTop);
    console.log(`bottom/append: ${JSON.stringify({ gap })}`);
    expect(gap).toBeLessThanOrEqual(1);
    await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
  });
}, 60_000);


async function mountDelayedReview(page, capabilities = {}) {
  await page.evaluate(async (capabilities) => {
    const { support, review } = window.__layoutModules;
    const { scope, record } = window.__reading;
    const directory = { id: "dir-async", source_id: "source-async", name: "Saved source", is_git: true,
      status: "git", path: "/saved/source", source_path: "/source", branch: "build/scroll", head: "2".repeat(40),
      base: { kind: "configured", name: "main", oid: "1".repeat(40) } };
    const snapshot = { id: "snapshot-async", number: 8, created_at: "2026-10-07T12:00:00Z",
      author: record.task.assignee, directories: [directory] };
    window.__reading.reviewIdentity = { ...scope, snapshot, directory };
    await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true, ...capabilities } });
    const saved = { task_id: scope.taskId, workspace_id: "ws-reading", state: "open", version: 4,
      snapshots: [snapshot], actions: [], destinations: [], completion: null };
    if (capabilities.pullRequests) {
      saved.mode = "pull_request";
      saved.pull_request = { status: "open", originating_workspace_id: "ws-reading", latest_published_snapshot_id: snapshot.id };
      saved.bindings = [{ directory_id: directory.id, source_id: directory.source_id, source_repository: directory.source_path,
        base_branch_ref: "refs/heads/main", remote_name: "build-review", last_received_head: directory.head }];
      saved.destinations = [{ snapshot_id: snapshot.id, directory_id: directory.id, source_path: directory.source_path,
        branches: ["main", "dev"], remotes: [{ name: "origin", branches: ["main", "build/scroll"] }], live_head: directory.head }];
    }
    await review.writeReviewReply(scope, { review: saved, sync: [{ directory_id: directory.id, health: "current",
      received_head: directory.head, target_head: "1".repeat(40) }] }, 4);
  }, capabilities);
  await page.locator(".task-review-changes").waitFor({ state: "attached" });
  await settle(page);
}

async function writeDelayedReview(page, action) {
  await page.evaluate(async (action) => {
    const { local, reviewFiles, pages } = window.__layoutModules;
    const { scope, reviewIdentity } = window.__reading;
    const { snapshot, directory } = reviewIdentity;
    const base = [scope.taskId, snapshot.id, directory.id];
    const at = (kind, sub) => ({ deviceId: scope.deviceId, entityId: scope.projectId, kind, sub: JSON.stringify(sub) });
    const fileAt = (kind, path) => reviewFiles.taskReviewFileAddress(reviewIdentity, kind, path);
    const encode = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
    const lines = (count, prefix) => Array.from({ length: count }, (_, index) => `${prefix} ${index}`).join("\n") + "\n";
    if (action === "listing") await local.writeCached(at("task-review-changes", base), {
      files: Array.from({ length: 30 }, (_, index) => ({ path: `file${index}.js`, status: "Modified", additions: 40,
        deletions: 0, content_key: `key-${index}` })), files_truncated: false, diff_key: "base:head",
    });
    if (action === "patch") await local.writeCached(at("task-review-patch", [...base, "file0.js", "old..new"]), {
      content_key: "key-0", patch: "diff --git a/file0.js b/file0.js\n--- a/file0.js\n+++ b/file0.js\n@@ -0,0 +1,40 @@\n" +
        Array.from({ length: 40 }, (_, index) => `+saved line ${index + 1}`).join("\n") + "\n", truncated: false,
    });
    if (action === "blob") {
      const text = lines(24, "Saved file line");
      await local.writeCached(fileAt("task-review-file", "notes.txt"), { file: {
        path: "notes.txt", mime: "text/plain", size: text.length, content_b64: encode(text), truncated: false, editable: false,
      } });
    }
    if (action === "tree") await local.writeCached(fileAt("task-review-tree", ""), {
      path: "", entries: [{ name: "notes.txt", kind: "file" }, { name: "paged.txt", kind: "file" },
        ...Array.from({ length: 40 }, (_, index) => ({ name: `saved-${index}.txt`, kind: "file" }))],
    });
    if (action === "tree-seed") await local.writeCached(fileAt("task-review-tree", ""), {
      path: "", entries: [{ name: "notes.txt", kind: "file" }, { name: "paged.txt", kind: "file" }],
    });
    if (action === "paged-head") await local.writeCached(fileAt("task-review-file", "paged.txt"), { file: {
      path: "paged.txt", mime: "text/plain", size: 2000000, paged: true, of: "paged-reading", truncated: false, editable: false,
    } });
    if (action.startsWith("page-")) {
      const first = lines(100, "Paged saved line");
      const second = lines(20, "More paged saved line");
      const offset = action === "page-first" ? 0 : first.length;
      const body = action === "page-first" ? first : second;
      await pages.writeBodyPage(fileAt("task-review-file", "paged.txt"), { of: "paged-reading", offset,
        end: offset + body.length, total: first.length + second.length, body: encode(body) });
    }
    if (action === "failure") await local.writeCached(fileAt("task-review-file-error", "paged.txt"), {
      message: "Delayed saved file read failed. ".repeat(30),
    });
    if (action === "tabs-paged") {
      const row = document.querySelector('.trf-tree .frow[data-path="paged.txt"]');
      row.click();
      row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    }
    if (action === "tabs-restored") document.querySelector('[data-tab-path="notes.txt"]').click();
  }, action);
}

it.each([390, 1440])("measures real Files changed growth and zero contribution from the same pane in Conversation at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountReadingPage(page, basePath);
    await mountDelayedReview(page);
    await page.locator('button[data-review-view="changes"]').evaluate((button) => button.click());
    const before = await page.locator("[data-review-content]").evaluate((node) => {
      window.__reading.visiblePane = node;
      return node.getBoundingClientRect().height;
    });
    await writeDelayedReview(page, "listing");
    await page.waitForFunction(() => document.querySelectorAll("[data-review-path]").length === 30);
    const after = await page.locator("[data-review-content]").evaluate((node) => node.getBoundingClientRect().height);
    expect(after).toBeGreaterThan(before + 1);
    await page.waitForFunction(() => window.__reading.requestedPatch);
    await page.locator('button[data-review-view="comments"]').evaluate((button) => button.click());
    expect(await page.locator("[data-review-content]").evaluate((node) => node.getBoundingClientRect().height)).toBe(0);
    await writeDelayedReview(page, "patch");
    await page.locator('[data-review-path="file0.js"] tr[data-new-line="40"]').waitFor({ state: "attached" });
    expect(await page.locator("[data-review-content]").evaluate((node) => node.getBoundingClientRect().height)).toBe(0);
    expect(await page.locator("[data-review-content]").evaluate((node) => node === window.__reading.visiblePane)).toBe(true);
    expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
    await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
  }, { width, height: 844 });
}, 45_000);

for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  it(`keeps visible ${label} task text still through delayed saved-review child cache paints`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountReadingPage(page, basePath);
      await mountDelayedReview(page);
      await page.locator("#task-comment").evaluate((field) => field.focus({ preventScroll: true }));
      let before = await parkReader(page);
      await writeDelayedReview(page, "listing");
      await page.waitForFunction(() => document.querySelectorAll("[data-review-path]").length === 30);
      await measure(page, before, `${label}/delayed-listing`);
      // Loading starts when the first patch approaches the viewport. Leave
      // Files changed before it arrives and inspect the same mounted pane.
      await page.locator('button[data-review-view="changes"]').click();
      await page.waitForFunction(() => window.__reading.requestedPatch);
      await page.locator('button[data-review-view="comments"]').click();
      await settle(page);
      before = await parkReader(page);
      await writeDelayedReview(page, "patch");
      await page.locator('[data-review-path="file0.js"] tr[data-new-line="40"]').waitFor({ state: "attached" });
      await measure(page, before, `${label}/delayed-patch`);
      await writeDelayedReview(page, "tree-seed");
      await page.locator("[data-review-comparison] select").evaluate((select) => {
        select.value = "files";
        select.dispatchEvent(new Event("change"));
      });
      await page.locator('.trf-tree .frow[data-path="notes.txt"]').evaluate((row) => {
        row.click();
        row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      });
      await page.locator(".trf-preview .throbber").waitFor({ state: "attached" });
      await page.evaluate(() => { window.__reading.filesPane = document.querySelector(".task-review-files"); });
      await page.locator('button[data-review-view="comments"]').evaluate((button) => button.click());
      expect(await page.evaluate(() => window.__reading.filesPane === document.querySelector(".task-review-files"))).toBe(true);
      await settle(page);
      before = await parkReader(page);
      await writeDelayedReview(page, "blob");
      await page.locator('.trf-preview tr[data-new-line="24"]').waitFor({ state: "attached" });
      await measure(page, before, `${label}/delayed-blob`);
      before = await parkReader(page);
      await writeDelayedReview(page, "tree");
      await page.waitForFunction(() => document.querySelectorAll(".trf-tree .frow").length === 42);
      await measure(page, before, `${label}/delayed-tree`);
      before = await parkReader(page);
      await writeDelayedReview(page, "tabs-paged");
      await page.locator('.ftab.active [data-tab-path="paged.txt"]').waitFor({ state: "attached" });
      await settle(page);
      await measure(page, before, `${label}/delayed-tabs-placeholder`);
      before = await parkReader(page);
      await writeDelayedReview(page, "paged-head");
      await page.locator(".trf-paged .fppages").waitFor({ state: "attached" });
      await measure(page, before, `${label}/delayed-paged-head`);
      for (const action of ["page-first", "page-next", "failure", "tabs-restored"]) {
        before = await parkReader(page);
        await writeDelayedReview(page, action);
        if (action === "page-first") await page.locator('.trf-paged tr[data-new-line="100"]').waitFor({ state: "attached" });
        if (action === "page-next") await page.locator('.trf-paged tr[data-new-line="120"]').waitFor({ state: "attached" });
        if (action === "failure") await page.waitForFunction(() => document.querySelector(".trf-status").textContent.includes("Delayed saved file read failed"));
        if (action === "tabs-restored") await page.locator('.trf-preview tr[data-new-line="24"]').waitFor({ state: "attached" });
        await measure(page, before, `${label}/delayed-${action}`);
      }
      // A deliberate review-anchor press must still navigate after a wrapped
      // cache paint; preserving history must never undo that explicit reveal.
      before = await parkReader(page);
      await page.evaluate(async () => {
        const { cache } = window.__layoutModules;
        const { record, scope } = window.__reading;
        record.timeline.find((row) => row.id === "tc-reading18").anchor = {
          snapshot_id: "snapshot-async", directory_id: "dir-async", path: "file0.js", side: "new", line: 40,
        };
        await cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
      });
      await page.locator(`#${READING_ROW} [data-review-anchor]`).evaluate((button) => button.click());
      await page.locator('tr.task-review-anchor[data-new-line="40"]').waitFor({ state: "attached" });
      await page.waitForFunction((before) => document.querySelector("#task-pane").scrollTop < before - 1000, before);
      expect(await page.locator('[data-review-path="file0.js"] [data-review-expand]').getAttribute("aria-expanded")).toBe("true");
      expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
      await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
    }, { width, height });
  }, 90_000);
}

for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  it(`keeps visible ${label} long-comment table cells still when metadata grows above the table`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountReadingPage(page, basePath);
      await page.evaluate(async () => {
        const { record, scope } = window.__reading;
        const entry = record.timeline.find((row) => row.id === "tc-reading18");
        entry.opinion = null;
        entry.body = "| Reading row | Detailed content |\n| --- | --- |\n" +
          Array.from({ length: 80 }, (_, index) => `| Row ${index} | This is the table content the reader follows through a long comment. |`).join("\n");
        await window.__layoutModules.cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
      });
      await page.locator(`#${READING_ROW} tbody tr`).last().waitFor({ state: "attached" });
      await page.locator("#task-comment").evaluate((field) => field.focus({ preventScroll: true }));
      let before = await parkReader(page);
      expect(await page.evaluate(() => window.__reading.saved.content.tagName)).toBe("TD");
      await updateMetadata(page, "metadata-add");
      await measure(page, before, `${label}/table-metadata-add`);
      before = await parkReader(page);
      await updateMetadata(page, "metadata-remove");
      await measure(page, before, `${label}/table-metadata-remove`);
      expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
      await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
    }, { width, height });
  }, 30_000);
}

for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  it(`keeps visible ${label} loaded attachment still when metadata grows above it`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountReadingPage(page, basePath);
      await updateMetadata(page, "metadata-remove");
      await page.addStyleTag({ content: `#${READING_ROW} .thread-attachment-image { box-sizing:border-box; height:1200px; max-height:none; }` });
      await page.locator("#task-comment").evaluate((field) => field.focus({ preventScroll: true }));
      const before = await parkReader(page, 0.5, true);
      expect(await page.evaluate(() => window.__reading.saved.body.getBoundingClientRect().bottom < document.querySelector("#task-pane").getBoundingClientRect().top)).toBe(true);
      await updateMetadata(page, "metadata-add");
      await measure(page, before, `${label}/attachment-metadata-add`);
      expect(await page.evaluate(() => {
        const host = document.querySelector("#task-pane");
        const box = window.__reading.saved.content.getBoundingClientRect();
        return box.height === 1200 && box.top < host.getBoundingClientRect().bottom &&
          box.bottom > Math.max(host.getBoundingClientRect().top, (host.querySelector(".task-review-views") || host.querySelector(".task-page-head")).getBoundingClientRect().bottom);
      })).toBe(true);
      expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
      await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
    }, { width, height });
  }, 30_000);
}

async function restoreMergeBranch(page, branch) {
  await page.evaluate(async (branch) => {
    const { ui, uiStore } = window.__layoutModules;
    const { scope } = window.__reading;
    await uiStore.writeUiRecord(ui.uiAddress({ deviceId: scope.deviceId, entityId: scope.projectId,
      view: "task-review-action", kind: "draft", sub: JSON.stringify([scope.taskId, "merge", "snapshot-async"]) }), {
      selected: { "dir-async": { push: true, remote: "origin", branch } }, submitted: null,
    });
  }, branch);
  await page.waitForFunction((branch) => document.querySelector('[data-pr-merge-branch="dir-async"]')?.value === branch, branch);
}

for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  it(`keeps visible ${label} task history still through review draft painters and delayed control failure`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountReadingPage(page, basePath);
      await mountDelayedReview(page, { pullRequests: true, merge: true, close: true, comments: true });
      await page.locator("[data-review-more]").evaluate((sheet) => { sheet.open = true; });
      await page.locator("[data-pr-merge-sheet]").evaluate((sheet) => { sheet.open = true; });
      await page.locator("[data-review-close-sheet]").evaluate((sheet) => { sheet.open = true; });
      await restoreMergeBranch(page, "build/scroll");
      await page.locator('[data-pr-merge-branch="dir-async"]').evaluate((input) => {
        input.focus({ preventScroll: true });
        input.setSelectionRange(2, 6);
      });
      let before = await parkReader(page);
      await page.evaluate(() => {
        const focus = HTMLElement.prototype.focus;
        window.__reading.focusSamples = [];
        HTMLElement.prototype.focus = function (...args) {
          focus.apply(this, args);
          window.__reading.focusSamples.push(document.querySelector("#task-pane").scrollTop);
        };
      });
      await restoreMergeBranch(page, "build/restored");
      await measure(page, before, `${label}/actions-draft`);
      expect.soft(await page.evaluate((before) => window.__reading.focusSamples.every((top) => top > before - 1000), before), "restored focus must never scroll back to the review form").toBe(true);
      expect.soft(await page.locator('[data-pr-merge-branch="dir-async"]').evaluate((input) => [document.activeElement === input, input.selectionStart, input.selectionEnd])).toEqual([true, 2, 6]);
      await page.locator("#task-comment").evaluate((field) => field.focus({ preventScroll: true }));
      before = await parkReader(page);
      await page.evaluate(async () => {
        const { ui, uiStore } = window.__layoutModules;
        const { scope } = window.__reading;
        await uiStore.writeUiRecord(ui.uiAddress({ deviceId: scope.deviceId, entityId: scope.projectId,
          view: "task-review-batch", kind: "draft", sub: JSON.stringify([scope.taskId, "snapshot-async"]) }), {
          summary: "", submission: null,
          drafts: [{ id: "restored-draft", body: "Restored feedback text", replyTo: null,
            anchor: { snapshot_id: "snapshot-async", directory_id: "dir-async", path: "saved/review-file.js", side: "new", line: 12 } }],
        });
      });
      await page.waitForFunction(() => document.querySelector("[data-review-draft]")?.textContent.includes("Restored feedback text"));
      await measure(page, before, `${label}/feedback-draft`);
      expect(await page.evaluate(() => document.activeElement.id)).toBe("task-comment");
      before = await parkReader(page);
      await page.locator("[data-review-close-description]").evaluate((field) => { field.value = "Close after review"; field.dispatchEvent(new Event("input")); });
      await page.locator("[data-review-close]").evaluate((form) => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      await page.waitForFunction(() => typeof window.__reading.rejectClose === "function");
      await settle(page);
      await page.evaluate(() => window.__reading.rejectClose(new Error("Delayed close refusal. ".repeat(30))));
      await page.waitForFunction(() => !document.querySelector("[data-review-lifecycle-error]").hidden);
      await measure(page, before, `${label}/controls-failure`);
      expect(await page.evaluate(() => document.activeElement.id)).toBe("task-comment");
      // Reply is intentional navigation: its focus happens after preserving
      // the draft paint, and must bring the review composer into view.
      await page.locator(`#${READING_ROW} [data-review-reply]`).evaluate((button) => button.click());
      await page.waitForFunction(() => {
        const host = document.querySelector("#task-pane");
        const field = document.querySelector("[data-review-reply-composer] textarea");
        if (!field) return false;
        const box = field.getBoundingClientRect();
        return document.activeElement === field && box.top >= Math.max(host.getBoundingClientRect().top, (host.querySelector(".task-review-views") || host.querySelector(".task-page-head")).getBoundingClientRect().bottom) &&
          box.bottom <= host.getBoundingClientRect().bottom;
      });
      // Reply opens a dialog without losing the reader’s place in history.
      expect(Math.abs(await page.locator("#task-pane").evaluate((host) => host.scrollTop) - before)).toBeLessThanOrEqual(1);
      console.log(`${label}/intentional-reply: feedback composer focused and visible`);
      expect(await page.evaluate(() => window.__reading.errors)).toEqual([]);
      await page.evaluate(() => { window.__reading.mounted.dispose(); window.__reading.stopIndex(); });
    }, { width, height });
  }, 45_000);
}
