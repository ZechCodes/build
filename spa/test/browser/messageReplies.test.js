import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { mountLongChat, readsIn } from "./longChatSeed.mjs";
import { mountCommentHeaderPage } from "./taskCommentHeaderFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const session = await useLayoutSession([deviceShim]);
const layouts = [{ width: 1060, height: 760 }, { width: 320, height: 890, hasTouch: true }]
  .flatMap(size => ["light", "dark"].map(theme => ({ ...size, theme })));
const question = "Should we keep the new search field visible when someone switches projects? It would save a click and make it easier to search again.";
const response = "Yes, keep it visible and clear the search when the project changes.";
const replies = {
  9: { role: "agent", body: question },
  36: { role: "agent", body: "Search is now available from every page." },
  37: { role: "user", body: "Can we make it easier to reach from the keyboard?" },
  38: { role: "agent", body: "I added keyboard shortcuts for search and made the results easier to scan." },
  39: { role: "user", body: response, reply_to: { message_id: "m-9", sequence: 9, author: "Claude", excerpt: question } },
  40: { role: "agent", body: "I’ll keep the field in the header. Should the keyboard shortcut focus it from anywhere in the project?" },
};

async function choose(page, button, field, touch) {
  await field.fill("Yes, that sounds good.");
  if (touch) expect(await button.evaluate(el => getComputedStyle(el).opacity)).toBe("0.6");
  else {
    await page.mouse.move(0, 0);
    expect(await button.evaluate(el => getComputedStyle(el).opacity)).toBe("0");
    await button.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    expect(await button.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).opacity === "1")).toBe(true);
    await button.hover();
    expect(await button.evaluate(el => getComputedStyle(el).opacity)).toBe("1");
  }
  const gap = await button.evaluate(el => {
    const copy = el.previousElementSibling.getBoundingClientRect();
    const reply = el.getBoundingClientRect();
    return Math.max(reply.left - copy.right, copy.left - reply.right);
  });
  expect(gap, "Reply and Copy must have separate hit targets").toBeGreaterThanOrEqual(0);
  await button.click();
  expect(await field.evaluate(el => document.activeElement === el)).toBe(true);
  await page.locator('[aria-label="Cancel reply"]').waitFor({ timeout: 3000 });
  if (touch) await page.mouse.move(0, 0);
  else await button.hover();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const sent = page.locator("button.reply-quote").first();
  expect(await sent.evaluate(el => el.offsetHeight)).toBe(26);
  if (touch) {
    const hit = await sent.evaluate(el => {
      const { left, bottom } = el.getBoundingClientRect();
      const source = el.closest(".thread-message, .task-comment-card");
      const action = source.querySelector(".message-reply").getBoundingClientRect();
      const at = (x, y) => document.elementFromPoint(x, y);
      return {
        heading: Boolean(at(action.left + 5, action.bottom - 3)?.closest(".message-reply")),
        body: !el.contains(at(left + 16, bottom + 5)),
        size: getComputedStyle(el, "::after").height,
      };
    });
    expect(hit).toEqual({ heading: true, body: true, size: "44px" });
  }
}

