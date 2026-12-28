// A saved review must remain useful before any RPC answers.
import { expect, it } from "vitest";
import fixture from "../../../fixtures/api/v1/tasks.review.get.json";
import { task, comment, event } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const commit = "2".repeat(40);
const path = "src/review.js";
const saved = {
  ...fixture.result.review,
  snapshots: [1, 2].map((number) => ({
    ...fixture.result.review.snapshots[0], id: `revision-${number}`, number,
    directories: [fixture.result.review.snapshots[0].directories[0]],
  })),
};
const detail = {
  task: task({
    id: "task-1", number: 969, title: "Make review navigation useful", status: "in_review",
    review_summary: { task_id: "task-1", version: 1, status: "open" },
    links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: "task-parent" },
  }),
  timeline: [
    event({ id: "created", kind: "created" }),
    comment({ id: "baseline", body: "The first revision is a good start.", opinion: { snapshot_id: "revision-1", verdict: "request_changes" } }),
    comment({ id: "anchored", body: "Keep the selected file when changing commits.", anchor: {
      snapshot_id: "revision-2", directory_id: "dir-api", commit, path, side: "new", line: 2,
    } }),
  ],
};

async function mountReviewTask(page, basePath, legacy = false, status = "open") {
  await mountLayout(page, '<div id="shell"><div id="view"><header id="toolbar">Build · Review</header><div id="view-body"><main id="root" class="surface"><div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div></main></div></div></div>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css"); #shell{height:100vh;box-sizing:border-box} #view-body,#root,#tabbody,#task-pane{min-width:0} #task-pane{height:100%;overflow:auto}`,
  });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    document.head.prepend(Object.assign(document.createElement("meta"), { name: "viewport", content: "width=device-width, initial-scale=1" }));
  });
  await loadBrowserModules(page, {
    page: "src/core/trackerTaskPage.js", copy: "src/core/copyControls.js", tasks: "src/core/trackerCache.js", reviews: "src/core/taskReviewCache.js",
    reads: "src/core/taskReviewReads.js", files: "src/core/taskReviewFiles.js",
    support: "src/core/taskReviewSupport.js", local: "src/core/localCache.js",
  }, basePath);
  await page.evaluate(async ({ saved, detail, commit, path, legacy, status }) => {
    const { page: taskPage, tasks, reviews, reads, files, support, local } = window.__layoutModules;
    window.__layoutModules.copy.installCopyControls(document, {
      clipboard: () => ({ writeText: async text => { window.__copied = text; } }),
    });
    const scope = { deviceId: "review-layout", projectId: "p1", taskId: "task-1" };
    const snapshot = saved.snapshots[1];
    const directory = snapshot.directories[0];
    const identity = { ...scope, snapshot, directory };
    const changed = [{ path, status: "Modified", additions: 2, deletions: 1, content_key: "code-v2" }];
    const patch = `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n-export const review = null;\n+export const review = "ready";\n+export const selection = "preserved";\n`;
    const listing = { files: changed, stat: { files_changed: 1, insertions: 2, deletions: 1 }, diff_key: "base:head", files_truncated: false };
    detail.task.review_summary.status = status;
    await tasks.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, detail);
    await reviews.writeReviewRecord(scope, { ...saved, mode: legacy ? "snapshot" : "pull_request",
      pull_request: { ...saved.pull_request, status } }, 1);
    await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true, comments: true, pullRequests: true, complete: true, open: true, forTask: true, snapshotRetired: true, commits: true, commit: true, since: true, anchorCommit: true } });
    await local.writeCached(reads.reviewCommitsAddress(identity), { commits: [
      { oid: commit, parents: ["1".repeat(40)], subject: "Preserve review selection", author_name: "Ada", time: 1789012345, insertions: 2, deletions: 1, files_changed: 1 },
    ], commits_truncated: false });
    for (const comparison of [{}, { mode: "commit", commit }, { mode: "since", from_snapshot_id: "revision-1" }]) {
      await local.writeCached(reads.reviewDiffAddress(identity, comparison), listing);
      await local.writeCached(reads.reviewDiffAddress(identity, comparison, path), { patch, content_key: "code-v2", truncated: false });
    }
    const tree = (name) => files.taskReviewFileAddress(identity, "task-review-tree", name);
    await local.writeCached(tree(""), { path: "", entries: [{ name: "src", kind: "dir" }] });
    await local.writeCached(tree("src"), { path: "src", entries: [{ name: "review.js", kind: "file", size: 75 }] });
    const text = 'export const review = "ready";\nexport const selection = "preserved";\n';
    await local.writeCached(files.taskReviewFileAddress(identity, "task-review-file", path), { file: {
      path, size: text.length, mime: "text/plain", content_b64: btoa(text), editable: false, truncated: false,
    } });
    window.__reviewNavigation = [];
    const unanswered = new Promise(() => {});
    window.__reviewTaskPage = taskPage.mountTaskPage(document.querySelector("#task-pane"), {
      ...scope, projectKey: `${scope.deviceId}|${scope.projectId}`,
      reviewRoute: { revision: 2, mode: "all", view: "changes" },
      callRpc: (method) => {
        if (method === "tasks.comment") window.__reviewSending = true;
        if (method === "tasks.get" && window.__taskAnswers) return Promise.resolve(detail);
        return unanswered;
      }, catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
      feed: () => ({ projects: [{ id: "p1", projectKey: `${scope.deviceId}|p1`, name: "Build" }], items: [], workspaces: [] }),
      navigate: (route) => { window.__reviewNavigation.push(route); },
      markReviewRoute: (route) => { window.__reviewNavigation.push(route); },
    });
  }, { saved, detail, commit, path, legacy, status });
  await page.waitForSelector(".review-task-template");
  await page.waitForSelector(`[data-review-commit="${commit}"]`, { state: "attached" });
  await page.waitForSelector(`[data-review-path="${path}"]`);
}

