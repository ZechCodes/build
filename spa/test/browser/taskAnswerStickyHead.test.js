// The same answered ask appears in a task's timeline and its Inbox chat.
import { expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { comment, task } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { mountCommentHeaderPage, parkComment } from "./taskCommentHeaderFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const session = await useLayoutSession([deviceShim]);
const answer = '[data-alert-answer="long-answer"]';
const notice = alertOf({
  id: "long-answer", created_at: "2026-10-12T12:00:00Z", state: "answered", text: "Which project should we use?",
  resolution: { by: { kind: "user" }, at: "2026-10-12T12:01:00Z",
    text: "Use the existing project so that we can keep the earlier comments and links.\n\n".repeat(25) },
});

async function openChat(page, basePath, theme) {
  await mountLayout(page, '<div id="task-chat"></div>', {
    basePath, styles: "html,body{height:100%;margin:0} #task-chat{max-width:560px}",
  });
  await loadBrowserModules(page, { chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js" }, basePath);
  const question = comment({ id: "tc-start", created_at: notice.created_at, body: notice.text });
  question.alert = { ...notice, source: { kind: "task", task_id: question.task_id, comment_id: question.id } };
  const record = {
    task: task({ subtasks: { required: 1 } }),
    timeline: [question, comment({ id: "tc-end", created_at: "2026-10-12T12:04:00Z", body: notice.resolution.text })],
  };
  await page.evaluate(async ({ record, theme }) => {
    document.documentElement.dataset.theme = theme;
    const { chat, tracker } = window.__layoutModules;
    const deviceId = "device", { project_id: projectId, id: taskId } = record.task;
    await tracker.writeTaskRecord(deviceId, projectId, taskId, record);
    chat.mountTaskChat(document.querySelector("#task-chat"), {
      deviceId, projectId, taskId, projectKey: "device|p1", callRpc: () => new Promise(() => {}),
      feed: () => ({ projects: [], workspaces: [], items: [] }),
    });
  }, { record, theme });
  await page.locator('[data-floating-panel="subtasks"]').waitFor();
  await page.locator("[data-task-chat-scroll]").dispatchEvent("wheel");
}

for (const width of [390, 1440]) for (const theme of ["light", "dark"]) {
  const viewport = { width, height: 844, hasTouch: width === 390 };
  it(`pins You answered beneath the task header at ${width}px in ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountCommentHeaderPage(page, basePath, theme);
      await page.evaluate(async (alert) => {
        const record = window.__stickyRecord;
        const [question] = record.timeline;
        question.alert = { ...alert, source: { kind: "task", task_id: record.task.id, comment_id: question.id } };
        for (const row of record.timeline.slice(1)) row.created_at = "2026-10-12T12:04:00Z";
        await window.__layoutModules.cache.writeTaskRecord("sticky-device", "proj-1", record.task.id, record);
      }, notice);
      await parkComment(page, answer, 300);
      const heading = await page.locator(".task-page-head").boundingBox();
      const pinned = page.locator(`${answer} .task-entry-head`);
      expect(await pinned.innerText()).toContain("You answered");
      expect((await pinned.boundingBox()).y).toBeCloseTo(heading.y + heading.height, 0);
      await captureLayout(page, `task-answer-page-${width}-${theme}.png`);
      await parkComment(page, '[data-comment-id="tc-sticky-long"]', 150);
      const gone = await pinned.boundingBox();
      expect(gone.y + gone.height).toBeLessThan(heading.y + heading.height);
    }, viewport);
  }, 60_000);

  it(`pins You answered clear of the task relations pill at ${width}px in ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openChat(page, basePath, theme);
      const row = page.locator(answer);
      await row.evaluate(el => {
        const scroller = el.closest("[data-task-chat-scroll]");
        scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 300;
      });
      const pinned = row.locator(".task-entry-head");
      expect(await pinned.innerText()).toContain("You answered");
      const transcript = await page.locator("[data-task-chat-scroll]").boundingBox();
      const speaker = await pinned.boundingBox();
      const bar = await page.locator("[data-floating-panels-bar]").boundingBox();
      expect(bar.y).toBeCloseTo(transcript.y, 0);
      expect(speaker.y).toBeCloseTo(bar.y + bar.height, 0);
      const fill = await page.locator(".task-chat-header").evaluate(el => getComputedStyle(el).backgroundColor);
      expect(await pinned.evaluate(el => {
        const { backgroundColor, backdropFilter } = getComputedStyle(el);
        return { backgroundColor, backdropFilter };
      })).toEqual({ backgroundColor: fill, backdropFilter: "none" });
      await captureLayout(page, `task-answer-chat-${width}-${theme}.png`);
      await page.locator('[data-floating-panel="subtasks"]').click();
      await page.locator("[data-task-relation-note]").waitFor({ timeout: 5000 });
      const panel = await page.locator(".floating-panels-panel").boundingBox();
      expect(panel.y).toBeCloseTo(bar.y + bar.height, 0);
      await expect.poll(async () => (await pinned.boundingBox()).y).toBeCloseTo(panel.y + panel.height, 0);
    }, viewport);
  }, 60_000);
}
