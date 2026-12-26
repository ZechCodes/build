import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { copyIconInsets, misplacedCopyIcons, mountConversation, mountTask } from "./copyButtonsFixture.mjs";

const session = await useLayoutSession([deviceShim]);
const SURFACES = [["a conversation", mountConversation], ["a task", mountTask]];
const SIZES = [["laptop", { width: 1180, height: 840 }], ["phone", { width: 390, height: 844, hasTouch: true }]];

/** Every line of words a button lies on, by the button's name and the words. */
const coveredWords = (page) => page.evaluate(() => {
  const root = document.querySelector("#conversation, #task-pane");
  const buttons = [...root.querySelectorAll(".copy-button, .message-reply")].filter((button) => button.getClientRects().length);
  const words = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found = [];
  while (words.nextNode()) {
    const text = words.currentNode;
    // The page's own floating controls pass over everything as it scrolls.
    if (!text.data.trim() || !text.parentElement.closest(".thread-message, .task-comment-card, .task-page-body, .markdown")) continue;
    const range = document.createRange();
    range.selectNodeContents(text);
    // Code that scrolls is cut off by its own block, not by the page.
    const clip = text.parentElement.closest("pre")?.getBoundingClientRect();
    for (const line of range.getClientRects()) for (const button of buttons) {
      const box = button.getBoundingClientRect();
      const across = Math.min(line.right, clip?.right ?? Infinity, box.right) - Math.max(line.left, box.left);
      const down = Math.min(line.bottom, box.bottom) - Math.max(line.top, box.top);
      if (across > 1 && down > 1) found.push(`${button.getAttribute("aria-label")} on "${text.data.trim().slice(0, 40)}" by ${Math.round(down)}px`);
    }
  }
  return { buttons: buttons.length, found };
});

const boxes = (page) => page.evaluate(() => [...document.querySelectorAll(".thread-message *, .task-comment-card *")]
  .map((element) => { const { x, y, width, height } = element.getBoundingClientRect(); return [x, y, width, height].map(Math.round).join(); }));

for (const [surface, mount] of SURFACES) for (const [size, viewport] of SIZES) {
  it(`keeps every button off the words in ${surface} on a ${size}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath);
      const { buttons, found } = await coveredWords(page);
      expect(buttons).toBeGreaterThan(8);
      expect(found).toEqual([]);
      const sizes = await page.locator(".copy-button:visible, .message-reply:visible").evaluateAll((all) =>
        all.map((button) => Math.min(button.offsetWidth, button.offsetHeight)));
      expect(Math.min(...sizes)).toBe(viewport.hasTouch ? 44 : 24);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }, viewport);
  });
}

for (const [surface, mount] of SURFACES) for (const [size, viewport] of SIZES) {
  it(`sets the outer action icon as far in as what stands opposite it in ${surface} on a ${size}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath);
      const insets = await copyIconInsets(page);
      expect(insets.length).toBeGreaterThan(5);
      expect(misplacedCopyIcons(insets)).toEqual([]);
    }, viewport);
  });
}

it.each(SIZES)("keeps a quote's copy button whole in a folded hand-off, and copy clear of Reply, on a %s", async (size, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountConversation(page, basePath);
    await page.addStyleTag({ url: `${basePath}src/styles/tasks.css` });
    await page.evaluate(() => {
      const quote = document.querySelector(".chat-msg.agent .md-quote").outerHTML;
      document.querySelector("#conversation").innerHTML = `<div class="thread-task"><div class="thread-task-body thread-arrival-folded">
        <div class="thread-task-text markdown">${quote}</div></div></div>`;
    });
    expect(await page.locator(".thread-task-text").evaluate((text) => getComputedStyle(text).overflowX)).toBe("hidden");
    const folded = await copyIconInsets(page);
    expect(folded.length).toBeGreaterThan(1);
    expect(misplacedCopyIcons(folded)).toEqual([]);
  }, viewport);
  await session.withPage(async ({ page, basePath }) => {
    await mountTask(page, basePath);
    const gap = await page.locator(".task-entry-head > .message-copy:visible").first().evaluate((copy) => {
      if (!copy.nextElementSibling?.matches(".message-reply")) throw new Error("Missing Reply beside Copy");
      return copy.nextElementSibling.getBoundingClientRect().left - copy.getBoundingClientRect().right;
    });
    expect(gap).toBeGreaterThanOrEqual(0);
  }, viewport);
});

it("shows them to a mouse on hover and to the keyboard on focus, moving nothing", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountConversation(page, basePath);
    const shown = () => page.locator(".copy-button").evaluateAll((all) =>
      all.filter((button) => getComputedStyle(button).opacity === "1").map((button) => button.getAttribute("aria-label")));
    await page.mouse.move(0, 0);
    expect(await shown()).toEqual([]);
    const before = await boxes(page);
    await page.locator(".chat-msg.agent .md-code").first().hover();
    expect(await shown()).toEqual(["Copy message", "Wrap long lines", "Copy code"]);
    expect(await boxes(page)).toEqual(before);
    await page.mouse.move(0, 0);
    await page.locator(".md-quote > .md-quote-copy").first().focus();
    await page.keyboard.press("Shift+Tab");
    expect(await shown()).toEqual(["Copy code"]);
    await page.keyboard.press("Enter");
    expect(await page.evaluate(() => window.__copied)).toEqual(["npm test"]);
  });
});

it("leaves them out of what the reader selects by hand", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountConversation(page, basePath);
    const { withButtons, without } = await page.evaluate(() => {
      const body = document.querySelector(".chat-msg.agent .thread-comment-card");
      const selected = () => { getSelection().selectAllChildren(body); return getSelection().toString(); };
      const withButtons = selected();
      body.querySelectorAll(".copy-button").forEach((button) => button.remove());
      return { withButtons, without: selected() };
    });
    expect(withButtons).toContain("npm run build");
    expect(withButtons).toBe(without);
  });
});

it("wraps every block from one press, under the pointer that pressed, and keeps it through a repaint", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountConversation(page, basePath);
    const read = () => page.evaluate(() => {
      const code = document.querySelector(".chat-msg.agent .md-code");
      return { scrolls: code.scrollWidth > code.clientWidth, top: Math.round(document.activeElement.getBoundingClientRect().top) };
    });
    // The second block's button, so the long block above it changes height.
    const button = page.locator(".chat-msg.agent .md-code-wrap").nth(1);
    await page.evaluate(() => { document.querySelector("#conversation").scrollTop = 120; });
    await button.focus();
    const before = await read();
    expect(before.scrolls).toBe(true);
    await page.keyboard.press("Space");
    expect(await read()).toEqual({ scrolls: false, top: before.top });
    await loadBrowserModules(page, { patch: "src/core/domPatch.js" }, basePath);
    await page.evaluate(() =>
      window.__layoutModules.patch.patchInnerHtml(document.querySelector("#conversation"), window.__draw()));
    expect(await read()).toEqual({ scrolls: false, top: before.top });
    expect(await page.locator(".md-code-wrap").evaluateAll((all) => all.every((one) => one.getAttribute("aria-pressed") === "true"))).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem("build.codeWrap"))).toBe("on");
  }, { width: 390, height: 600 });
});