async function assertReviewLayout(page, phone) {
  const header = page.locator(".task-review-header");
  const controls = header.locator("[data-review-snapshot], [data-review-reviewer], [data-review-verdict]:visible, [data-review-more] > summary");
  const centres = await controls.evaluateAll(nodes => nodes.map(node => {
    const rect = node.getBoundingClientRect();
    return rect.y + rect.height / 2;
  }));
  expect(Math.max(...centres) - Math.min(...centres)).toBeLessThan(phone ? 54 : 3);
  const tabs = page.locator(".task-review-views");
  if (phone) {
    const labelCentres = await tabs.locator("button:visible").evaluateAll(buttons => buttons.map(button => {
      // Measure the label itself, excluding the pending count and button padding.
      const range = document.createRange();
      range.selectNodeContents(button.firstChild);
      const rect = range.getBoundingClientRect();
      return rect.y + rect.height / 2;
    }));
    expect(labelCentres).toHaveLength(3);
    expect(Math.max(...labelCentres) - Math.min(...labelCentres)).toBeLessThanOrEqual(1);
  }
  const background = (name) => tabs.getByRole("button", { name }).evaluate(el => getComputedStyle(el).backgroundColor);
  expect(await background("Changes")).not.toBe(await background("Files"));
  const line = page.getByRole("button", { name: "Comment on new line 1" });
  const gutter = await line.evaluate(el => ({
    border: getComputedStyle(el).borderWidth,
    font: getComputedStyle(el).fontFamily,
    code: getComputedStyle(el.closest("tr").querySelector(".code")).fontFamily,
    height: el.getBoundingClientRect().height,
  }));
  expect(gutter.border).toBe("0px");
  expect(gutter.font).toBe(gutter.code);
  expect(gutter.height).toBeGreaterThanOrEqual(phone ? 32 : 24);
  const marker = () => line.evaluate(el => getComputedStyle(el, "::before").opacity);
  expect(await marker()).toBe("0");
  await line.hover();
  expect(await marker()).toBe("1");
  await page.mouse.move(0, 0);
  await page.getByRole("button", { name: "Comment on old line 1" }).focus();
  await page.keyboard.press("Tab");
  expect(await marker()).toBe("1");
  await page.keyboard.press("Enter");
  await page.locator("[data-review-inline-composer] textarea").waitFor();
  await page.locator("[data-review-composer-close]").click();
}

async function assertNoOverflow(page) {
  const size = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
  expect(size.page, JSON.stringify(size)).toBeLessThanOrEqual(size.viewport + 1);
}

async function openCommit(page, phone) {
  if (phone) await page.locator("[data-review-commits-open]").click();
  const copy = page.getByRole("button", { name: "Copy head commit ID" });
  if (phone) await copy.tap();
  else await copy.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__copied)).toBe(commit);
  await page.locator(`[data-review-commit="${commit}"]`).click();
  await page.waitForFunction(() => window.__reviewNavigation.at(-1)?.review?.mode === "commit");
}

