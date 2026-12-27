// A real page in the app's isolated frame. The device keeps the exact bytes
// saved by fs.write, and refuses a base revision from before another edit.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { openProject, pageFrame, PROJECT } from "./projectPagesSeed.mjs";

const session = await useLayoutSession();
const source = { kind: "agent", workspace_id: "w0", source_id: "source", folder: ".build-pages/json-editor" };
const files = ["page.json", "index.html", "style.css", "page.js"].map(path => ({
  path, text: readFileSync(new URL(`../../../bridge/runtime/pages/json-editor/${path}`, import.meta.url), "utf8"),
}));
const get = (path) => files.find(file => file.path === path).text;
const html = `<!doctype html><head><!--build:page-runtime--><style>${get("style.css")}</style></head>
  <body>${get("index.html")}<script>${get("page.js")}</script></body>`;
const settings = { siteName: "Northstar", itemsPerPage: 12, showPrices: true, accentColor: "#197462", categories: ["Prints", "Books", "Objects"] };
const format = (values) => JSON.stringify(values, null, "\t").replaceAll("\n", "\r\n") + "\r\n";
const stage = {
  library: { project_id: "project", revision: 1, assets: [], pages: [{ ...JSON.parse(get("page.json")), version: "1", source }] },
  pages: [{ page_id: "json-editor", version: "1", html, files, source }],
  textFiles: { "settings.json": format(settings), ...Object.fromEntries(files.map(({ path, text }) => [`${source.folder}/${path}`, text])) },
};
const views = [1280, 390].flatMap(width => ["light", "dark"].map(theme => ({ width, theme })));

it.each(views)("edits the workspace JSON through a page at $width px in $theme", ({ width, theme }) =>
  session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath, stage, { theme, hash: `${PROJECT}/page/json-editor` });
    const editor = pageFrame(page);
    expect(stage.library.pages[0].title).toBe("JSON editor");
    await editor.getByText("Saved", { exact: true }).waitFor({ timeout: 6000 });
    const shot = name => captureLayout(page, `${name}-${width}-${theme}.png`);
    expect(await editor.locator("html").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await shot("json-editor");
    await editor.getByLabel("Items per page").fill("24");
    const disk = () => page.evaluate(() => window.__stage.textFiles["settings.json"]);
    await expect.poll(disk).toBe(format({ ...settings, itemsPerPage: 24 }));
    await editor.getByText("Saved", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.__calls.find(({ method }) => method === "fs.write").params))
      .toMatchObject({ workspace_id: "w0", source_id: "source", path: "settings.json" });

    // Interleave another writer, leaving the page with the previous revision.
    await page.evaluate(() => { window.__stage.textFiles["settings.json"] = '{"siteName":"Harbor"}'; });
    await editor.getByLabel("Site name").fill("Resort");
    await editor.getByText("Failed", { exact: true }).waitFor();
    expect(await disk()).toBe('{"siteName":"Harbor"}');
    await editor.getByRole("button", { name: "Reload file" }).click();
    await expect.poll(() => editor.getByLabel("Site name").inputValue()).toBe("Harbor");

    await page.locator(".project-page-view-code").click();
    await page.locator(".project-page-source [role=status]", { hasText: "Matches published copy" }).waitFor();
    await page.locator(".project-page-source .fsrc .token.keyword").first().waitFor();
    await shot("view-code");
    await page.locator(".project-page-view-code").click();

    // A change by an agent reaches the open page via the normal files push.
    await page.evaluate(() => {
      window.__stage.textFiles["settings.json"] = '{"siteName":"Station"}';
      const changes = window.__layoutModules.fileEvents;
      changes.armChangeEvents({ push_events: true }, "device");
      changes.dispatchChangeEvent({ type: "changes", items: [
        { entity_id: "w0-run", files: { paths: ["settings.json"] } },
      ] }, "device");
    });
    await expect.poll(() => editor.getByLabel("Site name").inputValue()).toBe("Station");
  }, { width, height: 844, hasTouch: width === 390 }), 45000);
