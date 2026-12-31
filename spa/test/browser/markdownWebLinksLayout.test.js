import { expect, it } from "vitest";
import { markdownHtml } from "../../src/core/markdown.js";
import { mountLayout, withLayoutPage } from "./layoutHarness.mjs";

it("draws the external arrow beside the last character without adding text or a line", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const url = "https://example.test/long-path-to-the-documentation";
    await mountLayout(page, `<article class="markdown">${markdownHtml(url)}</article>`, { basePath });
    const link = page.getByRole("link", { name: url, exact: true });
    expect(await link.textContent()).toBe(url);
    const { content, mask, orphaned } = await link.evaluate((anchor) => {
      const arrow = getComputedStyle(anchor, "::after");
      const last = document.createRange();
      last.setStart(anchor.firstChild, anchor.textContent.length - 1);
      last.setEnd(anchor.firstChild, anchor.textContent.length);
      const orphaned = [];
      for (let width = 120; width <= 220; width++) {
        anchor.parentElement.style.width = width + "px";
        const fragment = Array.from(anchor.getClientRects()).at(-1);
        if (fragment.top > last.getBoundingClientRect().bottom) orphaned.push(width);
      }
      return { content: arrow.content, mask: arrow.maskImage, orphaned };
    });
    expect(content).toBe('""');
    expect(mask).not.toBe("none");
    expect(orphaned).toEqual([]);
  });
});