for (const { label, width } of [{ label: "desktop", width: 1440 }, { label: "phone", width: 390 }]) {
  it(`lays out cached review changes, commits, Files and anchor jumps on ${label}`, async () => {
    const phone = width <= 640;
    await withLayoutPage(async ({ page, basePath }) => {
      await mountReviewTask(page, basePath);
      expect(await page.locator(".task-review-title").textContent()).toContain("Make review navigation useful");
      const bar = page.locator("[data-task-comment-bar]");
      await bar.locator("[data-task-composer]").waitFor();
      const primary = page.locator("#task-pane").getByRole("button", { name: "Approve", exact: true });
      await page.locator('[data-task-comment-review]:not([hidden])').waitFor({ state: "attached" });
      expect(await primary.count()).toBe(1);
      expect(await bar.getByRole("button", { name: "Approve" }).count()).toBe(phone ? 1 : 0);
      const headerApprove = page.locator('.task-review-header [data-review-verdict="approve"]');
      expect(await primary.isEnabled()).toBe(await headerApprove.isEnabled());
      await primary.click();
      const confirmation = page.locator("#confirm-scrim");
      await confirmation.getByRole("button", { name: "Approve", exact: true }).waitFor();
      expect(await headerApprove.isDisabled()).toBe(true);
      expect(await primary.isDisabled()).toBe(true);
      await confirmation.locator("[data-confirm-cancel]").click();
      await confirmation.waitFor({ state: "detached" });
      expect(await page.locator(".task-review-comments [data-review-pending]").count()).toBe(1);
      expect(await page.locator("[data-review-comment], [data-review-file-comment]").count()).toBeGreaterThan(0);
      const description = page.locator(".task-review-description");
      await description.locator("summary").click();
      expect(await description.locator(".task-page-body").isVisible()).toBe(true);
      await description.locator("summary").click();
      expect(await page.locator("[data-review-snapshot]").textContent()).toContain("Revision 2 of 2");
      if (phone) {
        expect(await page.locator("[data-review-commits-open]").isVisible()).toBe(true);
        expect(await page.locator(".task-review-navigation").isVisible()).toBe(false);
        expect(await page.locator('[data-review-view="comments"]').isVisible()).toBe(true);
        expect(await page.locator(".task-review-comments").isVisible()).toBe(false);
      } else {
        const boxes = await Promise.all([".task-review-navigation", ".task-review-centre", ".task-review-comments"].map((selector) => page.locator(selector).boundingBox()));
        expect(boxes.every(Boolean)).toBe(true);
        expect(boxes[0].x + boxes[0].width).toBeLessThanOrEqual(boxes[1].x + 1);
        expect(boxes[1].x + boxes[1].width).toBeLessThanOrEqual(boxes[2].x + 1);
        expect(Math.max(...boxes.map((box) => box.y)) - Math.min(...boxes.map((box) => box.y))).toBeLessThan(50);
        const timeline = await page.locator(".task-review-comments .task-timeline").boundingBox();
        const composer = await bar.boundingBox();
        expect(composer.x).toBeCloseTo(timeline.x, 0);
        expect(composer.width).toBeCloseTo(timeline.width, 0);
      }
      const expansion = page.locator(`[data-review-path="${path}"] [data-review-expand]`);
      if (await expansion.getAttribute("aria-expanded") === "false") await expansion.click();
      await page.waitForSelector('tr[data-side="new"]');
      await assertReviewLayout(page, phone);
      await assertNoOverflow(page);
      await captureLayout(page, `review-page-all-${label}.png`);

      await openCommit(page, phone);
      await page.waitForSelector(`[data-review-path="${path}"]`);
      await assertNoOverflow(page);
      await captureLayout(page, `review-page-commit-${label}.png`);

      await page.locator(`[data-open-file="${path}"]`).click();
      await page.waitForFunction(() => document.querySelector(".trf-preview")?.textContent.includes('selection = "preserved"'));
      await page.waitForSelector(".trf-preview .task-review-inline");
      expect(await page.locator(".trf-preview .task-review-inline").textContent()).toContain("Keep the selected file");
      expect(await page.locator("[data-review-comment], [data-review-file-comment]").count()).toBeGreaterThan(0);
      await assertNoOverflow(page);
      await captureLayout(page, `review-page-files-${label}.png`);

      if (phone) await page.locator('[data-review-view="comments"]').click();
      await page.locator('#comment-anchored [data-review-anchor]').click();
      await page.waitForSelector("tr.task-review-anchor");
      expect(await page.locator("tr.task-review-anchor").getAttribute("data-new-line")).toBe("2");
      expect(await page.locator(".task-review-diff-scroll .task-review-inline").textContent()).toContain("Keep the selected file");
      const target = await page.evaluate(() => window.__reviewNavigation.at(-1).review);
      expect(target).toMatchObject({ revision: 2, mode: "commit", commit, directoryId: "dir-api", path, side: "new", line: 2 });
      await assertNoOverflow(page);
      await captureLayout(page, `review-page-anchor-${label}.png`);
      await page.evaluate(() => window.__reviewTaskPage.dispose());
    }, { width, height: 900, hasTouch: phone, plugins: [deviceShim] });
  }, 90_000);
}

