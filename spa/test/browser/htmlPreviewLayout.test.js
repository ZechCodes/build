import { expect, it, vi } from "vitest";
import { mountFilesExplorer, openFile } from "./filesExplorerSeed.mjs";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { serveHtmlPreviewShell } from "./htmlPreviewShellFixture.mjs";

const htmlFile = {
  name: "workspace-stories.html",
  text: `<!doctype html><style>
    body { margin: 0; color: #18243a; font: 16px/1.6 system-ui, sans-serif; }
    article { margin: auto; max-width: 680px; padding: 42px 30px; min-height: 135vh; }
    h1 { font-size: 2.6rem; line-height: 1.2; margin: 0 0 1rem; }
    h2 { font-size: 1.15rem; margin: 0; }
    p { margin: .45rem 0 0; }
    section { border-top: 1px solid #dce3ef; padding: 18px 0; }
    .intro { color: #465571; margin-bottom: 30px; }
  </style><article>
    <h1>Workspace user stories</h1>
    <p class="intro">Common steps for opening a workspace, reading files, and reviewing changes.</p>
    <section><h2>Open a workspace</h2><p>Pick a workspace to see its files, changes, and conversations in one place.</p></section>
    <section><h2>Find a file</h2><p>Open the file tree, expand a directory, and select a file to start reading.</p></section>
    <section><h2>Preview a document</h2><p>Use Preview to read rendered HTML. Switch to Source to inspect the markup.</p></section>
    <section><h2>Make an edit</h2><p>Switch to Edit, update the file, and save it to the workspace.</p></section>
    <section><h2>Review changes</h2><p>Open Changes to see the current diff and find a line to comment on.</p></section>
    <section><h2>Run a check</h2><p>Open the console to run a command while keeping the file available.</p></section>
  </article>`,
};

async function expectReadingPadding(page) {
  // The preview head's ResizeObserver updates the padding after a mode change.
  await vi.waitFor(async () => {
    const padding = await page.locator(".file-reading-layer").evaluate((body) => {
      const style = getComputedStyle(body);
      const head = body.parentElement.querySelector(".fphead").getBoundingClientRect();
      return [parseFloat(style.paddingTop) - head.height, ...[style.paddingRight, style.paddingBottom, style.paddingLeft].map(parseFloat)];
    });
    for (const value of padding) expect(value).toBeCloseTo(14, 1);
  });
}

it.each([
  { name: "desktop", width: 1366, height: 768, hasTouch: false },
  { name: "tablet", width: 834, height: 1112, hasTouch: true },
])("fills the file viewer on $name", async ({ name, width, height, hasTouch }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await serveHtmlPreviewShell(page);
    await mountFilesExplorer(page, basePath, { htmlFile });
    const open = async (path) => {
      if (hasTouch) await page.locator("[data-pane-handle]").tap();
      await openFile(page, path, { touch: hasTouch });
    };
    await open(htmlFile.name);
    const iframe = page.locator(".file-reading-layer iframe.fhtml-shell");
    const heading = iframe.contentFrame().frameLocator("iframe").getByRole("heading", { name: "Workspace user stories" });
    await heading.waitFor();
    const geometry = await iframe.evaluate((frame) => {
      const box = frame.getBoundingClientRect();
      const body = frame.closest(".file-reading-layer");
      const pane = frame.closest(".fpreview");
      const paneBox = pane.getBoundingClientRect();
      const headBox = pane.querySelector(".fphead").getBoundingClientRect();
      const style = getComputedStyle(frame);
      return {
        edgeGaps: [box.left - paneBox.left, paneBox.right - box.right, box.top - headBox.bottom, paneBox.bottom - box.bottom],
        scrollExcess: [body.scrollHeight - body.clientHeight, pane.scrollHeight - pane.clientHeight],
        border: style.borderTopWidth,
        radius: style.borderTopLeftRadius,
      };
    });
    for (const gap of geometry.edgeGaps) expect(Math.abs(gap)).toBeLessThanOrEqual(1);
    expect(geometry.scrollExcess).toEqual([0, 0]);
    expect(geometry).toMatchObject({ border: "0px", radius: "0px" });

    if (name === "tablet") {
      await page.locator("#ftree").evaluate((tree) =>
        Promise.allSettled(tree.getAnimations().map((animation) => animation.finished)));
      await captureLayout(page, "html-preview-tablet.png");
    }
    expect(await heading.evaluate(() => {
      document.scrollingElement.scrollTop = 100;
      return document.scrollingElement.scrollTop;
    })).toBe(100);

    await page.getByRole("tab", { name: "Edit", exact: true }).click();
    const editor = await page.locator(".file-editor-layer").evaluate((body) => ({
      headPosition: getComputedStyle(body.parentElement.querySelector(".fphead")).position,
      padding: getComputedStyle(body).padding,
    }));
    expect(editor).toEqual({ headPosition: "absolute", padding: "14px" });
    await page.getByRole("tab", { name: "Source", exact: true }).click();
    await expectReadingPadding(page);
    await open("README.md");
    await page.locator(".file-reading-layer .markdown").waitFor();
    await expectReadingPadding(page);
  }, { width, height, hasTouch });
}, 60_000);
