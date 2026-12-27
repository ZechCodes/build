import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountPendingTask } from "./taskPendingFixture.mjs";
import { task, comment } from "../trackerWireFixture.js";

const at = minute => new Date(Date.now() - (25 - minute) * 60_000).toISOString();
const project = { agent_id: "project-build", name: "Build", read_at: at(13) };
const audience = [project, { agent_id: "agent-1", name: "Mobile layout" }, { agent_id: "agent-2", name: "Accessibility" }];
const agent = { kind: "agent", agent_id: "agent-3" };
const taskId = "pending-task";
const note = (index, body, readers, author) => comment({
  id: `tc-01M37FGQD48628P29BG1A4B00${index}`, task_id: taskId, created_at: at(10 + index), body, readers,
  ...(author ? { author } : {}),
});
const initial = {
  task: task({
    id: taskId, project_id: "pending-project", number: 713, title: "Read receipts on task comments",
    created_at: at(9), updated_at: at(12), read_through: "tc-01M37FGQD48628P29BG1A4B002",
    body: "Show which agents have read a comment.", status: "in_progress", assignee: agent,
    identities: { [agent.agent_id]: { agent_id: agent.agent_id, name: "Task comments", provider: "codex_app_server" } },
  }),
  timeline: [
    note(0, "Can we see who has read a comment?", [{ ...project, read_at: null }]),
    note(1, "Please check the layout on a small screen too.", audience.map(reader => ({ ...reader, read_at: null }))),
    note(2, "Tap the count to see the names.", audience, agent),
  ],
};

const read = (page, reader, ...indices) => page.evaluate(batch =>
  window.__layoutModules.receipts.applyCommentReads("pending-device", "pending-project", [batch]), {
  reader, task_id: taskId, comment_ids: indices.map(index => initial.timeline[index].id),
});

const positions = page => page.evaluate(() => window.__pending.rows().flatMap(row =>
  [...row.querySelectorAll(".task-entry-head, .task-receipt-slot, .task-comment-author, .task-when, .chat-time, .message-copy, .message-reply, .task-comment-body")]
    .map(node => node.getBoundingClientRect().toJSON())));

// Shrink this same header from a tablet to a narrow inset comment. The
// short timestamp must remain visible beside the count until they cannot fit.
function narrowerHeaders(button) {
  const header = button.closest(".task-entry-head");
  const name = header.querySelector(".task-actor-name");
  const time = header.querySelector(".task-when");
  const result = [302, 266, 242].map(width => {
    header.style.width = width + "px";
    return {
      nameShortened: name.scrollWidth > name.clientWidth,
      ageShortened: time.scrollHeight > time.clientHeight,
      stacked: button.getBoundingClientRect().top >= time.getBoundingClientRect().bottom,
    };
  });
  header.style.removeProperty("width");
  return result;
}