it("keeps legacy review history read-only and the plain task composer available", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountReviewTask(page, basePath, true);
    expect(await page.locator('[data-review-legacy-read-only]').textContent()).toBe('Legacy review (read-only)');
    expect(await page.locator('[data-review-comment-unavailable]').isVisible()).toBe(false);
    expect(await page.locator('[data-review-request-legacy]').count()).toBe(1);
    expect(await page.locator('[data-review-verdict], [data-review-pending], [data-review-comment], [data-review-file-comment], [data-review-reply]').count()).toBe(0);
    expect(await page.locator('[data-task-comment-bar] [data-task-composer]').count()).toBe(1);
    expect(await page.locator('[data-task-comment-bar]').getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
    await captureLayout(page, 'legacy-review-read-only-desktop.png');
  }, { width: 1440, height: 900 });
});

it("mirrors verdict controls and their disabled state on an active review", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountReviewTask(page, basePath);
    const bar = page.locator("[data-task-comment-bar]");
    const primary = bar.getByRole("button", { name: "Approve", exact: true });
    const header = page.locator('.task-review-header [data-review-verdict="approve"]');
    await primary.waitFor();
    expect(await primary.isEnabled()).toBe(true);

    const revision = page.locator("[data-review-snapshot]");
    await revision.selectOption("revision-1");
    await expect.poll(() => primary.getAttribute("title")).toBe("Choose the latest revision to submit a verdict.");
    expect(await primary.getAttribute("title")).toBe(await header.getAttribute("title"));
    expect(await primary.isDisabled()).toBe(true);
    await revision.selectOption("revision-2");
    await expect.poll(() => primary.isEnabled()).toBe(true);

    // The task's comments are read before the first one of a review is sent.
    await page.evaluate(() => { window.__taskAnswers = true; });
    await primary.click();
    await page.locator("#confirm-scrim [data-confirm-ok]").click();
    await page.waitForFunction(() => window.__reviewSending);
    expect(await header.isDisabled()).toBe(true);
    expect(await primary.isDisabled()).toBe(true);
  }, { width: 390, height: 844, plugins: [deviceShim] });
}, 25_000);

it.each(["closed", "rejected", "merged"])("disables feedback on a %s review", async (status) => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountReviewTask(page, basePath, false, status);
    const primary = page.locator("[data-task-comment-bar]").getByRole("button", { name: "Approve", exact: true });
    const header = page.locator('.task-review-header [data-review-verdict="approve"]');
    expect(await primary.isDisabled()).toBe(true);
    expect(await header.isDisabled()).toBe(true);
    expect(await page.locator("[data-review-summary]").isDisabled()).toBe(true);
    await header.evaluate((button) => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(await page.locator("#confirm-scrim").count()).toBe(0);
    expect(await page.evaluate(() => Boolean(window.__reviewSending))).toBe(false);
  }, { width: 390, height: 844, plugins: [deviceShim] });
}, 25_000);

it("keeps file actions and code visible between phone and desktop widths", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountReviewTask(page, basePath);
    const diff = await page.locator(".task-review-diff-scroll").boundingBox();
    const tree = await page.locator(".task-review-changed-tree").boundingBox();
    expect(diff.width).toBeGreaterThanOrEqual(280);
    expect(tree.y + tree.height).toBeLessThanOrEqual(diff.y);
    for (const button of await page.locator(".task-review-file-head button").all()) {
      const box = await button.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(diff.x + diff.width);
    }
    await assertNoOverflow(page);
  }, { width: 768, height: 900, plugins: [deviceShim] });
}, 30_000);