for (const { theme, ...size } of layouts) {
  const mode = `${size.width}-${theme}`;
  it(`replies to chat and loads the quoted page on ${mode}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountLongChat(page, basePath, { total: 40, every: 10, replies });
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      const field = page.locator("#railinput");
      const reply = page.locator('[data-reply-to="m-40"]');
      await reply.waitFor({ timeout: 4000 });
      await choose(page, reply, field, size.hasTouch);
      if (process.env.BUILD_LAYOUT_SCREENSHOTS) {
        await page.locator("#side-panel").screenshot({ path: `${process.env.BUILD_LAYOUT_SCREENSHOTS}/agent-reply-${mode}.png` });
      }
      await field.press("Escape");
      expect(await field.inputValue()).toBe("Yes, that sounds good.");
      expect(await page.locator(".thread-composer .reply-quote").count()).toBe(0);
      expect(await readsIn(page, "thread.page")).toEqual([]);
      const quote = page.locator('[data-quote-jump="9"]');
      await quote.evaluate(el => { el.parentElement.dataset.alertAnswer = ""; });
      await quote.click();
      expect(await readsIn(page, "thread.page")).toEqual([]);
      await quote.evaluate(el => { delete el.parentElement.dataset.alertAnswer; });
      await quote.click();
      await page.locator('[data-sequence="9"].thread-message-target').waitFor({ timeout: 5000 });
      expect((await readsIn(page, "thread.page")).length).toBeGreaterThan(0);
    }, size);
  }, 40000);

  it(`replies to task comments on ${mode}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountCommentHeaderPage(page, basePath, theme);
      await page.evaluate(async ({ question, response }) => {
        const { cache } = window.__layoutModules;
        const record = window.__stickyRecord;
        record.task.title = "Project search";
        record.task.labels = [];
        record.task.number = 693;
        const agent = record.task.identities[record.task.assignee.agent_id];
        Object.assign(agent, { name: "Search", workspace_name: "Web" });
        record.task.body = "Let people start a new search from the project header.";
        const [first] = record.timeline;
        record.timeline = [{ ...first, body: question },
          { ...first, id: "tc-shortcut", body: "I also added a keyboard shortcut." },
          { ...first, id: "tc-answer", author: { kind: "user" }, body: response, reply_to: first.id },
          { ...first, id: "tc-follow", body: "Should the search shortcut also work in the file viewer?" }];
        await cache.writeTaskRecord("sticky-device", "proj-1", record.task.id, record);
      }, { question, response });
      const reply = page.locator('[data-reply-to="tc-follow"]');
      await reply.waitFor({ timeout: 4000 });
      await choose(page, reply, page.locator("#task-comment"), size.hasTouch);
      const background = await page.locator(".composer-reply").evaluate(el => getComputedStyle(el).backgroundColor);
      expect(background, "the fixed reply preview covers the rows scrolling behind it").not.toBe("rgba(0, 0, 0, 0)");
      await page.locator("#task-pane").evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await captureLayout(page, `task-reply-${mode}.png`);
      await page.locator('[aria-label="Cancel reply"]').click();
      expect(await page.locator("#task-comment").inputValue()).toBe("Yes, that sounds good.");
      await page.locator('[data-quote-jump="tc-sticky-before"]').click();
      await page.locator(".task-comment-target").waitFor();
      await page.evaluate(async () => {
        const record = window.__stickyRecord;
        record.timeline = record.timeline.filter(comment => comment.id !== "tc-shortcut");
        await window.__layoutModules.cache.writeTaskRecord("sticky-device", "proj-1", record.task.id, record);
      });
      await page.locator("#comment-tc-shortcut").waitFor({ state: "detached" });
      expect(await page.locator("#comment-tc-answer .reply-quote").count()).toBe(0);
    }, { ...size, height: size.hasTouch ? 1040 : 840 });
  }, 40000);
}

it("keeps old-bridge chat readable without offering Reply", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLongChat(page, basePath, { total: 40, every: 10 });
    await page.locator("#railinput").fill("Keep my words");
    expect(await page.locator(".message-reply").count()).toBe(0);
    expect(await page.locator("#railinput").inputValue()).toBe("Keep my words");
  }, { width: 1060, height: 760 });
}, 40_000);

it("restores a reply draft when returning and keeps a missing source readable", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const gone = { ...replies[39], reply_to: { ...replies[39].reply_to, sequence: 33, message_id: "gone" } };
    await mountLongChat(page, basePath, { total: 40, every: 10, replies: { ...replies, 39: gone } });
    const field = page.locator("#railinput");
    await field.fill("Remember this draft");
    await page.locator('[data-reply-to="m-40"]').click();
    await page.evaluate(() => window.__reopenChat());
    await page.locator(".composer-reply .reply-quote").waitFor({ timeout: 5000 });
    expect(await field.inputValue()).toBe("Remember this draft");
    expect(await page.locator(".composer-reply").textContent()).toContain("keep the field in the header");
    const quote = page.locator('[data-sequence="39"] .reply-quote');
    expect(await quote.textContent()).toContain("Should we keep the new search");
    expect(await quote.evaluate(el => el.matches("div:not([data-quote-jump])"))).toBe(true);
    expect(await readsIn(page, "thread.page")).toEqual([]);
  }, { width: 1060, height: 760 });
}, 40_000);

it("keeps the Reply control tappable above a quote from a continuing speaker", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const continuing = { ...replies[39], body: "Keep it on the project page too." };
    await mountLongChat(page, basePath, { total: 40, every: 10, replies: { ...replies, 40: continuing } });
    const row = page.locator('[data-sequence="40"].thread-continues');
    const button = row.locator(".message-reply");
    await button.waitFor({ timeout: 5000 });
    await button.tap();
    expect(await page.locator(".composer-reply").textContent()).toContain(continuing.body);
    const quote = row.locator("button.reply-quote");
    expect(await quote.evaluate(el => {
      const { left, top } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(left + 12, top + 1));
    })).toBe(true);
  }, { width: 320, height: 890, hasTouch: true });
}, 40_000);
