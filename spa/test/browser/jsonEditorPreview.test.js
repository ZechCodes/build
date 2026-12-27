// Pages preview runs without a device. Exercise the same isolated editor and
// message port an agent gets when opening the generated HTML in Chromium.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";

const source = path => readFileSync(new URL(`../../../bridge/runtime/pages/${path}`, import.meta.url), "utf8");

it("edits typed values in the preview's sample file and sees changes from elsewhere", () => withLayoutPage(async ({ page }) => {
  const editor = name => source(`json-editor/${name}`);
  const data = {
    title: "JSON editor", runtime: source("runtime.js"), base: source("base.css"),
    document: `<!doctype html><head><!--build:page-runtime--><style>${editor("style.css")}</style></head>
      <body>${editor("index.html")}<script>${editor("page.js")}</script></body>`,
  };
  await page.setContent('<iframe sandbox="allow-scripts" style="width:100%;height:700px;border:0"></iframe><output hidden></output>');
  await page.addScriptTag({ content: `${source("preview.js")}(${JSON.stringify(data)})` });
  const frame = page.frameLocator("iframe");
  const read = () => frame.locator("body").evaluate(() => build.files.readJson("settings.json"));
  await frame.getByText("Saved", { exact: true }).waitFor({ timeout: 5000 });
  expect(await frame.locator("html").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await captureLayout(page, "json-editor-preview.png");
  await frame.getByLabel("Items per page").clear();
  await frame.getByText("Check number", { exact: true }).waitFor();
  expect((await read()).itemsPerPage).toBe(12);
  await frame.getByLabel("Site name").press("End");
  await frame.getByLabel("Site name").pressSequentially(" Store");
  await frame.getByLabel("Items per page").fill("16");
  await frame.getByRole("switch").click();
  await frame.getByLabel("Accent color", { exact: true }).fill("#133355");
  await frame.getByRole("button", { name: "Remove Categories 2" }).click();
  await frame.getByRole("button", { name: "Add item to Categories" }).click();
  await page.keyboard.type("Music");
  await frame.getByText("Saved", { exact: true }).waitFor();
  expect(await read()).toMatchObject({ siteName: "Northstar Store", itemsPerPage: 16, showPrices: false,
    accentColor: "#133355", categories: ["Prints", "Objects", "Music"] });
  await frame.locator("body").evaluate(() => build.files.writeJson("settings.json", { siteName: "Spring" }));
  await expect.poll(() => frame.getByLabel("Site name").inputValue()).toBe("Spring");
  const files = await frame.locator("body").evaluate(async () => {
    await build.files.write("new.txt", "New");
    return build.files.list("");
  });
  expect(files).toContainEqual({ name: "new.txt", kind: "file" });
  expect(files).toContainEqual({ name: "notes", kind: "directory" });
  expect(await frame.locator("body").evaluate(() => build.files.list("notes")))
    .toEqual([{ name: "brief.md", kind: "file" }]);
  expect(await frame.locator("body").evaluate(() => build.files.read("missing").catch(error => error.code)))
    .toBe("NOT_FOUND");
}, { width: 390, height: 844, hasTouch: true }), 30_000);