for (const surface of ["chat", "page"]) {
  it.each([320, 820])(`puts comment readers beside the time in ${surface} at %ipx`, async width => {
    const hasTouch = width === 320;
    await withLayoutPage(async ({ page, basePath }) => {
      await mountPendingTask(page, basePath, surface, { initial });
      const labels = page.locator(".task-read-receipt");
      expect(await labels.allTextContents()).toEqual(["Read 0/3", "Read 1/3"]);
      const before = await positions(page);
      await read(page, project, 0);
      await expect.poll(() => labels.allTextContents()).toEqual(["Read", "Read 0/3", "Read 1/3"]);
      expect(await positions(page)).toEqual(before);
      const onOneLine = await labels.evaluateAll(buttons => buttons.map(button => {
        const time = button.closest(".task-entry-head").querySelector(".task-when, .chat-time").getBoundingClientRect();
        const label = button.getBoundingClientRect();
        return label.left > time.right && Math.abs(label.top - time.top) < 1;
      }));
      expect(onOneLine).toEqual([true, true, true]);
      const trigger = labels.nth(2);
      const tip = page.locator('[role="tooltip"]:visible');
      const fits = await trigger.evaluate(button => {
        const header = button.closest(".task-entry-head");
        const receipt = button.getBoundingClientRect();
        const actions = [...header.querySelectorAll(".message-copy, .message-reply")];
        return actions.length === 2 && header.scrollWidth <= header.clientWidth && actions.every(action => {
          const box = action.getBoundingClientRect();
          return receipt.right <= box.left && box.right <= innerWidth;
        });
      });
      expect(fits).toBe(true);
      if (!hasTouch) {
        await trigger.focus();
        await tip.waitFor();
        await page.keyboard.press("Escape");
        await tip.waitFor({ state: "hidden" });
        await trigger.blur();
        await trigger.hover();
      } else await trigger.tap();
      await tip.waitFor();
      expect(await tip.locator("li").allTextContents()).toEqual([expect.stringContaining("Build"), "Mobile layout", "Accessibility"]);
      expect(await tip.locator("time").getAttribute("datetime")).toBe(project.read_at);
      expect(await tip.innerText()).toContain("Not yet");
      const bounds = await tip.boundingBox();
      expect(bounds.x).toBeGreaterThan(0);
      expect(bounds.x + bounds.width).toBeLessThan(width);
      expect(bounds.y).toBeGreaterThan(0);
      expect(bounds.y + bounds.height).toBeLessThan(780);
      for (const theme of ["light", "dark"]) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await captureLayout(page, `comment-readers-${surface}-${width}-${theme}.png`);
      }
      // One batch reaches two comments, including the one currently open.
      await read(page, { agent_id: "late", name: "Release review", read_at: at(20) }, 1, 2);
      await expect.poll(() => labels.allTextContents()).toEqual(["Read", "Read 1/4", "Read 2/4"]);
      expect(await tip.innerText()).toContain("Release review");
      expect(await positions(page)).toEqual(before);
      if (hasTouch) await page.touchscreen.tap(5, 5);
      else await page.mouse.move(5, 5);
      await tip.waitFor({ state: "hidden" });
      if (hasTouch && surface === "page") {
        expect(await trigger.evaluate(narrowerHeaders)).toEqual([
          { nameShortened: true, ageShortened: false, stacked: false },
          { nameShortened: true, ageShortened: true, stacked: false },
          { nameShortened: true, ageShortened: false, stacked: true },
        ]);
      }
      await page.evaluate(() => window.__layoutModules.receipts.rememberCommentReadSupport("pending-device", {}, () => true));
      await expect.poll(() => labels.count()).toBe(0);
    }, { width, height: 780, hasTouch });
  }, 30_000);
}

it('keeps "just now" together when the timestamp has no removable suffix', async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const fresh = { ...initial.timeline[2], created_at: new Date().toISOString(), readers: initial.timeline[1].readers };
    await mountPendingTask(page, basePath, "page", { initial: { ...initial, timeline: [fresh] } });
    const when = page.locator(".task-comment-stamp .task-when");
    expect(await when.textContent()).toBe("just now");
    expect(await when.evaluate(node => node.scrollHeight <= node.clientHeight)).toBe(true);
  }, { width: 320, height: 780, hasTouch: true });
}, 30_000);

it("keeps the row still when the read count gains a digit", async () => {
  const readers = Array.from({ length: 10 }, (_, i) => ({
    agent_id: `agent-reader-${i}`, name: `Reader ${i}`, read_at: i === 9 ? null : at(15),
  }));
  const timeline = [{ ...initial.timeline[2], readers }];
  await withLayoutPage(async ({ page, basePath }) => {
    await mountPendingTask(page, basePath, "page", { initial: { ...initial, timeline } });
    const label = page.locator(".task-read-receipt");
    expect(await label.textContent()).toBe("Read 9/10");
    const before = await positions(page);
    await read(page, { ...readers[9], read_at: at(18) }, 2);
    await expect.poll(() => label.textContent()).toBe("Read 10/10");
    expect(await positions(page)).toEqual(before);
  }, { width: 320, height: 780, hasTouch: true });
}, 30_000);
