import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, withLayoutPage } from "./layoutHarness.mjs";
import { mountFilesExplorer, openFile } from "./filesExplorerSeed.mjs";

const sections = [
  ["Visitor", "Visitor", "visitor"],
  ["Marketing and sales", "Marketer and sales teammate", "marketer-and-sales-teammate"],
  ["Client", "Client", "client"],
  ["Admin", "Admin and studio owner", "admin-and-studio-owner"],
  ["Developer", "Developer", "developer"],
  ["Test guide", "Evidence and repeatable checks", "evidence-and-repeatable-checks"],
];
const paragraph = "This is the workflow for this role and the evidence used to verify its behavior.";
const roleLinks = sections.map(([label, , slug]) => `[${label}](#${slug})`).join(" · ");
const markdownFile = {
  name: "user-stories.md",
  text: ["# User stories", roleLinks, ...sections.flatMap(([, heading]) => [
    `## ${heading}`, ...Array(12).fill(paragraph),
  ])].join("\n\n"),
};

async function openPreview(page, basePath) {
  await mountFilesExplorer(page, basePath, { markdownFile });
  await loadBrowserModules(page, { navigation: "src/core/markdownNavigation.js" }, basePath);
  await page.evaluate(() => {
    window.__layoutModules.navigation.installMarkdownNavigation();
    history.replaceState(null, "", "#/projects/example");
    window.previewHashChanges = 0;
    addEventListener("hashchange", () => window.previewHashChanges++);
  });
  await openFile(page, markdownFile.name);
}

async function expectJump(page, layer, route) {
  const jump = await layer.evaluate((scroller) => {
    const target = [...scroller.querySelectorAll("h2")].find((heading) => heading.textContent === "Evidence and repeatable checks");
    const bounds = target.getBoundingClientRect();
    return {
      focused: document.activeElement === target,
      belowHeader: bounds.top >= document.querySelector(".fphead").getBoundingClientRect().bottom,
      aboveBottom: bounds.bottom <= scroller.getBoundingClientRect().bottom,
      scrolled: scroller.scrollTop > 0,
      pageScroll: document.scrollingElement.scrollTop,
      hashChanges: window.previewHashChanges,
    };
  });
  expect(jump).toEqual({
    focused: true, belowHeader: true, aboveBottom: true, scrolled: true, pageScroll: 0, hashChanges: 0,
  });
  expect(page.url()).toBe(route);
}

it("jumps inside the real Markdown file preview by click, Enter and tap", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await openPreview(page, basePath);
    const route = page.url();
    const layer = page.locator(".file-reading-layer");
    const link = layer.getByRole("link", { name: "Test guide" });
    await captureLayout(page, "markdown-anchor-preview.png");
    expect(await layer.getByRole("link").count()).toBe(sections.length);
    await link.click();
    await expectJump(page, layer, route);
    await link.focus();
    await page.keyboard.press("Enter");
    await expectJump(page, layer, route);
    await link.tap();
    await expectJump(page, layer, route);
  }, { hasTouch: true });
}, 60_000);
